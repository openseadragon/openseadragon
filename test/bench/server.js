#!/usr/bin/env node
'use strict';
// Tile benchmark server. No dependencies beyond Node itself.
//
// Listeners, each its own origin so the browser keeps a separate connection pool per protocol:
//   page   http://       the bench page, OpenSeadragon builds, /config.json, /stats/<run>
//   http   http://       tiles over HTTP/1.1 (browsers never speak HTTP/2 without TLS)
//   https1 https://      tiles over HTTP/1.1, ALPN restricted so the browser cannot negotiate h2
//   h2     https://      tiles over HTTP/2
// HTTP/3 comes from a Caddy front proxying to the http listener, see README.md.
//
// Tile URLs carry the server behaviour in their path, so every request of a run sees the same settings:
//   /t/<cfg>/<image>.dzi
//   /t/<cfg>/<image>_files/<level>/<x>_<y>.png
// with <cfg> a comma list such as delay=50,jitter=0.2,workers=8,info=200,kb=20,tao=1,fail=0,size=32768,
// tile=256,run=abc. See scenarios.js for what each key means.

const http = require('http');
const https = require('https');
const http2 = require('http2');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const tiles = require('./tiles');

const BENCH_DIR = __dirname;
const REPO_DIR = path.resolve(__dirname, '..', '..');

const DEFAULTS = {
    host: '0.0.0.0',
    pagePort: 8100,
    httpPort: 8101,
    https1Port: 8102,
    h2Port: 8103,
    h2Streams: 128,
    cert: null,
    key: null,
    certDir: path.join(BENCH_DIR, 'certs'),
    // name -> path of an openseadragon.js build, served at /builds/<name>/openseadragon.js
    builds: { current: path.join(REPO_DIR, 'build', 'openseadragon', 'openseadragon.js') },
    // Extra origins advertised in /config.json, e.g. { h3: 'https://bench.example.org:8443' }
    extraOrigins: {},
    quiet: false
};

// ----------------------------------------------------------------------------------------------------------
// Certificates
// ----------------------------------------------------------------------------------------------------------

function findOpenssl() {
    const candidates = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'];
    for (const bin of candidates) {
        try {
            execFileSync(bin, ['version'], { stdio: 'ignore' });
            return bin;
        } catch (e) {
            // try the next one
        }
    }
    return null;
}

// A self-signed certificate for localhost, generated once. Browsers are told to accept it by the runner.
function ensureCertificate(dir) {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
        return { keyPath, certPath };
    }
    const openssl = findOpenssl();
    if (!openssl) {
        throw new Error('No certificate given and openssl not found. Pass --cert and --key, or install openssl.');
    }
    fs.mkdirSync(dir, { recursive: true });
    // Run inside the directory with relative names: the Git for Windows build of openssl mangles absolute
    // paths with non-ASCII characters, and its MSYS runtime rewrites "/CN=..." as a path unless told not to.
    execFileSync(openssl, [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '825',
        '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1'
    ], {
        cwd: dir,
        stdio: 'pipe',
        env: Object.assign({}, process.env, { MSYS2_ARG_CONV_EXCL: '*', MSYS_NO_PATHCONV: '1' })
    });
    return { keyPath, certPath };
}

// The base64 SHA-256 of the certificate's public key, as Chrome's --ignore-certificate-errors-spki-list
// wants it (QUIC does not honour --ignore-certificate-errors).
function spkiHash(certPem) {
    const cert = new crypto.X509Certificate(certPem);
    const der = cert.publicKey.export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('base64');
}

// ----------------------------------------------------------------------------------------------------------
// Per-run statistics and the simulated server capacity
// ----------------------------------------------------------------------------------------------------------

const runs = new Map();

function runStats(id) {
    let s = runs.get(id);
    if (!s) {
        s = {
            run: id,
            firstAt: null,
            lastAt: null,
            info: 0,
            tiles: 0,
            other: 0,
            aborted: 0,
            status: {},
            protocols: {},
            listeners: {},
            inFlight: 0,
            peakInFlight: 0,
            peakQueued: 0,
            // simulated workers
            active: 0,
            queue: []
        };
        runs.set(id, s);
        if (runs.size > 5000) {
            runs.delete(runs.keys().next().value);
        }
    }
    return s;
}

function publicStats(s) {
    if (!s) {
        return null;
    }
    const out = Object.assign({}, s);
    delete out.queue;
    delete out.active;
    out.durationMs = s.firstAt !== null ? s.lastAt - s.firstAt : 0;
    return out;
}

