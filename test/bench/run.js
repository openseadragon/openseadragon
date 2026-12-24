#!/usr/bin/env node
'use strict';
// Automated tile benchmark: starts the bench server (unless --remote), then runs every combination of
// scenario x origin x build x variant in a fresh browser context, --repeat times, and writes the raw results
// plus a summary table to test/bench/results/.
//
//   node test/bench/run.js --scenarios single-large,grid-60 --origins http,h2 --repeat 5 \
//       --baseline ../master/build/openseadragon/openseadragon.js \
//       --variants "tileLoadBudget=fixed|adaptive;tao=0|1"
//
// See README.md for every option.

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const Scenarios = require('./scenarios');

const BENCH_DIR = __dirname;
// Variant keys the runner applies itself instead of passing them to the page:
//   cpu     Chrome CPU throttling rate (1 = none, 4 = four times slower), which also lowers the frame rate the
//           frame-paced loader depends on
//   screen  viewer size and devicePixelRatio, a SCREENS preset or <width>x<height>@<dpr>
//   net     emulated network, a NETS preset (overrides --throttle)
const RUNNER_KEYS = ['cpu', 'screen', 'net'];
// The viewer fills the window; device pixels are width x dpr by height x dpr.
const SCREENS = {
    xga: [1024, 768, 1],
    fhd: [1920, 1080, 1],
    fhd2: [1920, 1080, 2],
    uhd: [3840, 2160, 1]
};
// Chrome DevTools throttling: latency added to every request (ms) and a shared download rate (Kbps). It delays
// whole requests rather than modelling a link, so treat it as a trend, not a measurement of a real network.
const NETS = {
    lan: null,
    wan: { rtt: 40, down: 100000 },
    slow: { rtt: 150, down: 20000 }
};

function parseScreen(value) {
    const preset = SCREENS[value];
    const m = preset ? null : /^(\d+)x(\d+)(?:@([\d.]+))?$/.exec(value || '');
    const [width, height, dpr] = preset || (m ? [Number(m[1]), Number(m[2]), Number(m[3] || 1)] : [1024, 768, 1]);
    return { width, height, dpr };
}
// A group whose runs spread more than this (max / min) on a key metric is flagged as unstable.
const UNSTABLE_SPREAD = 1.5;
// Time metrics also need this absolute spread (max - min, ms): a 1.5x spread on a 500 ms open is noise.
const UNSTABLE_MIN_DELTA_MS = 1000;

function usage() {
    console.log(`Usage: node test/bench/run.js [options]

  --scenarios a,b          scenarios to run (default: all). Known: ${Object.keys(Scenarios.SCENARIOS).join(', ')}
  --origins a,b            http, https1, h2, h3 (default: http,h2)
  --builds a,b             builds to run (default: current, plus baseline when --baseline is given)
  --baseline <file>        openseadragon.js of the build to compare against (e.g. master)
  --build name=<file>      register another build; repeatable
  --branch-builds a,b      builds that understand serverProtocol/tileLoadBudget (default: current)
  --compare-to <build>     build the ratios are computed against (default: baseline)
  --summarize <file.json>  rebuild the summary tables of an earlier run (with --compare-to) and exit
  --variants "k=a|b;k2=c"  axes to multiply; viewer options or server keys (${Scenarios.SERVER_KEYS.join(', ')})
                           cpu=<rate> is applied by the runner: Chrome CPU throttling, e.g. cpu=1|4
  --set k=v[,k2=v2]        fixed overrides for every run
  --repeat <n>             repetitions of every combination (default: 3)
  --remote <host>          use a bench server already running on <host> (page on :8100)
  --page <url>             page base URL instead of http://<host>:8100
  --h3 <url>               HTTP/3 origin (e.g. https://localhost:8443, the Caddy front); enables origin h3
  --h3-cert <file>         certificate the h3 origin presents, for Chrome's SPKI allow-list (local Caddy)
  --throttle rtt,downKbps  emulate a network on top (Chrome DevTools throttling)
                           variants screen=<${Object.keys(SCREENS).join('|')}|WxH@dpr> and net=<${Object.keys(NETS).join('|')}>
                           are applied by the runner too
  --host-alias <name>      reach the local server as <name> (mapped to 127.0.0.1 in Chrome), so OpenSeadragon
                           does not treat the tile origins as loopback and applies its remote limits
  --resume <file.jsonl>    skip the runs a previous invocation already logged there, and append to it
  --fps <n>                pace requestAnimationFrame to n Hz (default 60; 0 = the browser's own vsync)
  --timeout <ms>           hard limit per run (default: 180000)
  --headful                show the browser
  --timeline               sample loader/scheduler state every 100 ms; kept only for runs slower than 2x
                           the median of their combination (to diagnose dispatch stalls)
  --profile [ms]           CPU profile every run: the top functions by self time go into the result, and runs
                           whose open took longer than ms (default 12000) save the raw profile to
                           results/profiles/<run>.cpuprofile (open it in Chrome DevTools, Performance)
  --out <dir>              results directory (default: test/bench/results)
  --list                   list scenarios and exit`);
}

