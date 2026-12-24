/* global OpenSeadragon, BenchScenarios */
// Runs one benchmark scenario, as described by the query string, and publishes the result on
// window.__benchResult for the runner (and in the page for a person).
(function () {
    'use strict';

    // Query parameters that are not scenario overrides.
    // vw, vh: viewer size in CSS pixels (the runner sets the window and devicePixelRatio to match).
    const RESERVED = ['scenario', 'build', 'origin', 'run', 'timeout', 'idle', 'timeline', 'vw', 'vh'];
    const HARD_TIMEOUT_MS = 180000;

    const statusEl = document.getElementById('status');
    const outEl = document.getElementById('out');
    const setStatus = text => {
        statusEl.textContent = text;
    };

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.src = src;
            el.onload = resolve;
            el.onerror = () => reject(new Error('Could not load ' + src));
            document.head.appendChild(el);
        });
    }

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function stats(values) {
        if (!values.length) {
            return { count: 0, total: 0, mean: null, p95: null, max: null };
        }
        const sorted = values.slice().sort((a, b) => a - b);
        const sum = sorted.reduce((a, b) => a + b, 0);
        return {
            count: sorted.length,
            total: sum,
            mean: sum / sorted.length,
            p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
            max: sorted[sorted.length - 1]
        };
    }

    function layoutItems(s, urls) {
        const gap = 0.05;
        return urls.map((url, i) => {
            if (s.layout.type === 'grid') {
                const cols = Math.max(1, s.layout.cols);
                return { tileSource: url, x: (i % cols) * (1 + gap), y: Math.floor(i / cols) * (1 + gap), width: 1 };
            }
            return { tileSource: url, x: 0, y: 0, width: 1 };
        });
    }

    async function main() {
        const q = new URLSearchParams(location.search);
        const config = await (await fetch('/config.json')).json();
        const scenarioKey = q.get('scenario') || 'single-large';
        const build = q.get('build') || 'current';
        const originKey = q.get('origin') || 'h2';
        const originUrl = /^https?:\/\//.test(originKey) ? originKey.replace(/\/$/, '') : config.origins[originKey];
        if (!originUrl) {
            throw new Error('Unknown origin ' + originKey + ' (known: ' + Object.keys(config.origins).join(', ') + ')');
        }
        const runId = q.get('run') || ('manual-' + Date.now().toString(36));
        const overrides = {};
        for (const [k, v] of q) {
            if (RESERVED.indexOf(k) === -1) {
                overrides[k] = v;
            }
        }
        const s = BenchScenarios.resolve(scenarioKey, overrides);
        const viewerEl = document.getElementById('viewer');
        if (Number(q.get('vw')) > 0 && Number(q.get('vh')) > 0) {
            viewerEl.style.width = Number(q.get('vw')) + 'px';
            viewerEl.style.height = Number(q.get('vh')) + 'px';
        }
        const hardTimeout = Number(q.get('timeout')) || HARD_TIMEOUT_MS;
        const viewerTimeout = s.viewer.timeout || 30000;
        // A run with failing tiles never becomes fully loaded; it ends once nothing has happened for longer than
        // a tile could still be waiting before it times out.
        const idleMs = Number(q.get('idle')) || viewerTimeout + 3000;

        setStatus('loading build ' + build);
        await loadScript('/builds/' + encodeURIComponent(build) + '/openseadragon.js');

        const cfg = BenchScenarios.serverConfig(s, runId);
        const urls = [];
        for (let i = 0; i < s.layout.count; i++) {
            urls.push(originUrl + '/t/' + cfg + '/img-' + i + '.dzi');
        }

        // Client-side view of the network: every resource the page fetched from the tile origin.
        const client = { requests: 0, info: 0, tiles: 0, protocols: {} };
        if (performance.setResourceTimingBufferSize) {
            performance.setResourceTimingBufferSize(1000000);
        }
        const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                if (entry.name.indexOf(originUrl) !== 0) {
                    continue;
                }
                client.requests++;
                if (/\.dzi$/.test(entry.name)) {
                    client.info++;
                } else if (/_files\//.test(entry.name)) {
                    client.tiles++;
                }
                const proto = entry.nextHopProtocol || '(not exposed)';
                client.protocols[proto] = (client.protocols[proto] || 0) + 1;
            }
        });
        observer.observe({ type: 'resource', buffered: true });

        const m = {
            tilesLoaded: 0,
            tilesFailed: 0,
            firstTileAt: 0,
            jobsAdded: 0,
            failReasons: {},
            lastProgress: 0,
            updates: [],
            busyUpdates: [],
            frames: 0,
            animating: false,
            animationFinishedFrame: -1,
            animationFinishedAt: -1,
            tilesAtFinish: 0,
            frameIntervals: [],
            lastFrameAt: 0,
            peakInFlight: 0,
            // Longest stretch without a tile loading or failing, while something was still loading.
            maxGapMs: 0,
            maxGapAt: 0
        };

        const viewerOptions = Object.assign({
            id: 'viewer',
            prefixUrl: '/build/images/',
            showNavigationControl: false,
            crossOriginPolicy: 'Anonymous'
        }, s.viewer);

        setStatus('opening ' + s.layout.count + ' image(s) from ' + originUrl);
        const t0 = performance.now();
        m.lastProgress = t0;
        const viewer = OpenSeadragon(Object.assign({}, viewerOptions, { tileSources: layoutItems(s, urls) }));
        window.__benchViewer = viewer;

        const noteProgress = () => {
            const now = performance.now();
            if (now - m.lastProgress > m.maxGapMs) {
                m.maxGapMs = now - m.lastProgress;
                m.maxGapAt = m.lastProgress - t0;
            }
            m.lastProgress = now;
        };
        viewer.addHandler('tile-loaded', () => {
            m.tilesLoaded++;
            if (!m.firstTileAt) {
                m.firstTileAt = performance.now();
            }
            noteProgress();
        });
        viewer.addHandler('tile-load-failed', event => {
            m.tilesFailed++;
            noteProgress();
            const reason = String(event.message || 'unknown').slice(0, 80);
            m.failReasons[reason] = (m.failReasons[reason] || 0) + 1;
        });
        // An opened image is progress too: with slow info requests and a short tile timeout, opening every
        // image can take longer than the idle limit before the first tile arrives. Not counted in maxGapMs,
        // which is about tiles.
        viewer.world.addHandler('add-item', () => {
            m.lastProgress = performance.now();
        });
        viewer.addHandler('add-item-failed', event => {
            m.lastProgress = performance.now();
            const reason = 'add-item-failed: ' + String(event.message || '').slice(0, 60);
            m.failReasons[reason] = (m.failReasons[reason] || 0) + 1;
        });
        viewer.addHandler('animation-finish', () => {
            m.animating = false;
            m.animationFinishedFrame = m.frames;
            m.animationFinishedAt = performance.now();
            m.tilesAtFinish = m.tilesLoaded;
        });

        // Per-frame cost of world.update(), which is where tiles are selected.
        const world = viewer.world;
        const originalUpdate = world.update;
        // Busy frames are the ones where some item still wants tiles: a run that settles sooner has fewer
        // cheap idle frames, so the mean over all frames alone favours the slower run.
        const anyItemLoading = () => {
            for (let i = 0; i < world.getItemCount(); i++) {
                if (!world.getItemAt(i).getFullyLoaded()) {
                    return true;
                }
            }
            return false;
        };
        world.update = function () {
            const busy = anyItemLoading();
            const start = performance.now();
            const result = originalUpdate.apply(this, arguments);
            const elapsed = performance.now() - start;
            m.updates.push(elapsed);
            if (busy) {
                m.busyUpdates.push(elapsed);
            }
            return result;
        };

        const scheduler = OpenSeadragon.tileLoadScheduler;
        const schedulerOrigin = new URL(originUrl).origin;
        const sampleFrame = now => {
            m.frames++;
            if (m.lastFrameAt) {
                m.frameIntervals.push(now - m.lastFrameAt);
            }
            m.lastFrameAt = now;
            if (scheduler && scheduler.inFlightFor) {
                m.peakInFlight = Math.max(m.peakInFlight, scheduler.inFlightFor(schedulerOrigin));
            }
            requestAnimationFrame(sampleFrame);
        };
        requestAnimationFrame(sampleFrame);

        // Opt-in (?timeline=1): loader and scheduler state every 100 ms, to tell a dispatch stall (slots free,
        // wanted tiles, nothing started) from a slow network (slots full).
        const timeline = [];
        let timelineTimer = null;
        // Tile requests started, counted at the loader: the pan phase compares them with tiles loaded.
        const loader = viewer.imageLoader;
        const originalAddJob = loader.addJob;
        loader.addJob = function () {
            m.jobsAdded++;
            return originalAddJob.apply(this, arguments);
        };
        if (q.get('timeline')) {
            timelineTimer = setInterval(() => {
                const items = [];
                for (let i = 0; i < world.getItemCount(); i++) {
                    const item = world.getItemAt(i);
                    if (!item.getFullyLoaded()) {
                        items.push([i, item._wishList ? item._wishList.length : -1, item._wishListHead || 0,
                            item._wishListTruncated ? 1 : 0, item._loadPlan ? 1 : 0, item._schedulerRegistered ? 1 : 0]);
                    }
                }
                timeline.push({
                    t: Math.round(performance.now() - t0),
                    loaded: m.tilesLoaded,
                    added: m.jobsAdded,
                    inFlight: scheduler && scheduler.inFlightFor ? scheduler.inFlightFor(schedulerOrigin) : null,
                    budget: scheduler && scheduler.budgetFor ? scheduler.budgetFor(schedulerOrigin) : null,
                    jip: loader.jobsInProgress,
                    queue: loader.jobQueue.length,
                    failed: loader.failedTiles.length,
                    retry: loader._retryTimers ? loader._retryTimers.length : null,
                    // [index, wish list length, head, truncated, load plan, registered] of items not fully loaded
                    items: items
                });
            }, 100);
        }

        const fullyLoaded = () => {
            const count = world.getItemCount();
            if (count !== s.layout.count) {
                return false;
            }
            for (let i = 0; i < count; i++) {
                if (!world.getItemAt(i).getFullyLoaded()) {
                    return false;
                }
            }
            // The animation has to be over, and its last frames drawn, for the view to be final.
            return !m.animating && m.frames - m.animationFinishedFrame > 2;
        };

        async function phase(name, started, animated) {
            const loadedBefore = m.tilesLoaded;
            const failedBefore = m.tilesFailed;
            m.lastProgress = performance.now();
            for (;;) {
                const now = performance.now();
                if (fullyLoaded()) {
                    const result = {
                        ok: true, ms: now - started, tilesLoaded: m.tilesLoaded - loadedBefore,
                        tilesFailed: m.tilesFailed - failedBefore
                    };
                    if (animated && m.animationFinishedAt >= started) {
                        // The animation's own length is set by animationTime; what loading controls is how much
                        // is still missing when the view arrives.
                        result.arrivalMs = m.animationFinishedAt - started;
                        result.afterArrivalMs = Math.max(0, now - m.animationFinishedAt);
                        result.tilesBeforeArrival = m.tilesAtFinish - loadedBefore;
                    }
                    return result;
                }
                const reason = now - t0 > hardTimeout ? 'timeout' : (now - m.lastProgress > idleMs ? 'idle' : null);
                if (reason) {
                    return {
                        ok: false, reason: reason, ms: null, lastProgressMs: m.lastProgress - started,
                        tilesLoaded: m.tilesLoaded - loadedBefore, tilesFailed: m.tilesFailed - failedBefore,
                        items: world.getItemCount()
                    };
                }
                setStatus(name + ': ' + Math.round(now - started) + ' ms, ' + m.tilesLoaded + ' tiles loaded, ' +
                    m.tilesFailed + ' failed');
                await sleep(10);
            }
        }

        const actions = {};
        actions.open = await phase('open', t0);

        if (s.actions.indexOf('zoom') !== -1 && actions.open.ok) {
            const home = viewer.viewport.getHomeBounds();
            const target = new OpenSeadragon.Point(
                home.x + s.zoom.at[0] * home.width,
                home.y + s.zoom.at[1] * home.height
            );
            const zoom = viewer.viewport.getHomeZoom() * s.zoom.factor;
            m.animating = true;
            const started = performance.now();
            viewer.viewport.panTo(target);
            viewer.viewport.zoomTo(zoom);
            actions.zoom = await phase('zoom', started, true);
        }

        if (s.actions.indexOf('jump') !== -1 && actions.open.ok && (!actions.zoom || actions.zoom.ok)) {
            // Without animation: the time measured is loading alone.
            const home = viewer.viewport.getHomeBounds();
            const target = new OpenSeadragon.Point(
                home.x + s.jump.at[0] * home.width,
                home.y + s.jump.at[1] * home.height
            );
            const started = performance.now();
            m.animating = false;
            m.animationFinishedFrame = m.frames;
            viewer.viewport.panTo(target, true);
            viewer.viewport.zoomTo(viewer.viewport.getHomeZoom() * s.jump.factor, null, true);
            actions.jump = await phase('jump', started, false);
        }

        if (s.actions.indexOf('pan') !== -1 && actions.open.ok && Object.keys(actions).every(k => actions[k].ok)) {
            // A steady drag, moved without springs every frame: what matters is how much of the view stays
            // loaded while it moves, and how long the rest takes once it stops.
            const loadedBefore = m.tilesLoaded;
            const jobsBefore = m.jobsAdded;
            let samples = 0;
            let loadedSamples = 0;
            const sampler = setInterval(() => {
                samples++;
                if (!anyItemLoading()) {
                    loadedSamples++;
                }
            }, 100);
            const panStart = performance.now();
            await new Promise(resolve => {
                let last = panStart;
                const step = now => {
                    const elapsed = Math.min(now, panStart + s.pan.ms) - last;
                    last = now;
                    const width = viewer.viewport.getBounds(true).width;
                    viewer.viewport.panBy(new OpenSeadragon.Point(width * s.pan.speed * elapsed / 1000, 0), true);
                    if (now - panStart < s.pan.ms) {
                        requestAnimationFrame(step);
                    } else {
                        resolve();
                    }
                };
                requestAnimationFrame(step);
            });
            clearInterval(sampler);
            const stopped = performance.now();
            m.animating = false;
            m.animationFinishedFrame = m.frames;
            const pan = await phase('pan', stopped, false);
            pan.motionMs = stopped - panStart;
            pan.loadedShareDuringMotion = samples ? loadedSamples / samples : null;
            // Started during the drag and after it, vs loaded in the same time: the excess was wasted or aborted.
            pan.tilesRequested = m.jobsAdded - jobsBefore;
            pan.tilesLoadedTotal = m.tilesLoaded - loadedBefore;
            actions.pan = pan;
        }

        if (timelineTimer) {
            clearInterval(timelineTimer);
        }
        // Let aborted requests reach the server's books before reading them.
        await sleep(300);
        observer.disconnect();
        let server = null;
        try {
            server = await (await fetch('/stats/' + encodeURIComponent(runId))).json();
        } catch (e) {
            server = { error: String(e) };
        }

        const viewerOptionsReported = Object.assign({}, viewerOptions);
        const result = {
            ok: Object.keys(actions).every(k => actions[k].ok),
            scenario: scenarioKey,
            label: s.label,
            build: build,
            osdVersion: OpenSeadragon.version && OpenSeadragon.version.versionStr,
            origin: originKey,
            originUrl: originUrl,
            run: runId,
            overrides: overrides,
            layout: s.layout,
            screen: { width: viewerEl.clientWidth, height: viewerEl.clientHeight, dpr: window.devicePixelRatio },
            image: s.image,
            serverConfig: s.server,
            viewerOptions: viewerOptionsReported,
            actions: actions,
            openMs: actions.open.ms,
            zoomMs: actions.zoom ? actions.zoom.ms : null,
            zoomAfterArrivalMs: actions.zoom && actions.zoom.ok ? actions.zoom.afterArrivalMs : null,
            jumpMs: actions.jump ? actions.jump.ms : null,
            panAfterMs: actions.pan && actions.pan.ok ? actions.pan.ms : null,
            panLoadedShare: actions.pan ? actions.pan.loadedShareDuringMotion : null,
            panRequests: actions.pan ? actions.pan.tilesRequested : null,
            firstTileMs: m.firstTileAt ? m.firstTileAt - t0 : null,
            frameMs: stats(m.frameIntervals),
            settledMs: m.lastProgress - t0,
            maxGapMs: m.maxGapMs,
            maxGapAt: m.maxGapAt,
            timeline: timelineTimer ? timeline : undefined,
            tilesLoaded: m.tilesLoaded,
            tilesFailed: m.tilesFailed,
            failReasons: m.failReasons,
            client: client,
            updateMs: stats(m.updates),
            busyUpdateMs: stats(m.busyUpdates),
            frames: m.frames,
            scheduler: scheduler && scheduler.inFlightFor ? {
                peakInFlight: m.peakInFlight,
                limit: scheduler.limitFor ? scheduler.limitFor(schedulerOrigin) : null,
                budget: scheduler.budgetFor ? scheduler.budgetFor(schedulerOrigin) : null
            } : null,
            server: server,
            userAgent: navigator.userAgent
        };
        return result;
    }

    main().then(result => {
        setStatus((result.ok ? 'done' : 'finished with problems') + ': open ' + fmt(result.openMs) +
            (result.zoomMs !== null ? ', zoom ' + fmt(result.zoomMs) : '') + ', failed ' + result.tilesFailed);
        outEl.textContent = JSON.stringify(result, null, 2);
        window.__benchResult = result;
    }, error => {
        setStatus('error: ' + error.message);
        outEl.textContent = String(error.stack || error);
        window.__benchResult = { ok: false, error: String(error.message || error) };
    });

    function fmt(ms) {
        return ms === null || ms === undefined ? '—' : Math.round(ms) + ' ms';
    }
}());
