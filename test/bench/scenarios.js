// Benchmark scenarios, shared by the bench page (window.BenchScenarios) and the runner (require).
//
// layout:  single | grid | stacked, with count images (grid: cols per row; cols: 'count' puts them all in one row)
// image:   size (px, square) and tile (px) of every synthetic DZI
// server:  behaviour of the tile server for this scenario, encoded into the tile URLs:
//          delay (ms per tile), jitter (0-1), workers (tiles served at once, the rest queue at the server),
//          info (ms per .dzi request), kb (tile size), tao (send Timing-Allow-Origin), fail (0-1 error rate)
// viewer:  OpenSeadragon options on top of the bench defaults
// actions: open (time until everything is fully loaded), zoom (animated zoom, time until fully loaded again;
//          split into the animation itself and what is left after arrival), jump (move to another region
//          without animation: pure loading time, independent of animationTime), pan (steady drag at
//          pan.speed viewport widths per second for pan.ms, then time until fully loaded again)
// variants: axes the runner multiplies by default for this scenario, on top of the command line ones
(function (root, factory) {
    const scenarios = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = scenarios;
    } else {
        root.BenchScenarios = scenarios;
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const SERVER_DEFAULTS = { delay: 20, jitter: 0.2, workers: 32, info: 20, kb: 20, tao: 0, fail: 0 };

    const SCENARIOS = {
        'single-large': {
            label: 'One large image, 50 ms per tile: open, then zoom x8',
            layout: { type: 'single', count: 1 },
            image: { size: 32768, tile: 256 },
            server: { delay: 50 },
            viewer: {},
            actions: ['open', 'zoom', 'jump'],
            zoom: { factor: 8, at: [0.62, 0.4] },
            jump: { factor: 8, at: [0.2, 0.75] }
        },
        'grid-20': {
            label: '20 one-tile DZIs in a grid',
            layout: { type: 'grid', count: 20, cols: 5 },
            image: { size: 256, tile: 256 },
            server: {},
            viewer: {},
            actions: ['open']
        },
        'grid-60': {
            label: '60 DZIs in a grid, 10 s tile timeout; slow info requests fill the connection pool',
            layout: { type: 'grid', count: 60, cols: 10 },
            image: { size: 1024, tile: 256 },
            server: { info: 1500, delay: 400, workers: 6 },
            // Short enough that tiles queued behind info requests time out on a loader without the scheduler.
            viewer: { timeout: 10000 },
            actions: ['open']
        },
        'stacked-20': {
            label: '20 stacked DZIs, imageLoaderLimit 2, tiles over AJAX, cache 200 vs 2000',
            layout: { type: 'stacked', count: 20 },
            image: { size: 2048, tile: 256 },
            server: {},
            viewer: { imageLoaderLimit: 2, loadTilesWithAjax: true },
            actions: ['open'],
            variants: { maxImageCacheCount: [200, 2000] }
        },
        // Most pages show a handful of images: N large pyramids, overridden with count (1, 2, 5).
        'few-stacked': {
            label: 'Large pyramids stacked on each other (count, default 2), 50 ms per tile: open, zoom, jump, pan',
            layout: { type: 'stacked', count: 2 },
            image: { size: 32768, tile: 256 },
            server: { delay: 50 },
            viewer: {},
            actions: ['open', 'zoom', 'jump', 'pan'],
            zoom: { factor: 8, at: [0.62, 0.4] },
            jump: { factor: 8, at: [0.2, 0.75] }
        },
        'few-side': {
            label: 'Large pyramids side by side in one row (count, default 2), 50 ms per tile: open, zoom, jump, pan',
            layout: { type: 'grid', count: 2, cols: 'count' },
            image: { size: 32768, tile: 256 },
            server: { delay: 50 },
            viewer: {},
            actions: ['open', 'zoom', 'jump', 'pan'],
            zoom: { factor: 8, at: [0.31, 0.4] },
            jump: { factor: 8, at: [0.1, 0.5] }
        }
    };

    // Keys the runner and the page treat as server behaviour rather than viewer options.
    const SERVER_KEYS = Object.keys(SERVER_DEFAULTS);

    // Viewer options only the scheduler branch understands; a baseline build is run once for all of them.
    const BRANCH_KEYS = ['serverProtocol', 'tileLoadBudget'];

    // The scenario with defaults filled in and overrides applied. overrides holds flat keys: a server key,
    // layout keys (layout, count, cols), image keys (size, tile), or a viewer option.
    function resolve(key, overrides) {
        const base = SCENARIOS[key];
        if (!base) {
            throw new Error('Unknown scenario: ' + key + ' (known: ' + Object.keys(SCENARIOS).join(', ') + ')');
        }
        const s = {
            key: key,
            label: base.label,
            layout: Object.assign({ cols: 1 }, base.layout),
            image: Object.assign({}, base.image),
            server: Object.assign({}, SERVER_DEFAULTS, base.server),
            viewer: Object.assign({}, base.viewer),
            actions: base.actions.slice(),
            zoom: base.zoom || { factor: 4, at: [0.5, 0.5] },
            jump: base.jump || { factor: 4, at: [0.25, 0.75] },
            pan: base.pan || { speed: 1, ms: 2000 },
            variants: base.variants || {}
        };
        for (const name of Object.keys(overrides || {})) {
            const value = overrides[name];
            if (SERVER_KEYS.indexOf(name) !== -1) {
                s.server[name] = Number(value);
            } else if (name === 'layout') {
                s.layout.type = value;
            } else if (name === 'count' || name === 'cols') {
                s.layout[name] = Number(value);
            } else if (name === 'size' || name === 'tile') {
                s.image[name] = Number(value);
            } else if (name === 'actions') {
                s.actions = String(value).split('+');
            } else {
                s.viewer[name] = parseValue(value);
            }
        }
        if (s.layout.cols === 'count') {
            s.layout.cols = s.layout.count;
        }
        return s;
    }

    // Command line and query string values arrive as strings.
    function parseValue(value) {
        if (typeof value !== 'string') {
            return value;
        }
        if (value === 'true') {
            return true;
        }
        if (value === 'false') {
            return false;
        }
        if (value !== '' && !isNaN(Number(value))) {
            return Number(value);
        }
        return value;
    }

    // The path segment that carries the server behaviour, see server.js.
    function serverConfig(s, runId) {
        const parts = SERVER_KEYS.map(k => k + '=' + s.server[k]);
        parts.push('size=' + s.image.size, 'tile=' + s.image.tile);
        if (runId) {
            parts.push('run=' + runId);
        }
        return parts.join(',');
    }

    return { SCENARIOS, SERVER_DEFAULTS, SERVER_KEYS, BRANCH_KEYS, resolve, parseValue, serverConfig };
}));