function parseArgs(argv) {
    const opts = {
        scenarios: null,
        origins: ['http', 'h2'],
        builds: null,
        extraBuilds: {},
        baseline: null,
        branchBuilds: ['current'],
        compareTo: 'baseline',
        summarizeFile: null,
        variants: {},
        set: {},
        repeat: 3,
        remote: null,
        page: null,
        h3: null,
        h3Cert: null,
        throttle: null,
        hostAlias: null,
        resume: null,
        fps: 60,
        timeout: 180000,
        headful: false,
        timeline: false,
        profile: 0,
        out: path.join(BENCH_DIR, 'results')
    };
    const list = v => v.split(',').map(x => x.trim()).filter(Boolean);
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) {
                throw new Error(arg + ' needs a value');
            }
            return argv[++i];
        };
        switch (arg) {
            case '--scenarios': opts.scenarios = list(next()); break;
            case '--origins': opts.origins = list(next()); break;
            case '--builds': opts.builds = list(next()); break;
            case '--baseline': opts.baseline = path.resolve(next()); break;
            case '--build': {
                const [name, file] = next().split('=');
                opts.extraBuilds[name] = path.resolve(file);
                break;
            }
            case '--branch-builds': opts.branchBuilds = list(next()); break;
            case '--compare-to': opts.compareTo = next(); break;
            case '--summarize': opts.summarizeFile = path.resolve(next()); break;
            case '--variants':
                for (const axis of next().split(';').filter(Boolean)) {
                    const [k, values] = axis.split('=');
                    opts.variants[k.trim()] = values.split('|').map(v => v.trim());
                }
                break;
            case '--set':
                for (const pair of list(next())) {
                    const [k, v] = pair.split('=');
                    opts.set[k] = v;
                }
                break;
            case '--repeat': opts.repeat = Number(next()); break;
            case '--remote': opts.remote = next(); break;
            case '--page': opts.page = next().replace(/\/$/, ''); break;
            case '--h3': opts.h3 = next().replace(/\/$/, ''); break;
            case '--h3-cert': opts.h3Cert = path.resolve(next()); break;
            case '--throttle': {
                const [rtt, down] = next().split(',').map(Number);
                opts.throttle = { rtt, down };
                break;
            }
            case '--host-alias': opts.hostAlias = next(); break;
            case '--resume': opts.resume = path.resolve(next()); break;
            case '--fps': opts.fps = Number(next()); break;
            case '--timeout': opts.timeout = Number(next()); break;
            case '--headful': opts.headful = true; break;
            case '--timeline': opts.timeline = true; break;
            case '--profile': {
                const ms = Number(argv[i + 1]);
                opts.profile = isFinite(ms) && ms > 0 ? (i++, ms) : 12000;
                break;
            }
            case '--out': opts.out = path.resolve(next()); break;
            case '--list':
                for (const [key, s] of Object.entries(Scenarios.SCENARIOS)) {
                    console.log(key.padEnd(14) + s.label);
                }
                process.exit(0);
                break;
            case '--help': usage(); process.exit(0); break;
            default: throw new Error('Unknown argument: ' + arg + ' (see --help)');
        }
    }
    if (!opts.builds) {
        opts.builds = ['current'].concat(opts.baseline ? ['baseline'] : [], Object.keys(opts.extraBuilds));
    }
    if (opts.origins.indexOf('h3') !== -1 && !opts.h3 && !opts.remote) {
        throw new Error('Origin h3 needs --h3 <url> (the Caddy front), see README.md');
    }
    return opts;
}