// Wait for a free worker. Resolves to a release function, or to null if the request went away first.
function acquireWorker(s, workers, isGone) {
    return new Promise(resolve => {
        const grant = () => {
            s.active++;
            let released = false;
            resolve(() => {
                if (released) {
                    return;
                }
                released = true;
                s.active--;
                while (s.queue.length && s.active < workers) {
                    const next = s.queue.shift();
                    if (!next.isGone()) {
                        next.grant();
                    } else {
                        next.resolve(null);
                    }
                }
            });
        };
        if (s.active < workers) {
            grant();
        } else {
            s.queue.push({ grant, isGone, resolve });
            s.peakQueued = Math.max(s.peakQueued, s.queue.length);
        }
    });
}

// ----------------------------------------------------------------------------------------------------------
// Request handling
// ----------------------------------------------------------------------------------------------------------

function parseConfig(segment) {
    const cfg = {
        delay: 0, jitter: 0, workers: 1e9, info: 0, kb: 0, tao: 0, fail: 0, size: 1024, tile: 256, run: ''
    };
    for (const part of decodeURIComponent(segment).split(',')) {
        const eq = part.indexOf('=');
        if (eq < 1) {
            continue;
        }
        const k = part.slice(0, eq);
        const v = part.slice(eq + 1);
        cfg[k] = k === 'run' ? v : Number(v);
    }
    if (!(cfg.workers > 0)) {
        cfg.workers = 1e9;
    }
    return cfg;
}

// Deterministic per URL, so a failing tile fails on every build and every repetition alike.
function hashUnit(text) {
    const h = crypto.createHash('md5').update(text).digest();
    return h.readUInt32BE(0) / 0x100000000;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

function jittered(ms, jitter) {
    return ms * (1 + jitter * (Math.random() * 2 - 1));
}

function protocolOf(req) {
    // Set by the Caddy front for HTTP/3, see Caddyfile.
    const forwarded = req.headers['x-bench-proto'];
    if (forwarded) {
        return String(forwarded);
    }
    return 'HTTP/' + req.httpVersion;
}

function corsHeaders(cfg) {
    const h = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS, DELETE',
        'Cache-Control': 'no-store'
    };
    if (cfg && cfg.tao) {
        h['Timing-Allow-Origin'] = '*';
    }
    return h;
}

function send(res, status, headers, body) {
    if (res.writableEnded || res.destroyed) {
        return;
    }
    res.writeHead(status, headers);
    res.end(body);
}

function sendJson(res, status, value) {
    send(res, status, Object.assign(corsHeaders(), { 'Content-Type': 'application/json' }),
        JSON.stringify(value, null, 1));
}

function handleStats(req, res, id) {
    if (req.method === 'DELETE') {
        runs.delete(id);
        sendJson(res, 200, { run: id, deleted: true });
        return;
    }
    sendJson(res, 200, publicStats(runs.get(id)) || { run: id, empty: true });
}

const TILE_RE = /^\/t\/([^/]+)\/([^/]+)_files\/(\d+)\/(\d+)_(\d+)\.png$/;
const INFO_RE = /^\/t\/([^/]+)\/([^/]+)\.dzi$/;
const STATS_RE = /^\/stats\/([^/]+)$/;

