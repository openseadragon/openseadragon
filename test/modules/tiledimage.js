/* global QUnit, $, Util, testLog */

(function() {
    let viewer;

    const precision = 0.000000001;

    QUnit.module('TiledImage', {
        beforeEach: function() {
            $('<div id="example"></div>').appendTo("#qunit-fixture");

            testLog.reset();

            // eslint-disable-next-line new-cap
            viewer = OpenSeadragon({
                id: 'example',
                prefixUrl: '/build/openseadragon/images/',
                springStiffness: 100, // Faster animation = faster tests
                drawer: 'canvas', // always use canvas drawer for these tests
            });
        },
        afterEach: function() {
            if (viewer){
                viewer.destroy();
            }

            viewer = null;
        }
    });

    // ----------
    const checkBounds = function(assert, image, expected, message) {
        const bounds = image.getBounds();
        assert.equal(bounds.x, expected.x, message + ' x');
        assert.equal(bounds.y, expected.y, message + ' y');
        assert.equal(bounds.width, expected.width, message + ' width');
        assert.equal(bounds.height, expected.height, message + ' height');
    };

    // ----------
    QUnit.test('metrics', function(assert) {
        const done = assert.async();
        let handlerCount = 0;

        viewer.addHandler('open', function(event) {
            const image = viewer.world.getItemAt(0);
            const contentSize = image.getContentSize();
            const sizeInWindowCoords = image.getSizeInWindowCoordinates();
            assert.equal(contentSize.x, 500, 'contentSize.x');
            assert.equal(contentSize.y, 2000, 'contentSize.y');
            assert.equal(sizeInWindowCoords.x, 125, 'sizeInWindowCoords.x');
            assert.equal(sizeInWindowCoords.y, 500, 'sizeInWindowCoords.y');

            checkBounds(assert, image, new OpenSeadragon.Rect(5, 6, 10, 40), 'initial bounds');

            const scale = image.getContentSize().x / image.getBounds().width;
            const viewportPoint = new OpenSeadragon.Point(10, 11);
            const imagePoint = viewportPoint.minus(image.getBounds().getTopLeft()).times(scale);

            assert.propEqual(image.viewportToImageCoordinates(viewportPoint), imagePoint, 'viewportToImageCoordinates');
            assert.propEqual(image.imageToViewportCoordinates(imagePoint), viewportPoint, 'imageToViewportCoordinates');

            const viewportRect = new OpenSeadragon.Rect(viewportPoint.x, viewportPoint.y, 6, 7);
            const imageRect = new OpenSeadragon.Rect(imagePoint.x, imagePoint.y,
                viewportRect.width * scale, viewportRect.height * scale);

            assert.propEqual(image.viewportToImageRectangle(viewportRect), imageRect, 'viewportToImageRectangle');
            assert.propEqual(image.imageToViewportRectangle(imageRect), viewportRect, 'imageToViewportRectangle');

            image.addHandler('bounds-change', function boundsChangeHandler(event) {
                image.removeHandler('bounds-change', boundsChangeHandler);
                handlerCount++;
            });

            image.setPosition(new OpenSeadragon.Point(7, 8));
            checkBounds(assert, image, new OpenSeadragon.Rect(7, 8, 10, 40), 'bounds after position');

            image.setWidth(5);
            checkBounds(assert, image, new OpenSeadragon.Rect(7, 8, 5, 20), 'bounds after width');

            image.setHeight(4);
            checkBounds(assert, image, new OpenSeadragon.Rect(7, 8, 1, 4), 'bounds after width');

            viewer.addHandler('zoom', function zoomHandler(event) {
                const sizeInWindowCoords = image.getSizeInWindowCoordinates();
                viewer.removeHandler('zoom', zoomHandler);
                handlerCount++;
                assert.equal(sizeInWindowCoords.x, 4000, 'sizeInWindowCoords.x after zoom');
                assert.equal(sizeInWindowCoords.y, 16000, 'sizeInWindowCoords.y after zoom');
            });

            viewer.viewport.zoomTo(8, null, true);

            assert.equal(handlerCount, 2, 'correct number of handlers called');

            done();
        });

        viewer.open({
            tileSource: '/test/data/tall.dzi',
            x: 5,
            y: 6,
            width: 10
        });
    });

    // ----------
    QUnit.test('animation', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function() {
            const image = viewer.world.getItemAt(0);
            assert.propEqual(image.getBounds(), new OpenSeadragon.Rect(0, 0, 1, 1), 'target bounds on open');
            assert.propEqual(image.getBounds(true), new OpenSeadragon.Rect(0, 0, 1, 1), 'current bounds on open');

            image.setPosition(new OpenSeadragon.Point(1, 2));
            assert.propEqual(image.getBounds(), new OpenSeadragon.Rect(1, 2, 1, 1), 'target bounds after position');
            assert.propEqual(image.getBounds(true), new OpenSeadragon.Rect(0, 0, 1, 1), 'current bounds after position');

            image.setWidth(3);
            assert.propEqual(image.getBounds(), new OpenSeadragon.Rect(1, 2, 3, 3), 'target bounds after width');
            assert.propEqual(image.getBounds(true), new OpenSeadragon.Rect(0, 0, 1, 1), 'current bounds after width');

            viewer.addHandler('animation-finish', function animationHandler() {
                viewer.removeHandler('animation-finish', animationHandler);
                Util.assertRectangleEquals(assert,  new OpenSeadragon.Rect(1, 2, 3, 3), image.getBounds(), precision, 'target bounds after animation');
                Util.assertRectangleEquals(assert,  new OpenSeadragon.Rect(1, 2, 3, 3), image.getBounds(true), precision, 'target bounds after animation');
                done();
            });
        });

        viewer.open('/test/data/testpattern.dzi');
    });

    // ----------
    QUnit.test('update', function(assert) {
        const done = assert.async();
        let handlerCount = 0;
        const expectedHandlers = 4;

        viewer.addHandler('open', function(event) {
            const image = viewer.world.getItemAt(0);
            assert.equal(image.needsDraw(), true, 'needs draw after open');

            viewer.addHandler('update-level', function updateLevelHandler(event) {
                viewer.removeHandler('update-level', updateLevelHandler);
                handlerCount++;
                assert.equal(event.eventSource, viewer, 'sender of update-level event was viewer');
                assert.equal(event.tiledImage, image, 'tiledImage of update-level event is correct');
                assert.ok('havedrawn' in event, 'update-level event includes havedrawn');
                assert.ok('level' in event, 'update-level event includes level');
                assert.ok('opacity' in event, 'update-level event includes opacity');
                assert.ok('visibility' in event, 'update-level event includes visibility');
                assert.ok('topleft' in event, 'update-level event includes topleft');
                assert.ok('bottomright' in event, 'update-level event includes bottomright');
                assert.ok('currenttime' in event, 'update-level event includes currenttime');
                assert.ok('best' in event, 'update-level event includes best');
            });

            viewer.addHandler('update-tile', function updateTileHandler(event) {
                viewer.removeHandler('update-tile', updateTileHandler);
                handlerCount++;
                assert.equal(event.eventSource, viewer, 'sender of update-tile event was viewer');
                assert.equal(event.tiledImage, image, 'tiledImage of update-level event is correct');
                assert.ok(event.tile, 'update-tile event includes tile');
            });


            viewer.addHandler('tile-drawing', function tileDrawingHandler(event) {
                viewer.removeHandler('tile-drawing', tileDrawingHandler);
                handlerCount++;
                assert.equal(event.eventSource, viewer, 'sender of tile-drawing event was viewer');
                assert.equal(event.tiledImage, image, 'tiledImage of update-level event is correct');
                assert.ok(event.tile, 'tile-drawing event includes a tile');
                assert.ok(event.context, 'tile-drawing event includes a context');
                assert.ok(event.rendered, 'tile-drawing event includes a rendered');
            });



            viewer.addHandler('tiled-image-drawn', function tileDrawnHandler(event) {
                viewer.removeHandler('tiled-image-drawn', tileDrawnHandler);
                handlerCount++;
                assert.equal(event.eventSource, viewer, 'sender of tiled-image-drawn event was viewer');
                assert.equal(event.tiledImage, image, 'tiledImage of update-level event is correct');
                assert.ok(event.tiles, 'tiled-image-drawn event includes tiles');

                assert.equal(handlerCount, expectedHandlers, 'correct number of handlers called');
                done();
            });

            viewer.drawer.draw( [ image ] );
        });

        viewer.open('/test/data/testpattern.dzi');
    });

    // ----------
    QUnit.test('reset', function(assert) {
        const done = assert.async();
        viewer.addHandler('tiled-image-drawn', function updateHandler() {
            viewer.removeHandler('tiled-image-drawn', updateHandler);
            assert.ok(viewer.tileCache.numTilesLoaded() > 0, 'we have tiles after tiled-image-drawn');
            viewer.world.getItemAt(0).reset();
            assert.equal(viewer.tileCache.numTilesLoaded(), 0, 'no tiles after reset');

            viewer.addHandler('tiled-image-drawn', function updateHandler2() {
                viewer.removeHandler('tiled-image-drawn', updateHandler2);

                setTimeout(() => {
                    assert.ok(viewer.tileCache.numTilesLoaded() > 0, 'more tiles load');
                    viewer.world.getItemAt(0).destroy();
                    assert.equal(viewer.tileCache.numTilesLoaded(), 0, 'no tiles after destroy');
                    done();
                }, 20);
            });
        });

        assert.equal(viewer.tileCache.numTilesLoaded(), 0, 'no tiles at start');

        viewer.open('/test/data/testpattern.dzi');
    });

    // ----------
    QUnit.test('clip', function(assert) {
        const done = assert.async();
        const clip = new OpenSeadragon.Rect(100, 100, 800, 800);

        viewer.addHandler('open', function() {
            const image = viewer.world.getItemAt(0);
            assert.propEqual(image.getClip(), clip, 'image has correct clip');

            image.setClip(null);
            assert.equal(image.getClip(), null, 'clip is cleared');

            image.setClip(clip);
            assert.propEqual(image.getClip(), clip, 'clip is set correctly');

            Util.spyOnce(viewer.drawer, '_setClip', function(rect) {
                const homeBounds = viewer.viewport.getHomeBounds();
                const canvasClip = viewer.drawer
                    .viewportToDrawerRectangle(homeBounds);
                const precision = 0.00000001;
                Util.assertRectangleEquals(assert, rect, canvasClip, precision,
                    'clipping should be ' + canvasClip);
                done();
            });
        });

        viewer.open({
            tileSource: '/test/data/testpattern.dzi',
            clip: clip
        });
    });

    // ----------
    QUnit.test('tile load rate boost decays once per frame, not once per level', function(assert) {
        const done = assert.async();

        viewer.addHandler('open', function() {
            const image = viewer.world.getItemAt(0);
            const steady = image.maxTilesPerFrame;

            // _updateLevel runs once per pyramid level, so decaying there collapsed the whole boost within a
            // single frame and the boost never actually did anything.
            image._boostTileLoadingRate();
            const boosted = image._currentMaxTilesPerFrame;
            assert.equal(boosted, steady * 10, 'Boost raises the per-frame allowance tenfold.');

            image._updateLevelsForViewport();
            assert.equal(image._currentMaxTilesPerFrame, Math.ceil(boosted / 2),
                'One frame halves the allowance exactly once, whatever the level count.');

            // And it must bottom out at the configured steady-state value rather than decaying to nothing.
            for (let i = 0; i < 20; i++) {
                image._updateLevelsForViewport();
            }
            assert.equal(image._currentMaxTilesPerFrame, steady,
                'The allowance decays down to maxTilesPerFrame and stops there.');

            done();
        });

        viewer.open({
            tileSource: '/test/data/testpattern.dzi'
        });
    });

    // ----------
    QUnit.test('with serverProtocol false the boost decays once per level visited, as before the scheduler', function(assert) {
        const done = assert.async();
        const previousProtocol = viewer.serverProtocol;
        viewer.serverProtocol = false;

        viewer.addHandler('open', function() {
            viewer.serverProtocol = previousProtocol;
            const image = viewer.world.getItemAt(0);
            assert.notOk(image.serverProtocol, 'The image loads without the scheduler.');
            const steady = image.maxTilesPerFrame;

            // Count the levels one frame visits.
            let levels = 0;
            const originalUpdateLevel = image._updateLevel;
            image._updateLevel = function() {
                levels++;
                return originalUpdateLevel.apply(this, arguments);
            };

            image._boostTileLoadingRate();
            image._updateLevelsForViewport();
            image._updateLevel = originalUpdateLevel;
            assert.ok(levels > 1, 'The frame visits several levels.');

            // Halving 10x per visited level; the candidates are capped at the allowance of the last level.
            let expected = steady * 10;
            let lastLevelLimit = expected;
            for (let i = 0; i < levels; i++) {
                lastLevelLimit = expected;
                expected = Math.max(Math.ceil(expected / 2), steady);
            }
            assert.equal(image._currentMaxTilesPerFrame, expected, 'One halving per visited level.');
            assert.equal(image._loadCandidateLimit, lastLevelLimit,
                'Candidates are capped at the allowance of the last level visited.');

            done();
        });

        viewer.open({
            tileSource: '/test/data/testpattern.dzi'
        });
    });

    // ----------
    QUnit.test('tile load rate is re-boosted whenever tiles become needed', function(assert) {
        const done = assert.async();

        viewer.addHandler('open', function() {
            const image = viewer.world.getItemAt(0);

            // Settle the allowance at its steady-state value.
            image._setFullyLoaded(true);
            for (let i = 0; i < 20; i++) {
                image._updateLevelsForViewport();
            }
            assert.equal(image._currentMaxTilesPerFrame, image.maxTilesPerFrame, 'Allowance starts settled.');

            // Discovering that the view is incomplete - what a pan or zoom does - must refill fast rather than
            // trickle at the steady-state rate. Before this, only reset() ever re-armed the boost.
            image._setFullyLoaded(false);
            assert.equal(image._currentMaxTilesPerFrame, image.maxTilesPerFrame * 10,
                'Becoming not-fully-loaded re-boosts the per-frame allowance.');

            done();
        });

        viewer.open({
            tileSource: '/test/data/testpattern.dzi'
        });
    });

    // ----------
    QUnit.test('load candidates are ranked by deadline first', function(assert) {
        const compare = OpenSeadragon.TiledImage.prototype._sortTilesComparator;

        // The tile that has to be requested first goes first, whatever its other scores.
        const later = {loadDeadline: 200, visibility: 100, squaredDistance: 0};
        const sooner = {loadDeadline: 100, visibility: 1, squaredDistance: 1000};
        assert.ok(compare(sooner, later) < 0, 'An earlier deadline sorts first.');
        assert.ok(compare(later, sooner) > 0, 'And the comparator is antisymmetric.');

        // Equal deadlines fall back to the visibility-then-distance ordering.
        const near = {loadDeadline: 5, visibility: 1, squaredDistance: 1};
        const far = {loadDeadline: 5, visibility: 1, squaredDistance: 2};
        assert.ok(compare(near, far) < 0, 'Equal visibility still falls back to the closer tile.');
        assert.ok(compare({loadDeadline: 5, visibility: 2, squaredDistance: 9}, near) < 0,
            'Higher visibility still wins at the same deadline.');
    });

    // ----------
    // Load planning while animating. Time is stubbed so the springs are deterministic. The callback gets
    // `configure(seconds, stiffness)` to set every spring's duration and stiffness, and `startAt(zoom, center)`
    // to jump there and let enough time pass that the next animation is a single, deliberate one.
    const withPlanningViewer = function(assert, callback) {
        const done = assert.async();
        const originalNow = OpenSeadragon.now;
        // Ahead of every timestamp the springs already carry, so that the stubbed clock never runs backwards.
        let now = originalNow() + 60000;
        const clock = {
            get: () => now,
            set: t => {
                now = t;
            }
        };

        viewer.addOnceHandler('open', function() {
            const image = viewer.world.getItemAt(0);
            const viewport = viewer.viewport;
            const scheduler = OpenSeadragon.tileLoadScheduler;
            const originalLatency = scheduler.latencyFor;
            OpenSeadragon.now = () => now;
            // The measured latency depends on whatever ran before; the plans below assume 150 ms.
            scheduler.latencyFor = () => 150;
            try {
                const configure = function(seconds, stiffness) {
                    const springs = [viewport.zoomSpring, viewport.centerSpringX, viewport.centerSpringY,
                        viewport.degreesSpring, image._xSpring, image._ySpring, image._scaleSpring,
                        image._degreesSpring];
                    for (const spring of springs) {
                        spring.animationTime = seconds;
                        spring.springStiffness = stiffness;
                    }
                };
                const startAt = function(zoom, center) {
                    viewport.zoomTo(zoom, null, true);
                    viewport.panTo(center, true);
                    viewport.update();
                    now += 5000;
                    viewport.update();
                };
                callback(image, viewport, clock, configure, startAt);
            } finally {
                OpenSeadragon.now = originalNow;
                scheduler.latencyFor = originalLatency;
            }
            done();
        });
        viewer.open({tileSource: '/test/data/testpattern.dzi'});
    };

    QUnit.test('at rest there is no load plan', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock) {
            viewport.update();
            assert.strictEqual(image._planLoad(clock.get()), null, 'A settled view loads what it shows.');
        });
    });

    QUnit.test('a fast animation loads only its destination', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(0.3, 6.5);
            startAt(4, new OpenSeadragon.Point(0.1, 0.1));
            viewport.panTo(new OpenSeadragon.Point(0.9, 0.4));

            const plan = image._planLoad(clock.get());
            assert.ok(plan, 'An animating view has a plan.');
            assert.equal(plan.samples.length, 1, 'Only the destination is planned.');
            assert.ok(plan.samples[0].destination, 'And it is the destination.');
            assert.equal(plan.samples[0].deadline, clock.get(), 'It is to be requested right away.');
        });
    });

    QUnit.test('a slow animation loads ahead without delaying its destination', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(10, 1);
            startAt(4, new OpenSeadragon.Point(0.1, 0.1));
            viewport.panTo(new OpenSeadragon.Point(0.9, 0.4));

            const now = clock.get();
            const plan = image._planLoad(now);
            const destination = plan.samples.find(s => s.destination);
            const path = plan.samples.filter(s => !s.destination);
            assert.ok(destination, 'The destination is always planned.');
            assert.ok(path.length > 0, 'Positions along the way are planned.');

            const latency = OpenSeadragon.tileLoadScheduler.latencyFor(image._schedulerOrigin);
            for (let i = 0; i < path.length; i++) {
                assert.ok(path[i].deadline >= now, 'A path sample is never already late.');
                assert.ok(path[i].deadline <= destination.deadline,
                    'A path sample is requested before the destination has to start.');
                if (i > 0) {
                    assert.ok(path[i].deadline > path[i - 1].deadline, 'Path samples follow the animation.');
                }
            }
            assert.ok(destination.deadline + latency <= plan.arrival,
                'The destination still starts in time to arrive before the user does.');

            // The wish list follows the deadlines and holds destination tiles as well as tiles on the way.
            image._updateLevelsForViewport();
            const wish = image._wishList;
            assert.ok(wish.length > 0, 'Tiles were selected.');
            for (let i = 1; i < wish.length; i++) {
                assert.ok(wish[i - 1].loadDeadline <= wish[i].loadDeadline, 'The wish list is sorted by deadline.');
            }
            assert.ok(wish.some(tile => tile.inLoadArea), 'Destination tiles are wanted.');
            assert.ok(wish.some(tile => !tile.inLoadArea), 'Tiles along the way are wanted.');
        });
    });

    QUnit.test('positions the view only rushes through are not loaded', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(10, 1);
            startAt(4, new OpenSeadragon.Point(0.1, 0.1));
            viewport.panTo(new OpenSeadragon.Point(0.9, 0.4));

            image._minPathDwell = 1e9;
            const plan = image._planLoad(clock.get());
            assert.equal(plan.samples.length, 1, 'With no position worth the dwell, only the destination is left.');
            assert.equal(plan.samples[0].deadline, clock.get(),
                'The destination is not put off for positions that were not planned after all.');
            assert.equal(plan.pathReason, 'dwell', 'The plan says why nothing along the way was planned.');
        });
    });

    // _planPath() with a chosen arrival and destination demand, on a slow pan whose positions all dwell long
    // enough. Latency is stubbed to 150 ms.
    const planPathWith = function(image, viewport, clock, configure, startAt, arrivalIn, demand) {
        configure(10, 1);
        startAt(4, new OpenSeadragon.Point(0.1, 0.1));
        viewport.panTo(new OpenSeadragon.Point(0.9, 0.4));
        const now = clock.get();
        const plan = image._planLoad(now, false);
        plan.arrival = now + arrivalIn;
        // The scheduler is page-wide: images left over from other tests would add their own demand.
        const scheduler = OpenSeadragon.tileLoadScheduler;
        const originalDemand = scheduler.destinationDemandFor;
        scheduler.destinationDemandFor = (origin, self, own) => own;
        try {
            image._planPath(plan, now, demand);
        } finally {
            scheduler.destinationDemandFor = originalDemand;
        }
        return plan;
    };

    QUnit.test('a destination that fits one round of requests leaves time for the way there', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            // The budget _planPath() divides by: the scheduler's for a scheduled image, else the loader's.
            const scheduler = OpenSeadragon.tileLoadScheduler;
            const budget = Math.max(1, image.serverProtocol ? scheduler.budgetFor(image._schedulerOrigin) :
                (image._imageLoader && image._imageLoader.jobLimit) || 6);
            // Requests run in parallel, so a budget-full of destination tiles takes one latency (150 ms),
            // 225 ms with the safety factor: 400 ms to arrival leave room for the way there.
            const plan = planPathWith(image, viewport, clock, configure, startAt, 400, budget);
            assert.ok(plan.samples.length > 1, 'Positions along the way are planned.');
            assert.equal(plan.pathReason, 'ok', 'The plan says so.');
            assert.ok(plan.samples[0].deadline + 150 <= plan.arrival,
                'The destination still starts in time to arrive before the user does.');
        });
    });

    QUnit.test('a destination fully requested leaves the rest of the way open', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            const plan = planPathWith(image, viewport, clock, configure, startAt, 200, 0);
            assert.ok(plan.samples.length > 1, 'With nothing left to protect, a position just ahead is planned.');
            assert.ok(plan.samples.slice(1).every(s => s.time >= clock.get() + 150 && s.time <= plan.arrival),
                'Only positions a request can still reach before arrival.');
        });
    });

    QUnit.test('nothing is planned along the way when no request could arrive in time', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            const plan = planPathWith(image, viewport, clock, configure, startAt, 100, 0);
            assert.equal(plan.samples.length, 1, 'Only the destination.');
            assert.equal(plan.pathReason, 'noTime', 'Latency exceeds the time to arrival.');

            const busy = planPathWith(image, viewport, clock, configure, startAt, 400, 1000);
            assert.equal(busy.samples.length, 1, 'A destination that needs all the time gets it.');
            assert.equal(busy.pathReason, 'noSlack', 'The plan says so.');
            assert.equal(busy.samples[0].deadline, clock.get(), 'And it is requested right away.');
        });
    });

    QUnit.test('a target that keeps changing loads its destination coarse and first', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(10, 1);
            startAt(2, new OpenSeadragon.Point(0.5, 0.5));
            // A burst of wheel zooms, one every 80 ms.
            for (let i = 0; i < 4; i++) {
                viewport.zoomBy(1.2, new OpenSeadragon.Point(0.6, 0.6));
                clock.set(clock.get() + 80);
                viewport.update();
            }
            const plan = image._planLoad(clock.get());
            assert.equal(plan.samples.length, 1, 'Nothing along the way is planned.');
            const destination = plan.samples[0];
            assert.deepEqual(destination.levels, [destination.level - 1],
                'The destination is loaded one level coarser while it may still move.');
        });
    });

    QUnit.test('the coarser destination level is one the draw loop does not discard', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(10, 1);
            image.discardLevelsBelowDownsampleRatio = 4;
            startAt(2, new OpenSeadragon.Point(0.5, 0.5));
            viewport.zoomTo(16);
            const plan = image._planLoad(clock.get(), false);
            const destination = plan.samples[0];
            // The test pattern halves per level, so with a ratio of 4 every other level is discarded.
            assert.deepEqual(destination.levels, [destination.level, destination.level - 2],
                'The level below the destination that is drawn is planned, not the discarded one.');
        });
    });

    QUnit.test('a hidden image adds no destination demand', function(assert) {
        withPlanningViewer(assert, function(image) {
            image.setOpacity(0);
            image._updateLevelsForViewport();
            const asking = {};
            assert.equal(OpenSeadragon.tileLoadScheduler.destinationDemandFor(image._schedulerOrigin, asking, 5), 5,
                'Only the asking image counts.');
        });
    });

    QUnit.test('a zoom animation loads the destination at the destination zoom level', function(assert) {
        withPlanningViewer(assert, function(image, viewport, clock, configure, startAt) {
            configure(0.3, 6.5);
            // Zoomed out far enough that the 1000 px test image is drawn from a coarse level.
            startAt(0.25, new OpenSeadragon.Point(0.5, 0.5));
            const levelBefore = image._levelForZoom(viewport.getZoom(true), image._scaleSpring.current.value);
            viewport.zoomTo(16);

            const plan = image._planLoad(clock.get());
            const destination = plan.samples[0];
            assert.ok(destination.level > levelBefore, 'The destination asks for a finer level than the current one.');

            image._updateLevelsForViewport();
            assert.ok(image._wishList.some(tile => tile.level === destination.level),
                'Tiles at the destination level are wanted while still zoomed out.');
        });
    });

    // ----------
    QUnit.test('clip-change event', function(assert) {
        const done = assert.async();
        assert.expect(0);
        const clip = new OpenSeadragon.Rect(100, 100, 800, 800);

        viewer.addHandler('open', function() {
            const image = viewer.world.getItemAt(0);
            image.addOnceHandler('clip-change', function() {
                image.addOnceHandler('clip-change', function() {
                    done();
                });
                image.setClip(clip);
            });
            image.setClip(null);
        });

        viewer.open({
            tileSource: '/test/data/testpattern.dzi'
        });
    });

    // ----------
    QUnit.test('getClipBounds', function(assert) {
        const done = assert.async();
        const clip = new OpenSeadragon.Rect(100, 200, 800, 500);

        viewer.addHandler('open', function() {
            let image = viewer.world.getItemAt(0);
            let bounds = image.getClippedBounds();
            let expectedBounds = new OpenSeadragon.Rect(1.2, 1.4, 1.6, 1);
            assert.propEqual(bounds, expectedBounds,
                'getClipBounds should take clipping into account.');

            image = viewer.world.getItemAt(1);
            bounds = image.getClippedBounds();
            expectedBounds = new OpenSeadragon.Rect(1, 2, 2, 2);
            assert.propEqual(bounds, expectedBounds,
                'getClipBounds should work when no clipping set.');

            done();
        });

        viewer.open([{
            tileSource: '/test/data/testpattern.dzi',
            clip: clip,
            x: 1,
            y: 1,
            width: 2
        }, {
            tileSource: '/test/data/testpattern.dzi',
            x: 1,
            y: 2,
            width: 2
        }]);
    });

    // ----------
    QUnit.test('opacity', function(assert) {
        const done = assert.async();
        function testDefaultOpacity() {
            viewer.removeHandler('open', testDefaultOpacity);
            const image = viewer.world.getItemAt(0);
            assert.strictEqual(image.getOpacity(), 0.5, 'image has default opacity');

            image.setOpacity(1);
            assert.strictEqual(image.getOpacity(), 1, 'opacity is set correctly');

            viewer.addHandler('open', testTileSourceOpacity);
            viewer.open({
                tileSource: '/test/data/testpattern.dzi',
                opacity: 0.25
            });
        }

        function testTileSourceOpacity() {
            viewer.removeHandler('open', testTileSourceOpacity);
            const image = viewer.world.getItemAt(0);
            assert.strictEqual(image.getOpacity(), 0.25, 'image has correct opacity');

            image.setOpacity(0);
            assert.strictEqual(image.getOpacity(), 0, 'opacity is set correctly');

            done();
        }

        viewer.addHandler('open', testDefaultOpacity);

        viewer.opacity = 0.5;
        viewer.open({
            tileSource: '/test/data/testpattern.dzi',
        });
    });

    // ----------
    QUnit.test('level opacity ramp', function(assert) {
        // Pure function of minPixelRatio: call it directly rather than driving a viewer to a scale.
        const opacityAt = (minPixelRatio, renderPixelRatio) =>
            OpenSeadragon.TiledImage.prototype._getLevelOpacity.call(
                { minPixelRatio: minPixelRatio }, renderPixelRatio);

        // Default ratio: the ramp spans [minPixelRatio, 2 * minPixelRatio), which is the range level
        // selection actually draws a level at.
        assert.strictEqual(opacityAt(0.5, 0.5), 0, 'default: transparent at minPixelRatio');
        assert.strictEqual(opacityAt(0.5, 0.75), 0.5, 'default: half way up the ramp');
        assert.strictEqual(opacityAt(0.5, 1), 1, 'default: opaque at twice minPixelRatio');
        assert.strictEqual(opacityAt(0.5, 2), 1, 'default: clamped above the ramp');
        assert.strictEqual(opacityAt(0.5, 0.25), 0,
            'default: clamped below the ramp, where the minimum level bypasses the selection gate');

        // A non-default minPixelRatio must move the ramp with it: a hard-coded 0.5 would report 0.41
        // instead of 0 at minRatio here, and reach full opacity before the level is done fading in.
        const minRatio = 1 / Math.SQRT2;
        assert.strictEqual(opacityAt(minRatio, minRatio), 0, 'custom: transparent at minPixelRatio');
        assert.strictEqual(opacityAt(minRatio, 1.5 * minRatio), 0.5, 'custom: half way up the ramp');
        assert.strictEqual(opacityAt(minRatio, 2 * minRatio), 1, 'custom: opaque at twice minPixelRatio');

        // No ramp without a positive ratio - the division would be meaningless.
        assert.strictEqual(opacityAt(0, 0), 1, 'zero minPixelRatio disables the ramp');
        assert.strictEqual(opacityAt(-1, 0.5), 1, 'negative minPixelRatio disables the ramp');
    });

    // ----------
    QUnit.test('rotation', function(assert) {
        const done = assert.async();
        function testDefaultRotation() {
            const image = viewer.world.getItemAt(0);
            assert.strictEqual(image.getRotation(true), 0, 'image has default current rotation');
            assert.strictEqual(image.getRotation(false), 0, 'image has default target rotation');

            image.setRotation(400);
            assert.strictEqual(image.getRotation(true), 0, 'current rotation is not changed');
            assert.strictEqual(image.getRotation(false), 400, 'target rotation is set correctly');

            image.setRotation(200, true);
            assert.strictEqual(image.getRotation(true), 200, 'current rotation is set correctly');
            assert.strictEqual(image.getRotation(false), 200, 'target rotation is set correctly');

            viewer.addOnceHandler('open', testTileSourceRotation);
            viewer.open({
                tileSource: '/test/data/testpattern.dzi',
                degrees: -60
            });
        }

        function testTileSourceRotation() {
            const image = viewer.world.getItemAt(0);
            assert.strictEqual(image.getRotation(true), -60, 'image has correct current rotation');
            assert.strictEqual(image.getRotation(false), -60, 'image has correct target rotation');
            done();
        }

        viewer.addOnceHandler('open', testDefaultRotation);
        viewer.open({
            tileSource: '/test/data/testpattern.dzi',
        });
    });

    QUnit.test('fitBounds', function(assert) {
        const done = assert.async();
        function assertRectEquals(actual, expected, message) {
            assert.ok(actual.equals(expected), message + ' should be ' +
                expected.toString() + ', found ' + actual.toString());
        }

        viewer.addHandler('open', function openHandler() {
            viewer.removeHandler('open', openHandler);

            const squareImage = viewer.world.getItemAt(0);
            squareImage.fitBounds(
                new OpenSeadragon.Rect(0, 0, 1, 2),
                OpenSeadragon.Placement.CENTER,
                true);
            let actualBounds = squareImage.getBounds(true);
            let expectedBounds = new OpenSeadragon.Rect(0, 0.5, 1, 1);
            assertRectEquals(actualBounds, expectedBounds, 'Square image bounds');

            const tallImage = viewer.world.getItemAt(1);
            tallImage.fitBounds(
                new OpenSeadragon.Rect(0, 0, 1, 2),
                OpenSeadragon.Placement.TOP_LEFT,
                true);
            actualBounds = tallImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(0, 0, 0.5, 2);
            assertRectEquals(actualBounds, expectedBounds, 'Tall image bounds');

            const wideImage = viewer.world.getItemAt(2);
            wideImage.fitBounds(
                new OpenSeadragon.Rect(0, 0, 1, 2),
                OpenSeadragon.Placement.BOTTOM_RIGHT,
                true);
            actualBounds = wideImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(0, 1.75, 1, 0.25);
            assertRectEquals(actualBounds, expectedBounds, 'Wide image bounds');
            done();
        });

        viewer.open([
            '/test/data/testpattern.dzi',
            '/test/data/tall.dzi',
            '/test/data/wide.dzi'
        ]);
    });

    // ----------
    QUnit.test('fitBounds in constructor', function(assert) {
        const done = assert.async();
        function assertRectEquals(actual, expected, message) {
            assert.ok(actual.equals(expected), message + ' should be ' +
                expected.toString() + ', found ' + actual.toString());
        }

        viewer.addHandler('open', function openHandler() {
            viewer.removeHandler('open', openHandler);

            const squareImage = viewer.world.getItemAt(0);
            let actualBounds = squareImage.getBounds(true);
            let expectedBounds = new OpenSeadragon.Rect(0, 0.5, 1, 1);
            assertRectEquals(actualBounds, expectedBounds, 'Square image bounds');

            const tallImage = viewer.world.getItemAt(1);
            actualBounds = tallImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(0, 0, 0.5, 2);
            assertRectEquals(actualBounds, expectedBounds, 'Tall image bounds');

            const wideImage = viewer.world.getItemAt(2);
            actualBounds = wideImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(0, 1.75, 1, 0.25);
            assertRectEquals(actualBounds, expectedBounds, 'Wide image bounds');
            done();
        });

        viewer.open([{
                tileSource: '/test/data/testpattern.dzi',
                x: 1, // should be ignored
                y: 1, // should be ignored
                width: 2, // should be ignored
                fitBounds: new OpenSeadragon.Rect(0, 0, 1, 2)
                // No placement specified, should default to CENTER
            }, {
                tileSource: '/test/data/tall.dzi',
                fitBounds: new OpenSeadragon.Rect(0, 0, 1, 2),
                fitBoundsPlacement: OpenSeadragon.Placement.TOP_LEFT
            }, {
                tileSource: '/test/data/wide.dzi',
                fitBounds: new OpenSeadragon.Rect(0, 0, 1, 2),
                fitBoundsPlacement: OpenSeadragon.Placement.BOTTOM_RIGHT
            }]);
    });

    // ----------
    QUnit.test('fitBounds with clipping', function(assert) {
        const done = assert.async();
        function assertRectEquals(actual, expected, message) {
            assert.ok(actual.equals(expected), message + ' should be ' +
                expected.toString() + ', found ' + actual.toString());
        }

        viewer.addHandler('open', function openHandler() {
            viewer.removeHandler('open', openHandler);

            const squareImage = viewer.world.getItemAt(0);
            let actualBounds = squareImage.getBounds(true);
            let expectedBounds = new OpenSeadragon.Rect(-1, -1, 2, 2);
            assertRectEquals(actualBounds, expectedBounds, 'Square image bounds');

            const tallImage = viewer.world.getItemAt(1);
            actualBounds = tallImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(1, 1, 2, 8);
            assertRectEquals(actualBounds, expectedBounds, 'Tall image bounds');

            const wideImage = viewer.world.getItemAt(2);
            actualBounds = wideImage.getBounds(true);
            expectedBounds = new OpenSeadragon.Rect(1, 1, 16, 4);
            assertRectEquals(actualBounds, expectedBounds, 'Wide image bounds');
            done();
        });

        viewer.open([{
                tileSource: '/test/data/testpattern.dzi',
                clip: new OpenSeadragon.Rect(500, 500, 500, 500),
                fitBounds: new OpenSeadragon.Rect(0, 0, 1, 1)
            }, {
                tileSource: '/test/data/tall.dzi',
                clip: new OpenSeadragon.Rect(0, 0, 250, 100),
                fitBounds: new OpenSeadragon.Rect(1, 1, 1, 2),
                fitBoundsPlacement: OpenSeadragon.Placement.TOP
            }, {
                tileSource: '/test/data/wide.dzi',
                clip: new OpenSeadragon.Rect(0, 0, 100, 250),
                fitBounds: new OpenSeadragon.Rect(1, 1, 1, 2),
                fitBoundsPlacement: OpenSeadragon.Placement.TOP_LEFT
            }]);
    });

    // ----------
    QUnit.test('fullyLoaded', function(assert) {
        const done = assert.async();
        viewer.addHandler('open', function openHandler() {
            viewer.removeHandler('open', openHandler);

            const image = viewer.world.getItemAt(0);
            assert.equal(image.getFullyLoaded(), false, 'not fully loaded at first');

            // Zoom out enough that we don't start out with all the tiles loaded.
            viewer.viewport.zoomBy(0.5, null, true);

            let count = 0;

            const fullyLoadedChangeHandler = function(event) {
                if (count === 0) {
                    assert.equal(event.fullyLoaded, true, 'event includes true fullyLoaded property');
                    assert.equal(image.getFullyLoaded(), true, 'image is fully loaded after event');

                    // Zoom in enough that it needs to load some new tiles.
                    viewer.viewport.zoomBy(5, null, true);
                } else if (count === 1) {
                    assert.equal(event.fullyLoaded, false, 'event includes false fullyLoaded property');
                    assert.equal(image.getFullyLoaded(), false, 'image is not fully loaded after zoom');
                } else {
                    image.removeHandler('fully-loaded-change', fullyLoadedChangeHandler);
                    assert.equal(image.getFullyLoaded(), true, 'image is once again fully loaded');
                    done();
                }

                count++;
            };

            image.addHandler('fully-loaded-change', fullyLoadedChangeHandler);
        });

        viewer.open([{
            tileSource: '/test/data/tall.dzi',
        }]);
    });

    QUnit.test('an image that leaves the view while loading becomes fully loaded', function(assert) {
        const done = assert.async();
        viewer.addHandler('open', function openHandler() {
            viewer.removeHandler('open', openHandler);
            const image = viewer.world.getItemAt(0);
            // Tiles were missing when the image left the view: nothing on screen needs them any more.
            image._setFullyLoaded(false);
            image.addHandler('fully-loaded-change', function handler(event) {
                image.removeHandler('fully-loaded-change', handler);
                assert.equal(event.fullyLoaded, true, 'An image with nothing to draw is fully loaded.');
                done();
            });
            viewer.viewport.panTo(new OpenSeadragon.Point(100, 100), true);
        });
        viewer.open('/test/data/tall.dzi');
    });

    QUnit.test('_visitTiles matches Rect.intersection for every candidate tile', function(assert) {
        const done = assert.async();

        viewer.addHandler('open', function() {
            const image = viewer.world.getItemAt(0);
            const level = image.source.maxLevel;
            const tile = image.getTileBounds(level, 1, 1);
            const left = tile.x / 2;
            const top = tile.y / 2;

            const areas = {
                interior: new OpenSeadragon.Rect(0.3, 0.3, 0.2, 0.2),
                'ending on a tile edge': new OpenSeadragon.Rect(left, tile.y + 0.01, left, 0.1),
                'ending on a tile corner': new OpenSeadragon.Rect(left, top, left, top),
                'zero width': new OpenSeadragon.Rect(tile.x, 0.1, 0, 0.5),
                'zero size': new OpenSeadragon.Rect(tile.x, tile.y, 0, 0),
                rotated: new OpenSeadragon.Rect(0.3, 0.3, 0.2, 0.2, 30),
                'past the right of the image': new OpenSeadragon.Rect(0.8, 0.2, 0.5, 0.3),
            };

            function check(label) {
                Object.keys(areas).forEach(function(name) {
                    const area = areas[name];
                    const candidates = [];
                    const getTileBounds = image.getTileBounds;
                    image.getTileBounds = function(l, x, y) {
                        const bounds = getTileBounds.apply(this, arguments);
                        candidates.push({ key: x + ',' + y, bounds: bounds });
                        return bounds;
                    };
                    const visited = new Set();
                    image._visitTiles(level, area, function(x, y) {
                        visited.add(x + ',' + y);
                    });
                    image.getTileBounds = getTileBounds;

                    const mismatches = candidates.filter(function(candidate) {
                        return visited.has(candidate.key) !== (area.intersection(candidate.bounds) !== null);
                    }).map(function(candidate) {
                        return candidate.key;
                    });
                    assert.deepEqual(mismatches, [], label + ', ' + name + ': visits the tiles Rect.intersection reports');
                });
            }

            check('plain');
            image.wrapHorizontal = true;
            check('wrapped');
            image.wrapHorizontal = false;
            image.setFlip(true);
            check('flipped');
            done();
        });

        // Power-of-two sizes put tile edges on exact binary fractions, so an area can end exactly on one
        viewer.open({
            width: 1024,
            height: 1024,
            tileSize: 256,
            getTileUrl: function() {
                return '/test/data/testpattern_files/0/0_0.jpg';
            }
        });
    });

    QUnit.test('_getCornerTiles without wrapping', function(assert) {
        const tiledImageMock = MockSeadragon.getTiledImage(null, {
            wrapHorizontal: false,
            wrapVertical: false,
            source: MockSeadragon.getTileSource({
                width: 1500,
                height: 1000,
                tileWidth: 200,
                tileHeight: 150,
                tileOverlap: 1,
            })
        });
        const _getCornerTiles = OpenSeadragon.TiledImage.prototype._getCornerTiles.bind(tiledImageMock);

        function assertCornerTiles(topLeftBound, bottomRightBound,
            expectedTopLeft, expectedBottomRight) {
            const cornerTiles = _getCornerTiles(11, topLeftBound, bottomRightBound);
            assert.ok(cornerTiles.topLeft.equals(expectedTopLeft),
                'Top left tile should be ' + expectedTopLeft.toString() +
                ' found ' + cornerTiles.topLeft.toString());
            assert.ok(cornerTiles.bottomRight.equals(expectedBottomRight),
                'Bottom right tile should be ' + expectedBottomRight.toString() +
                ' found ' + cornerTiles.bottomRight.toString());
        }

        assertCornerTiles(
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(1, 10 / 15),
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(7, 6)
        );

        // Floating point errors should be handled
        assertCornerTiles(
            new OpenSeadragon.Point(-1e-14, -1e-14),
            new OpenSeadragon.Point(1 + 1e-14, 10 / 15 + 1e-14),
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(7, 6)
        );

        assertCornerTiles(
            new OpenSeadragon.Point(0.3, 0.5),
            new OpenSeadragon.Point(0.5, 0.6),
            new OpenSeadragon.Point(2, 5),
            new OpenSeadragon.Point(3, 6)
        );
    });

    QUnit.test('_getCornerTiles with horizontal wrapping', function(assert) {
        const tiledImageMock = MockSeadragon.getTiledImage(null, {
            wrapHorizontal: true,
            wrapVertical: false,
            source: MockSeadragon.getTileSource({
                tileOverlap: 1
            })
        });
        const _getCornerTiles = OpenSeadragon.TiledImage.prototype._getCornerTiles.bind(tiledImageMock);

        function assertCornerTiles(topLeftBound, bottomRightBound,
            expectedTopLeft, expectedBottomRight) {
            const cornerTiles = _getCornerTiles(11, topLeftBound, bottomRightBound);
            assert.ok(cornerTiles.topLeft.equals(expectedTopLeft),
                'Top left tile should be ' + expectedTopLeft.toString() +
                ' found ' + cornerTiles.topLeft.toString());
            assert.ok(cornerTiles.bottomRight.equals(expectedBottomRight),
                'Bottom right tile should be ' + expectedBottomRight.toString() +
                ' found ' + cornerTiles.bottomRight.toString());
        }

        assertCornerTiles(
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(1, 10 / 15),
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(8, 6)
        );

        assertCornerTiles(
            new OpenSeadragon.Point(-1, 0),
            new OpenSeadragon.Point(0.5, 10 / 15 + 1e-14),
            new OpenSeadragon.Point(-8, 0),
            new OpenSeadragon.Point(3, 6)
        );

        assertCornerTiles(
            new OpenSeadragon.Point(1.3, 0.5),
            new OpenSeadragon.Point(1.5, 0.6),
            new OpenSeadragon.Point(10, 5),
            new OpenSeadragon.Point(11, 6)
        );
    });

    QUnit.test('_getCornerTiles with vertical wrapping', function(assert) {
        const tiledImageMock = MockSeadragon.getTiledImage(null, {
            wrapHorizontal: false,
            wrapVertical: true,
            source: MockSeadragon.getTileSource({
                tileOverlap: 1
            })
        });
        const _getCornerTiles = OpenSeadragon.TiledImage.prototype._getCornerTiles.bind(tiledImageMock);

        function assertCornerTiles(topLeftBound, bottomRightBound,
            expectedTopLeft, expectedBottomRight) {
            const cornerTiles = _getCornerTiles(11, topLeftBound, bottomRightBound);
            assert.ok(cornerTiles.topLeft.equals(expectedTopLeft),
                'Top left tile should be ' + expectedTopLeft.toString() +
                ' found ' + cornerTiles.topLeft.toString());
            assert.ok(cornerTiles.bottomRight.equals(expectedBottomRight),
                'Bottom right tile should be ' + expectedBottomRight.toString() +
                ' found ' + cornerTiles.bottomRight.toString());
        }

        assertCornerTiles(
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(1, 10 / 15),
            new OpenSeadragon.Point(0, 0),
            new OpenSeadragon.Point(7, 7)
        );

        assertCornerTiles(
            new OpenSeadragon.Point(0, -10 / 15 / 2),
            new OpenSeadragon.Point(0.5, 0.5),
            new OpenSeadragon.Point(0, -4),
            new OpenSeadragon.Point(3, 5)
        );

        assertCornerTiles(
            new OpenSeadragon.Point(0, 10 / 15 + 0.1),
            new OpenSeadragon.Point(0.3, 10 / 15 + 0.3),
            new OpenSeadragon.Point(0, 7),
            new OpenSeadragon.Point(2, 9)
        );
    });

})();