// ----------------------------------------------------------------------------------------------------------
// Combinations
// ----------------------------------------------------------------------------------------------------------

function cartesian(axes) {
    let combos = [{}];
    for (const key of Object.keys(axes)) {
        const next = [];
        for (const combo of combos) {
            for (const value of axes[key]) {
                next.push(Object.assign({}, combo, { [key]: value }));
            }
        }
        combos = next;
    }
    return combos;
}

function variantLabel(variant) {
    const keys = Object.keys(variant);
    return keys.length ? keys.map(k => k + '=' + variant[k]).join(' ') : '-';
}

function buildCombinations(opts) {
    const combos = [];
    for (const scenario of opts.scenarios || Object.keys(Scenarios.SCENARIOS)) {
        const base = Scenarios.SCENARIOS[scenario];
        if (!base) {
            throw new Error('Unknown scenario ' + scenario);
        }
        const axes = Object.assign({}, base.variants || {}, opts.variants);
        for (const build of opts.builds) {
            // A build without the scheduler ignores its options; running it once per value only repeats it.
            const buildAxes = Object.assign({}, axes);
            if (opts.branchBuilds.indexOf(build) === -1) {
                for (const k of Scenarios.BRANCH_KEYS) {
                    delete buildAxes[k];
                }
            }
            for (const origin of opts.origins) {
                for (const variant of cartesian(buildAxes)) {
                    combos.push({ scenario, build, origin, variant });
                }
            }
        }
    }
    return combos;
}

// ----------------------------------------------------------------------------------------------------------
// Running
// ----------------------------------------------------------------------------------------------------------

let runCounter = 0;

async function runOne(browser, pageBase, combo, opts) {
    const runId = 'r' + Date.now().toString(36) + '-' + (++runCounter);
    const pageVariant = Object.assign({}, opts.set, combo.variant);
    const cpu = Number(pageVariant.cpu) || 1;
    const screen = parseScreen(pageVariant.screen);
    if (pageVariant.net && !(pageVariant.net in NETS)) {
        throw new Error('Unknown net ' + pageVariant.net + ' (known: ' + Object.keys(NETS).join(', ') + ')');
    }
    const throttle = pageVariant.net ? NETS[pageVariant.net] : opts.throttle;
    for (const k of RUNNER_KEYS) {
        delete pageVariant[k];
    }
    const params = new URLSearchParams(Object.assign(pageVariant, {
        scenario: combo.scenario,
        build: combo.build,
        origin: combo.origin,
        run: runId,
        vw: String(screen.width),
        vh: String(screen.height),
        timeout: String(opts.timeout)
    }, opts.timeline ? { timeline: '1' } : {}));
    const url = pageBase + '/bench/bench.html?' + params.toString();

    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err.message || err)));
    try {
        // Room for the help text above the viewer.
        await page.setViewport({ width: screen.width + 40, height: screen.height + 160, deviceScaleFactor: screen.dpr });
        await page.setCacheEnabled(false);
        if (opts.fps > 0) {
            await page.evaluateOnNewDocument(paceAnimationFrames, opts.fps);
        }
        if (cpu > 1) {
            const cdp = await page.createCDPSession();
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
        }
        if (throttle) {
            const cdp = await page.createCDPSession();
            await cdp.send('Network.enable');
            await cdp.send('Network.emulateNetworkConditions', {
                offline: false,
                latency: throttle.rtt,
                downloadThroughput: throttle.down * 1024 / 8,
                uploadThroughput: throttle.down * 1024 / 8
            });
        }
        let profiler = null;
        if (opts.profile) {
            profiler = await page.createCDPSession();
            await profiler.send('Profiler.enable');
            await profiler.send('Profiler.setSamplingInterval', { interval: 500 });
            await profiler.send('Profiler.start');
            await profiler.send('Performance.enable');
        }
        await page.goto(url, { waitUntil: 'load' });
        await page.waitForFunction('window.__benchResult', { timeout: opts.timeout + 30000, polling: 250 });
        const result = await page.evaluate(() => window.__benchResult);
        if (profiler) {
            const { profile } = await profiler.send('Profiler.stop');
            result.profileTop = profileTop(profile, 25);
            const { metrics } = await profiler.send('Performance.getMetrics');
            const metric = name => (metrics.find(m => m.name === name) || {}).value;
            result.heapMB = { used: Math.round(metric('JSHeapUsedSize') / 1048576),
                total: Math.round(metric('JSHeapTotalSize') / 1048576) };
            if (!(result.openMs <= opts.profile)) {
                const dir = path.join(opts.out || path.join(BENCH_DIR, 'results'), 'profiles');
                fs.mkdirSync(dir, { recursive: true });
                result.profileFile = path.join(dir, runId + '.cpuprofile');
                fs.writeFileSync(result.profileFile, JSON.stringify(profile));
            }
        }
        return Object.assign({ url, combo, pageErrors }, result);
    } catch (err) {
        return { ok: false, url, combo, pageErrors, error: String(err.message || err) };
    } finally {
        await context.close().catch(() => {});
    }
}