async function handleTileRequest(req, res, listener) {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
        send(res, 204, corsHeaders({ tao: 1 }));
        return;
    }
    const statsMatch = STATS_RE.exec(pathname);
    if (statsMatch) {
        handleStats(req, res, statsMatch[1]);
        return;
    }
    if (pathname === '/health') {
        sendJson(res, 200, { ok: true, listener });
        return;
    }

    const tileMatch = TILE_RE.exec(pathname);
    const infoMatch = !tileMatch && INFO_RE.exec(pathname);
    if (!tileMatch && !infoMatch) {
        send(res, 404, corsHeaders(), 'not found');
        return;
    }

    const cfg = parseConfig((tileMatch || infoMatch)[1]);
    const s = runStats(cfg.run || (tileMatch || infoMatch)[1]);
    const now = Date.now();
    if (s.firstAt === null) {
        s.firstAt = now;
    }
    s.lastAt = now;
    const proto = protocolOf(req);
    s.protocols[proto] = (s.protocols[proto] || 0) + 1;
    s.listeners[listener] = (s.listeners[listener] || 0) + 1;
    s.inFlight++;
    s.peakInFlight = Math.max(s.peakInFlight, s.inFlight);

    let finished = false;
    const finish = status => {
        if (finished) {
            return;
        }
        finished = true;
        s.inFlight--;
        s.lastAt = Date.now();
        s.status[status] = (s.status[status] || 0) + 1;
    };
    const isGone = () => res.destroyed || res.writableEnded || (req.socket && req.socket.destroyed);
    res.on('close', () => {
        if (!finished) {
            s.aborted++;
            finish('aborted');
        }
    });

    const headers = corsHeaders(cfg);

    if (infoMatch) {
        s.info++;
        await sleep(jittered(cfg.info, cfg.jitter));
        send(res, 200, Object.assign(headers, { 'Content-Type': 'application/xml' }),
            tiles.dziXml(cfg.size, cfg.size, cfg.tile, 'png'));
        finish(200);
        return;
    }

    s.tiles++;
    const [, , name, levelText, xText, yText] = tileMatch;
    const level = parseInt(levelText, 10);
    const x = parseInt(xText, 10);
    const y = parseInt(yText, 10);

    const release = await acquireWorker(s, cfg.workers, isGone);
    if (!release) {
        return;
    }
    try {
        await sleep(jittered(cfg.delay, cfg.jitter));
        if (cfg.fail > 0 && hashUnit(name + '/' + level + '/' + x + '_' + y) < cfg.fail) {
            send(res, 500, headers, 'simulated failure');
            finish(500);
            return;
        }
        const png = tiles.tile(cfg.size, cfg.size, cfg.tile, level, x, y, cfg.kb);
        if (!png) {
            send(res, 404, headers, 'no such tile');
            finish(404);
            return;
        }
        send(res, 200, Object.assign(headers, { 'Content-Type': 'image/png', 'Content-Length': png.length }), png);
        finish(200);
    } finally {
        release();
    }
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.map': 'application/json',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
};