// Runs in the page before any script. Chrome is launched without its frame-rate limit, because its vsync source
// slows to about 10 Hz when the display sleeps (headless too), which would throttle every frame-paced loader.
// This paces callbacks to a fixed rate instead, the same for every build and independent of the display.
function paceAnimationFrames(fps) {
    const native = window.requestAnimationFrame.bind(window);
    const cancelNative = window.cancelAnimationFrame.bind(window);
    const interval = 1000 / fps;
    let queue = new Map();
    let nextId = 1;
    let nextFrameAt = 0;
    let nativeId = 0;
    const tick = now => {
        nativeId = 0;
        if (now < nextFrameAt) {
            nativeId = native(tick);
            return;
        }
        // Keep to the grid while on time; after a long frame, start a new grid instead of bursting to catch up.
        nextFrameAt = Math.max(nextFrameAt + interval, now + interval / 2);
        const due = queue;
        queue = new Map();
        for (const callback of due.values()) {
            try {
                callback(now);
            } catch (e) {
                setTimeout(() => {
                    throw e;
                });
            }
        }
    };
    window.requestAnimationFrame = callback => {
        const id = nextId++;
        queue.set(id, callback);
        if (!nativeId) {
            nativeId = native(tick);
        }
        return id;
    };
    window.cancelAnimationFrame = id => {
        queue.delete(id);
        if (!queue.size && nativeId) {
            cancelNative(nativeId);
            nativeId = 0;
        }
    };
}