function serveFile(res, root, relative) {
    const file = path.resolve(root, '.' + path.sep + relative);
    if (!file.startsWith(path.resolve(root) + path.sep) && file !== path.resolve(root)) {
        send(res, 403, {}, 'forbidden');
        return;
    }
    fs.readFile(file, (err, data) => {
        if (err) {
            send(res, 404, {}, 'not found: ' + relative);
            return;
        }
        send(res, 200, {
            'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        }, data);
    });
}

function handlePageRequest(req, res, options, origins) {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const statsMatch = STATS_RE.exec(pathname);
    if (statsMatch) {
        handleStats(req, res, statsMatch[1]);
        return;
    }
    if (pathname === '/' || pathname === '/bench' || pathname === '/bench/') {
        send(res, 302, { Location: '/bench/bench.html' }, '');
        return;
    }
    if (pathname === '/health') {
        sendJson(res, 200, { ok: true, listener: 'page' });
        return;
    }
    if (pathname === '/config.json') {
        // Origins as seen from the browser: same host the page was loaded from, unless overridden.
        const host = (req.headers.host || 'localhost').replace(/:\d+$/, '');
        const resolved = {};
        for (const name of Object.keys(origins)) {
            resolved[name] = origins[name].replace('{host}', host);
        }
        sendJson(res, 200, { origins: resolved, builds: Object.keys(options.builds) });
        return;
    }
    if (pathname.startsWith('/bench/')) {
        serveFile(res, BENCH_DIR, pathname.slice('/bench/'.length));
        return;
    }
    if (pathname.startsWith('/build/')) {
        serveFile(res, path.join(REPO_DIR, 'build', 'openseadragon'), pathname.slice('/build/'.length));
        return;
    }
    const buildMatch = /^\/builds\/([^/]+)\/(openseadragon(?:\.min)?\.js(?:\.map)?)$/.exec(pathname);
    if (buildMatch) {
        const file = options.builds[buildMatch[1]];
        if (!file) {
            send(res, 404, {}, 'unknown build ' + buildMatch[1]);
            return;
        }
        const target = buildMatch[2].endsWith('.map') ? file + '.map' : file;
        serveFile(res, path.dirname(target), path.basename(target));
        return;
    }
    send(res, 404, {}, 'not found');
}

function guard(handler) {
    return (req, res) => {
        Promise.resolve().then(() => handler(req, res)).catch(err => {
            console.error(err);
            send(res, 500, corsHeaders(), String(err && err.message));
        });
    };
}

// ----------------------------------------------------------------------------------------------------------
// Startup
// ----------------------------------------------------------------------------------------------------------

function listen(server, port, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

async function start(userOptions) {
    const options = Object.assign({}, DEFAULTS, userOptions);
    options.builds = Object.assign({}, DEFAULTS.builds, userOptions && userOptions.builds);

    let keyPath = options.key;
    let certPath = options.cert;
    if (!keyPath || !certPath) {
        ({ keyPath, certPath } = ensureCertificate(options.certDir));
    }
    const tls = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };

    const tileServers = {
        http: http.createServer(guard((req, res) => handleTileRequest(req, res, 'http'))),
        https1: https.createServer(Object.assign({ ALPNProtocols: ['http/1.1'] }, tls),
            guard((req, res) => handleTileRequest(req, res, 'https1'))),
        h2: http2.createSecureServer(Object.assign({
            allowHTTP1: false,
            settings: { maxConcurrentStreams: options.h2Streams }
        }, tls), guard((req, res) => handleTileRequest(req, res, 'h2')))
    };
    for (const server of [tileServers.http, tileServers.https1]) {
        server.keepAliveTimeout = 60000;
        server.headersTimeout = 65000;
    }
    // A session that errors (a browser closing mid-stream) must not take the process down.
    tileServers.h2.on('sessionError', () => {});
    tileServers.h2.on('streamError', () => {});

    const ports = {};
    ports.http = await listen(tileServers.http, options.httpPort, options.host);
    ports.https1 = await listen(tileServers.https1, options.https1Port, options.host);
    ports.h2 = await listen(tileServers.h2, options.h2Port, options.host);

    const origins = Object.assign({
        http: 'http://{host}:' + ports.http,
        https1: 'https://{host}:' + ports.https1,
        h2: 'https://{host}:' + ports.h2
    }, options.extraOrigins);

    const pageServer = http.createServer(guard((req, res) => handlePageRequest(req, res, options, origins)));
    ports.page = await listen(pageServer, options.pagePort, options.host);

    const all = [pageServer, tileServers.http, tileServers.https1, tileServers.h2];
    if (!options.quiet) {
        console.log('Tile bench server');
        console.log('  page    http://localhost:' + ports.page + '/bench/bench.html');
        for (const name of Object.keys(origins)) {
            console.log('  ' + name.padEnd(7) + ' ' + origins[name].replace('{host}', 'localhost'));
        }
        console.log('  builds  ' + Object.keys(options.builds).map(b => b + '=' + options.builds[b]).join(', '));
        console.log('  cert    ' + certPath + ' (spki ' + spkiHash(tls.cert) + ')');
    }

    return {
        ports,
        origins,
        certPath,
        spki: spkiHash(tls.cert),
        stats: id => publicStats(runs.get(id)),
        close() {
            return Promise.all(all.map(server => new Promise(resolve => {
                if (server.closeAllConnections) {
                    server.closeAllConnections();
                }
                server.close(() => resolve());
            })));
        }
    };
}

function parseArgs(argv) {
    const opts = { builds: {}, extraOrigins: {} };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => argv[++i];
        switch (arg) {
            case '--host': opts.host = next(); break;
            case '--page-port': opts.pagePort = Number(next()); break;
            case '--http-port': opts.httpPort = Number(next()); break;
            case '--https1-port': opts.https1Port = Number(next()); break;
            case '--h2-port': opts.h2Port = Number(next()); break;
            case '--h2-streams': opts.h2Streams = Number(next()); break;
            case '--cert': opts.cert = next(); break;
            case '--key': opts.key = next(); break;
            case '--cert-dir': opts.certDir = path.resolve(next()); break;
            case '--build': {
                const [name, file] = next().split('=');
                opts.builds[name] = path.resolve(file);
                break;
            }
            case '--origin': {
                // e.g. --origin h3=https://{host}:8443
                const value = next();
                const eq = value.indexOf('=');
                opts.extraOrigins[value.slice(0, eq)] = value.slice(eq + 1);
                break;
            }
            case '--help':
                console.log('node test/bench/server.js [--host 0.0.0.0] [--page-port 8100] [--http-port 8101] ' +
                    '[--https1-port 8102] [--h2-port 8103] [--h2-streams 128] [--cert file --key file] ' +
                    '[--build name=path/openseadragon.js] [--origin h3=https://{host}:8443]');
                process.exit(0);
                break;
            default:
                throw new Error('Unknown argument: ' + arg);
        }
    }
    return opts;
}

module.exports = { start, spkiHash, ensureCertificate, DEFAULTS };

if (require.main === module) {
    start(parseArgs(process.argv.slice(2))).catch(err => {
        console.error(err.message || err);
        process.exit(1);
    });
}