// Self time per function of a CDP CPU profile, in ms, largest first: [ms, 'name file:line'].
function profileTop(profile, count) {
    const self = new Map();
    const byId = new Map(profile.nodes.map(n => [n.id, n]));
    const deltas = profile.timeDeltas || [];
    for (let i = 0; i < profile.samples.length; i++) {
        const node = byId.get(profile.samples[i]);
        const f = node.callFrame;
        const key = (f.functionName || '(anonymous)') + ' ' + (f.url ? f.url.replace(/^.*\//, '') + ':' + (f.lineNumber + 1) : '');
        self.set(key, (self.get(key) || 0) + (deltas[i + 1] || 0) / 1000);
    }
    return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, count).map(([k, ms]) => [Math.round(ms), k.trim()]);
}

// ----------------------------------------------------------------------------------------------------------
// Summary
// ----------------------------------------------------------------------------------------------------------

const METRICS = [
    ['open ms', r => r.openMs],
    ['zoom ms', r => r.zoomMs],
    ['after arrival ms', r => r.zoomAfterArrivalMs],
    ['jump ms', r => r.jumpMs],
    ['pan after ms', r => r.panAfterMs],
    ['pan loaded share', r => r.panLoadedShare],
    ['pan reqs', r => r.panRequests],
    ['first tile ms', r => r.firstTileMs],
    ['failed', r => r.tilesFailed],
    ['tile reqs', r => r.server && r.server.tiles],
    ['update ms', r => r.updateMs && r.updateMs.mean],
    ['busy update ms', r => r.busyUpdateMs && r.busyUpdateMs.mean],
    ['update total ms', r => r.updateMs && r.updateMs.total],
    ['frame ms', r => r.frameMs && r.frameMs.mean]
];
// Metrics compared with the baseline build.
const RATIO_METRICS = ['open ms', 'after arrival ms', 'jump ms', 'pan after ms', 'first tile ms', 'failed', 'tile reqs'];
// Metrics whose spread marks a group as unstable.
const SPREAD_METRICS = ['open ms', 'jump ms', 'tile reqs'];

function quantile(values, q) {
    const v = values.filter(x => typeof x === 'number' && isFinite(x)).sort((a, b) => a - b);
    if (!v.length) {
        return null;
    }
    const pos = (v.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

function fmt(value, digits) {
    if (value === null || value === undefined) {
        return '-';
    }
    return Math.abs(value) >= 100 ? String(Math.round(value)) : value.toFixed(digits === undefined ? 2 : digits);
}

function summarize(results, opts) {
    const groups = new Map();
    for (const r of results) {
        const c = r.combo;
        const key = [c.scenario, c.origin, c.build, variantLabel(c.variant)].join('|');
        if (!groups.has(key)) {
            groups.set(key, { scenario: c.scenario, origin: c.origin, build: c.build, variant: c.variant, runs: [] });
        }
        groups.get(key).runs.push(r);
    }
    const rows = [];
    for (const g of groups.values()) {
        const row = { scenario: g.scenario, origin: g.origin, build: g.build, variant: variantLabel(g.variant),
            variantObj: g.variant, n: g.runs.length, ok: g.runs.filter(r => r.ok).length, median: {}, p90: {},
            min: {}, max: {}, values: {}, unstable: [] };
        for (const [name, get] of METRICS) {
            const values = g.runs.map(get);
            row.values[name] = values;
            row.median[name] = quantile(values, 0.5);
            row.p90[name] = quantile(values, 0.9);
            row.min[name] = quantile(values, 0);
            row.max[name] = quantile(values, 1);
            if (SPREAD_METRICS.indexOf(name) !== -1 && row.min[name] > 0 &&
                row.max[name] / row.min[name] > UNSTABLE_SPREAD &&
                (!/ ms$/.test(name) || row.max[name] - row.min[name] > UNSTABLE_MIN_DELTA_MS)) {
                row.unstable.push(name);
            }
        }
        const protocols = {};
        for (const r of g.runs) {
            for (const [p, n] of Object.entries((r.server && r.server.protocols) || {})) {
                protocols[p] = (protocols[p] || 0) + n;
            }
        }
        row.protocols = Object.keys(protocols).join('+') || '-';
        rows.push(row);
    }
    // Ratios against the baseline build with the same scenario, origin and non-branch variant.
    const strip = v => variantLabel(Object.fromEntries(Object.entries(v).filter(([k]) => Scenarios.BRANCH_KEYS.indexOf(k) === -1)));
    for (const row of rows) {
        if (row.build === opts.compareTo) {
            continue;
        }
        const base = rows.find(b => b.build === opts.compareTo && b.scenario === row.scenario &&
            b.origin === row.origin && strip(b.variantObj) === strip(row.variantObj));
        if (!base) {
            continue;
        }
        row.ratio = {};
        for (const name of RATIO_METRICS) {
            const a = row.median[name];
            const b = base.median[name];
            row.ratio[name] = typeof a === 'number' && typeof b === 'number' && b !== 0 ? a / b : null;
        }
    }
    rows.sort((a, b) => (a.scenario + a.origin + a.build + a.variant).localeCompare(b.scenario + b.origin + b.build + b.variant));
    return rows;
}

function markdown(rows, meta) {
    const lines = ['# Tile bench results', '', '- date: ' + meta.date, '- browser: ' + meta.browser,
        '- page: ' + meta.page, '- repeat: ' + meta.repeat + (meta.throttle ? ', throttle ' + JSON.stringify(meta.throttle) : ''),
        '', 'Median [min-max] over the repetitions. Ratios are this build / ' + meta.compareTo + ' medians; below 1 is better for ' +
        'every column. "unstable" marks groups whose runs spread more than ' + UNSTABLE_SPREAD + 'x on ' +
        SPREAD_METRICS.join(', ') + ' (times also by more than ' + UNSTABLE_MIN_DELTA_MS + ' ms): look at the individual runs below before trusting the median.', ''];
    const scenarios = [...new Set(rows.map(r => r.scenario))];
    for (const scenario of scenarios) {
        lines.push('## ' + scenario + ': ' + Scenarios.SCENARIOS[scenario].label, '');
        const header = ['origin', 'build', 'variant', 'ok', 'protocol'].concat(METRICS.map(m => m[0]), ['vs baseline', 'unstable']);
        lines.push('| ' + header.join(' | ') + ' |', '|' + header.map(() => '---').join('|') + '|');
        for (const r of rows.filter(x => x.scenario === scenario)) {
            const cells = [r.origin, r.build, r.variant, r.ok + '/' + r.n, r.protocols]
                .concat(METRICS.map(([name]) => r.median[name] === null ? '-' :
                    fmt(r.median[name]) + ' [' + fmt(r.min[name]) + '-' + fmt(r.max[name]) + ']'));
            cells.push(r.ratio ? RATIO_METRICS.filter(n => r.ratio[n] !== null)
                .map(n => n.replace(' ms', '') + ' x' + r.ratio[n].toFixed(2)).join(', ') : '');
            cells.push(r.unstable.join(', '));
            lines.push('| ' + cells.join(' | ') + ' |');
        }
        lines.push('');
    }
    const unstable = rows.filter(r => r.unstable.length);
    if (unstable.length) {
        lines.push('## Unstable groups: individual runs', '');
        for (const r of unstable) {
            lines.push('- **' + [r.scenario, r.origin, r.build, r.variant].join(' / ') + '**: ' +
                r.unstable.map(name => name + ' ' + r.values[name].map(v => fmt(v, 0)).join(', ')).join('; '));
        }
        lines.push('');
    }
    return lines.join('\n');
}

function printTable(rows) {
    const cols = [['scenario', 13], ['origin', 7], ['build', 9], ['variant', 40], ['ok', 4], ['open', 7], ['after', 6],
        ['jump', 6], ['pan', 6], ['1st', 5], ['failed', 6], ['tiles [min-max]', 16], ['upd ms', 7], ['frame', 6], ['vs base', 30], ['!', 3]];
    console.log(cols.map(([n, w]) => n.padEnd(w)).join(' '));
    for (const r of rows) {
        const vs = r.ratio ? ['open ms', 'jump ms', 'pan after ms', 'failed', 'tile reqs'].filter(n => r.ratio[n] !== null)
            .map(n => n.split(' ')[0] + ' x' + r.ratio[n].toFixed(2)).join(' ') : '';
        const tiles = fmt(r.median['tile reqs'], 0) + ' [' + fmt(r.min['tile reqs'], 0) + '-' + fmt(r.max['tile reqs'], 0) + ']';
        const cells = [r.scenario, r.origin, r.build, r.variant, r.ok + '/' + r.n, fmt(r.median['open ms']),
            fmt(r.median['after arrival ms']), fmt(r.median['jump ms']), fmt(r.median['pan after ms']),
            fmt(r.median['first tile ms']), fmt(r.median.failed, 0), tiles,
            fmt(r.median['update ms']), fmt(r.median['frame ms'], 1), vs, r.unstable.length ? '!' : ''];
        console.log(cells.map((c, i) => String(c).slice(0, cols[i][1]).padEnd(cols[i][1])).join(' '));
    }
}

// ----------------------------------------------------------------------------------------------------------

function writeSummary(results, meta, opts, outDir) {
    meta.compareTo = opts.compareTo;
    const rows = summarize(results, opts);
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = meta.date.replace(/[:.]/g, '-');
    const jsonFile = path.join(outDir, 'bench-' + stamp + '.json');
    const mdFile = path.join(outDir, 'bench-' + stamp + '.md');
    fs.writeFileSync(jsonFile, JSON.stringify({ meta, summary: rows, results }, null, 1));
    fs.writeFileSync(mdFile, markdown(rows, meta));
    console.log('');
    printTable(rows);
    return { jsonFile, mdFile };
}

// Timelines are large: keep them only for runs whose open took more than twice the median of their combination.
function keepSlowTimelines(results) {
    const groups = new Map();
    for (const r of results) {
        const key = JSON.stringify(r.combo);
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push(r);
    }
    for (const runs of groups.values()) {
        const times = runs.map(r => r.openMs).filter(v => typeof v === 'number').sort((a, b) => a - b);
        const median = times.length ? times[Math.floor(times.length / 2)] : Infinity;
        for (const r of runs) {
            if (r.ok && r.openMs <= 2 * median) {
                delete r.timeline;
            } else if (r.timeline) {
                console.log('Slow run kept with timeline: ' + r.combo.scenario + ' ' + r.combo.origin + ' ' +
                    variantLabel(r.combo.variant) + ' repeat ' + r.repeat + ', open ' + fmt(r.openMs) +
                    ' (median ' + fmt(median) + ')');
            }
        }
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.summarizeFile) {
        const data = JSON.parse(fs.readFileSync(opts.summarizeFile, 'utf8'));
        const files = writeSummary(data.results, data.meta, opts, path.dirname(opts.summarizeFile));
        console.log('\nResults: ' + files.jsonFile + '\n         ' + files.mdFile);
        return;
    }
    const combos = buildCombinations(opts);
    const total = combos.length * opts.repeat;

    let server = null;
    let pageBase;
    let spki = null;
    if (opts.remote) {
        pageBase = opts.page || 'http://' + opts.remote + ':8100';
    } else {
        const builds = Object.assign({}, opts.extraBuilds);
        if (opts.baseline) {
            builds.baseline = opts.baseline;
        }
        for (const [name, file] of Object.entries(builds)) {
            if (!fs.existsSync(file)) {
                throw new Error('Build ' + name + ' not found: ' + file);
            }
        }
        const current = require('./server').DEFAULTS.builds.current;
        if (!fs.existsSync(current)) {
            throw new Error('No current build at ' + current + ', run `npx grunt build` first.');
        }
        server = await require('./server').start({
            host: '127.0.0.1',
            builds,
            extraOrigins: opts.h3 ? { h3: opts.h3 } : {},
            quiet: true
        });
        pageBase = opts.page || 'http://' + (opts.hostAlias || 'localhost') + ':' + server.ports.page;
        spki = server.spki;
    }

    const args = ['--ignore-certificate-errors', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'];
    if (opts.fps > 0) {
        args.push('--disable-frame-rate-limit');
    }
    if (opts.hostAlias) {
        args.push('--host-resolver-rules=MAP ' + opts.hostAlias + ' 127.0.0.1');
    }
    if (opts.origins.indexOf('h3') !== -1) {
        const h3 = new URL(opts.h3 || 'https://' + opts.remote + ':8443');
        args.push('--enable-quic', '--origin-to-force-quic-on=' + h3.hostname + ':' + (h3.port || 443));
        // A local Caddy front (Caddyfile.local) presents the bench server's self-signed certificate, which the
        // compose file bind-mounts into test/bench/certs. A remote one with an ACME certificate needs nothing.
        const localCert = path.join(BENCH_DIR, 'certs', 'cert.pem');
        const isLocal = ['localhost', '127.0.0.1', '[::1]'].indexOf(h3.hostname) !== -1;
        const certFile = opts.h3Cert || (server && server.certPath) || (isLocal && fs.existsSync(localCert) ? localCert : null);
        if (certFile) {
            spki = require('./server').spkiHash(fs.readFileSync(certFile));
        }
        if (spki) {
            // QUIC ignores --ignore-certificate-errors; a self-signed certificate has to be allow-listed.
            args.push('--ignore-certificate-errors-spki-list=' + spki);
        }
    }

    const browser = await puppeteer.launch({ headless: !opts.headful, acceptInsecureCerts: true, args });
    const meta = {
        date: new Date().toISOString(),
        browser: await browser.version(),
        page: pageBase,
        repeat: opts.repeat,
        throttle: opts.throttle,
        options: opts
    };
    console.log('Bench: ' + combos.length + ' combinations x ' + opts.repeat + ' = ' + total + ' runs on ' +
        meta.browser + ' via ' + pageBase);

    // Every run is appended to a JSONL log as it finishes, so an interrupted bench keeps what it measured and
    // --resume can continue it.
    const results = [];
    const logged = new Map();
    const comboKey = c => JSON.stringify([c.scenario, c.build, c.origin, c.variant]);
    if (opts.resume && fs.existsSync(opts.resume)) {
        for (const line of fs.readFileSync(opts.resume, 'utf8').split('\n').filter(Boolean)) {
            const r = JSON.parse(line);
            results.push(r);
            logged.set(comboKey(r.combo), (logged.get(comboKey(r.combo)) || 0) + 1);
        }
        console.log('Resuming: ' + results.length + ' runs already in ' + opts.resume);
    }
    fs.mkdirSync(opts.out, { recursive: true });
    const logFile = opts.resume || path.join(opts.out, 'bench-' + meta.date.replace(/[:.]/g, '-') + '.jsonl');
    let done = results.length;
    const started = Date.now();
    try {
        // Repetitions on the outside, so drift (thermal, background load) spreads over every combination.
        for (let rep = 0; rep < opts.repeat; rep++) {
            for (const combo of combos) {
                if ((logged.get(comboKey(combo)) || 0) > rep) {
                    continue;
                }
                const r = await runOne(browser, pageBase, combo, opts);
                r.repeat = rep;
                results.push(r);
                fs.appendFileSync(logFile, JSON.stringify(r) + '\n');
                done++;
                const status = r.error ? 'ERROR ' + r.error :
                    'open ' + fmt(r.openMs) + (r.zoomMs !== null && r.zoomMs !== undefined ? ' zoom ' + fmt(r.zoomMs) : '') +
                    ' failed ' + r.tilesFailed + ' tiles ' + (r.server && r.server.tiles) +
                    ' max gap ' + fmt(r.maxGapMs) + ' at ' + fmt(r.maxGapAt) + (r.ok ? '' : ' (incomplete)');
                console.log('[' + done + '/' + total + '] ' + combo.scenario + ' ' + combo.origin + ' ' + combo.build + ' ' +
                    variantLabel(combo.variant) + ': ' + status);
            }
        }
    } finally {
        await browser.close();
        if (server) {
            await server.close();
        }
    }

    if (opts.timeline) {
        keepSlowTimelines(results);
    }
    const { jsonFile, mdFile } = writeSummary(results, meta, opts, opts.out);
    console.log('\n' + results.length + ' runs in ' + Math.round((Date.now() - started) / 1000) + ' s');
    console.log('Results: ' + jsonFile + '\n         ' + mdFile);
}

main().catch(err => {
    console.error(err.stack || err.message || err);
    process.exit(1);
});
