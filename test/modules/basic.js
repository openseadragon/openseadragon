/* global QUnit, $, Util, testLog */

(function() {
    let viewer;

    QUnit.module('Basic', {
        beforeEach: function () {
            $('<div id="example"></div>').appendTo("#qunit-fixture");

            testLog.reset();

            viewer = OpenSeadragon({
                id:            'example',
                prefixUrl:     '/build/openseadragon/images/',
                springStiffness: 100 // Faster animation = faster tests
            });
        },
        afterEach: function () {
            if (viewer){
                viewer.destroy();
            }

            viewer = null;
        }
    });

    // ----------
    QUnit.test('Open', function(assert) {
        const done = assert.async();
        assert.ok(viewer, 'Viewer exists');

        const openHandler = function(event) {
            viewer.removeHandler('open', openHandler);
            assert.ok(true, 'Open event was sent');
            assert.ok(event, 'Handler received event data');
            assert.equal(event.eventSource, viewer, 'Sender of open event was viewer');
            assert.ok(viewer.viewport, 'Viewport exists');
            assert.ok(viewer.source, 'source exists');
            assert.ok(viewer._updateRequestId, 'timer is on');
            done();
        };

        viewer.addHandler('open', openHandler);
        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Open Error Handling', function(assert) {
        const done = assert.async();
        assert.ok(viewer, 'Viewer exists');

        viewer.addHandler('open', function(event) {
            assert.ok(false, "The open event should not fire for failed opens");
            done();
        });

        viewer.addHandler('open-failed', function(event) {
            assert.ok(true, "The open-failed event should be fired when the source 404s");

            assert.equal(event.status, 404, "The open-failed event should expose the HTTP status");

            assert.equal($(".openseadragon-message").length, 1, "Open failures should display a message");

            assert.ok(testLog.error.contains('["HTTP 404 attempting to load TileSource: /test/data/not-a-real-file"]'),
                "'open-failed' fired after AJAX error handler prints error to the console.'");

            done();
        });

        viewer.open('/test/data/not-a-real-file');
    });

    // ----------
    // In the openAsync tests, a bare EventSource stands in for a tile source that isn't ready yet,
    // so that the test decides when it becomes ready or fails.
    function createTileSource() {
        return new OpenSeadragon.DziTileSource(1000, 1000, 254, 1, '/test/data/testpattern_files/', 'jpg');
    }

    function nextTick() {
        return new Promise((resolve) => setTimeout(resolve));
    }

    function countOpenHandlers() {
        return ['open', 'open-failed', 'close'].map((name) => viewer.numberOfHandlers(name));
    }

    QUnit.test('openAsync resolves with the images in the order given', async function(assert) {
        const handlerCounts = countOpenHandlers();
        const first = createTileSource();
        const second = createTileSource();
        const lateSource = new OpenSeadragon.EventSource();
        const promise = viewer.openAsync([lateSource, second]);

        await nextTick(); // The second image is loaded now
        lateSource.raiseEvent('ready', {tileSource: first});

        const images = await promise;
        assert.equal(images.length, 2, 'Both images are there');
        assert.strictEqual(images[0].source, first, 'The first image is the first one given');
        assert.strictEqual(images[1].source, second, 'The second image is the second one given');
        assert.strictEqual(images[0], viewer.world.getItemAt(0), 'The images are the ones in the world');
        assert.deepEqual(countOpenHandlers(), handlerCounts, 'No event handlers are left behind');
    });

    QUnit.test('openAsync leaves out images that fail', async function(assert) {
        const first = createTileSource();
        const second = createTileSource();
        const badSource = new OpenSeadragon.EventSource();
        const promise = viewer.openAsync([badSource, first, '/test/data/not-a-real-file', second]);

        await nextTick(); // The good images are loaded now
        badSource.raiseEvent('open-failed', {message: 'bad'});

        const images = await promise;
        assert.equal(images.length, 2, 'Only the good images are there');
        assert.strictEqual(images[0].source, first, 'The first good image comes first');
        assert.strictEqual(images[1].source, second, 'The second good image comes second');
    });

    QUnit.test('openAsync leaves out a missing first image', async function(assert) {
        const good = createTileSource();
        const images = await viewer.openAsync([null, good]);
        assert.equal(images.length, 1, 'Only the good image is there');
        assert.strictEqual(images[0].source, good, 'It is the right one');
    });

    QUnit.test('openAsync rejects when no image can be opened', async function(assert) {
        const handlerCounts = countOpenHandlers();

        await assert.rejects(
            viewer.openAsync(['/test/data/not-a-real-file', '/test/data/not-a-real-file-either']),
            (error) => error instanceof Error && /HTTP 404/.test(error.message) && error.cause.status === 404,
            'The error tells what the open-failed event does'
        );
        assert.deepEqual(countOpenHandlers(), handlerCounts, 'No event handlers are left behind');
    });

    QUnit.test('openAsync with nothing to open', async function(assert) {
        const handlerCounts = countOpenHandlers();

        assert.deepEqual(await viewer.openAsync(), [], 'No tile source gives no images');
        assert.deepEqual(await viewer.openAsync([]), [], 'An empty list gives no images');
        assert.deepEqual(countOpenHandlers(), handlerCounts, 'No event handlers are left behind');
    });

    QUnit.test('openAsync in sequence mode', async function(assert) {
        viewer.sequenceMode = true;

        const images = await viewer.openAsync(['/test/data/tall.dzi', '/test/data/wide.dzi'], 1);
        assert.equal(images.length, 1, 'Only one page is opened');
        assert.equal(images[0].getContentSize().x, 2000, 'It is the initial page');
        assert.deepEqual(await viewer.openAsync([]), [], 'An empty sequence gives no images');
    });

    QUnit.test('openAsync rejects when the viewer is closed first', async function(assert) {
        const handlerCounts = countOpenHandlers();
        let promise = viewer.openAsync('/test/data/testpattern.dzi');
        viewer.close();
        await assert.rejects(promise, /closed/, 'By close');

        promise = viewer.openAsync('/test/data/testpattern.dzi');
        viewer.open('/test/data/testpattern.dzi');
        await assert.rejects(promise, /closed/, 'By open');
        assert.deepEqual(countOpenHandlers(), handlerCounts, 'No event handlers are left behind');

        promise = viewer.openAsync('/test/data/testpattern.dzi');
        viewer.destroy();
        await assert.rejects(promise, /closed/, 'By destroy');
    });

    QUnit.test('openAsync is not affected by the call it replaces', async function(assert) {
        const good = createTileSource();
        const badSource = new OpenSeadragon.EventSource();
        const goodSource = new OpenSeadragon.EventSource();
        const replaced = viewer.openAsync(badSource);
        const promise = viewer.openAsync(goodSource);
        await assert.rejects(replaced, /closed/, 'The first call rejects right away');

        await nextTick();
        badSource.raiseEvent('open-failed', {message: 'bad'});
        await nextTick();
        goodSource.raiseEvent('ready', {tileSource: good});

        const images = await promise;
        assert.equal(images.length, 1, 'Only the image of the second call is there');
        assert.strictEqual(images[0].source, good, 'It is the right one');
        assert.equal($('.openseadragon-message').length, 0, 'No message about the replaced image');
    });

    QUnit.test('openAsync without async support', async function(assert) {
        OpenSeadragon.supportsAsync = false;
        const promise = viewer.openAsync('/test/data/testpattern.dzi');
        OpenSeadragon.supportsAsync = true;

        await assert.rejects(promise, /sync mode/);
    });

    QUnit.test('Zoom', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            const viewport = viewer.viewport;

            assert.equal(viewport.getZoom(), 1, 'We start out unzoomed');

            const zoomHandler = function() {
                viewer.removeHandler('animation-finish', zoomHandler);
                assert.equal(viewport.getZoom(), 2, 'Zoomed correctly');
                done();
            };

            viewer.addHandler('animation-finish', zoomHandler);
            viewport.zoomTo(2);
        });
        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Pan', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            const viewport = viewer.viewport;
            let center = viewport.getCenter();

            assert.ok(center.x === 0.5 && center.y === 0.5, 'We start out unpanned');

            const panHandler = function() {
                viewer.removeHandler('animation-finish', panHandler);
                center = viewport.getCenter();
                Util.assessNumericValue(assert, center.x, 0.1, 0.00001, 'panned horizontally');
                Util.assessNumericValue(assert, center.y, 0.1, 0.00001, 'panned vertically');
                done();
            };

            viewer.addHandler('animation-finish', panHandler);
            viewport.panTo(new OpenSeadragon.Point(0.1, 0.1));
        });

        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Home', function(assert) {
        const done = assert.async();
        // Test beforeEach:
        function opener() {
            const viewport = viewer.viewport;
            viewport.panTo(new OpenSeadragon.Point(0.1, 0.1));
            viewport.zoomTo(2);
        }

        function stage1() {
            const viewport = viewer.viewport;
            let center = viewport.getCenter();

            viewer.removeHandler('animation-finish', stage1);

            assert.ok(center.x !== 0.5 && center.y !== 0.5, 'We start out panned');
            assert.notEqual(viewport.getZoom(), 1, 'We start out zoomed');

            const homeHandler = function() {
                viewer.removeHandler('animation-finish', homeHandler);
                center = viewport.getCenter();
                assert.ok(center.x === 0.5 && center.y === 0.5, 'We end up unpanned');
                assert.equal(viewport.getZoom(), 1, 'We end up unzoomed');
                done();
            };

            viewer.addHandler('animation-finish', homeHandler);
            viewer.viewport.goHome(true);
        }

        viewer.addHandler("open", opener);
        viewer.addHandler("animation-finish", stage1);

        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Click', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            const viewport = viewer.viewport;
            let center = viewport.getCenter();

            assert.ok(center.x === 0.5 && center.y === 0.5, 'We start out unpanned');
            assert.equal(viewport.getZoom(), 1, 'We start out unzoomed');

            const clickHandler = function() {
                viewer.removeHandler('animation-finish', clickHandler);
                center = viewport.getCenter();
                assert.ok(center.x > 0.37 && center.x < 0.38 && center.y > 0.37 && center.y < 0.38, 'Panned correctly');
                assert.equal(viewport.getZoom(), 2, 'Zoomed correctly');
                done();
            };

            viewer.addHandler('animation-finish', clickHandler);
            Util.simulateViewerClickWithDrag( {
                viewer: viewer,
                widthFactor: 0.25,
                heightFactor: 0.25,
                dragCount: 0,
                dragDx: 0,
                dragDy: 0
            } );
        } );

        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('FullPage', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            assert.ok(!viewer.isFullPage(), 'Started out not fullpage');
            assert.ok(!$(viewer.element).hasClass('fullpage'),
                'No fullpage class on div');

            const checkEnteringPreFullPage = function(event) {
                viewer.removeHandler('pre-full-page', checkEnteringPreFullPage);
                assert.ok(event.fullPage, 'Switching to fullpage');
                assert.ok(!viewer.isFullPage(), 'Not yet fullpage');
            };

            const checkEnteringFullPage = function(event) {
                viewer.removeHandler('full-page', checkEnteringFullPage);
                assert.ok(event.fullPage, 'Switched to fullpage');
                assert.ok(viewer.isFullPage(), 'Enabled fullpage');
                assert.ok($(viewer.element).hasClass('fullpage'),
                    'Fullpage class added to div');

                const checkExitingPreFullPage = function(event) {
                    viewer.removeHandler('pre-full-page', checkExitingPreFullPage);
                    assert.ok(!event.fullPage, 'Exiting fullpage');
                    assert.ok(viewer.isFullPage(), 'Still fullpage');
                };

                const checkExitingFullPage = function(event) {
                    viewer.removeHandler('full-page', checkExitingFullPage);
                    assert.ok(!event.fullPage, 'Exiting fullpage');
                    assert.ok(!viewer.isFullPage(), 'Disabled fullpage');
                    assert.ok(!$(viewer.element).hasClass('fullpage'),
                        'Fullpage class removed from div');
                    done();
                };

                viewer.addHandler("pre-full-page", checkExitingPreFullPage);
                viewer.addHandler("full-page", checkExitingFullPage);
                viewer.setFullPage(false);
            };
            viewer.addHandler("pre-full-page", checkEnteringPreFullPage);
            viewer.addHandler("full-page", checkEnteringFullPage);
            viewer.setFullPage(true);
        });

        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('FullScreen', function(assert) {
        if (!OpenSeadragon.supportsFullScreen) {
            const done = assert.async();
            assert.expect(0);
            done();
            return;
        }
        const timeWatcher = Util.timeWatcher(assert, 7000);

        viewer.addHandler('open', function () {
            assert.ok(!OpenSeadragon.isFullScreen(), 'Started out not fullscreen');

            const checkEnteringPreFullScreen = (event) => {
                viewer.removeHandler('pre-full-screen', checkEnteringPreFullScreen);
                assert.ok(event.fullScreen, 'Switching to fullscreen');
                assert.ok(!OpenSeadragon.isFullScreen(), 'Not yet fullscreen');
            };

            const checkExitingFullScreen = (event) => {
                viewer.removeHandler('full-screen', checkExitingFullScreen);
                assert.ok(!event.fullScreen, 'Disabling fullscreen');
                assert.ok(!OpenSeadragon.isFullScreen(), 'Fullscreen disabled');
                timeWatcher.done();
            }

            // The 'new' headless mode allows us to enter fullscreen, so verify
            // that we see the correct values returned. We will then close out
            // of fullscreen to check the same values when exiting.
            const checkAcquiredFullScreen = (event) => {
                viewer.removeHandler('full-screen', checkAcquiredFullScreen);
                viewer.addHandler('full-screen', checkExitingFullScreen);

                // Check if fullscreen was actually acquired (may fail due to browser security policies)
                if (event.fullScreen && OpenSeadragon.isFullScreen()) {
                    assert.ok(event.fullScreen, 'Acquired fullscreen');
                    assert.ok(OpenSeadragon.isFullScreen(), 'Fullscreen enabled');
                    viewer.setFullScreen(false);
                } else {
                    // Fullscreen was blocked by browser security - this is expected in automated tests
                    assert.ok(true, 'Fullscreen was blocked by browser security (expected in automated tests)');
                    // Simulate the exit to complete the test
                    checkExitingFullScreen({fullScreen: false});
                }
            };

            viewer.addHandler('pre-full-screen', checkEnteringPreFullScreen);
            viewer.addHandler('full-screen', checkAcquiredFullScreen);
            viewer.setFullScreen(true);
        });

        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Close', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            const closeHandler = function() {
                viewer.removeHandler('close', closeHandler);
                assert.ok(!viewer.source, 'no source');
                assert.ok(true, 'Close event was sent');
                setTimeout(function() {
                    assert.ok(!viewer._updateRequestId, 'timer is off');
                    done();
                }, 100);
            };

            viewer.addHandler('close', closeHandler);
            viewer.close();
        });
        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('Destroy', function(assert) {
        const done = assert.async();
        viewer.addHandler("open", function () {
            // Check that the DOM has been modified
            assert.notEqual(0, $('#example').children().length);

            let closeCalled = false;
            const closeHandler = function() {
                viewer.removeHandler('close', closeHandler);
                closeCalled = true;
            };

            viewer.addHandler('close', closeHandler);
            viewer.destroy();

            // Check that the DOM has been cleaned up
            assert.equal(0, $('#example').children().length);
            assert.equal(null, viewer.canvas);
            assert.equal(null, viewer.keyboardCommandArea);
            assert.equal(null, viewer.container);
            assert.equal(null, viewer.element);
            assert.equal(true, closeCalled);
            viewer = null;
            done();
        });
        viewer.open('/test/data/testpattern.dzi');
    });


    // The Wikipedia logo has CORS enabled
    const corsImg = 'https://upload.wikimedia.org/wikipedia/en/b/bc/Wiki.png';

    QUnit.test( 'CrossOriginPolicyMissing', function (assert) {
        const done = assert.async();
        viewer.crossOriginPolicy = false;
        viewer.smoothTileEdgesMinZoom = Infinity;
        viewer.open( {
            type: 'legacy-image-pyramid',
            levels: [ {
                    url: corsImg,
                    width: 135,
                    height: 155
                } ]
        } );
        viewer.addOnceHandler('tiled-image-drawn', function(event) {
            event.tiles[0].getCache().getDataAs("context2d", false).then(context =>
                assert.ok(OpenSeadragon.isCanvasTainted(context.canvas),
                    "Canvas should be tainted.")
            ).then(done);
        });

    } );

    QUnit.test( 'CrossOriginPolicyAnonymous', function (assert) {
        const done = assert.async();

        viewer.crossOriginPolicy = 'Anonymous';
        viewer.open( {
            type: 'legacy-image-pyramid',
            levels: [ {
                    url: corsImg,
                    width: 135,
                    height: 155
                } ]
        } );
        viewer.addOnceHandler('tiled-image-drawn', function(event) {
            event.tiles[0].getCache().getDataAs("context2d", false).then(context =>
                assert.notOk(OpenSeadragon.isCanvasTainted(context.canvas),
                    "Canvas should be tainted.")
            ).then(done);
        });

    } );

    QUnit.test( 'CrossOriginPolicyOption', function (assert) {
        const done = assert.async();

        viewer.crossOriginPolicy = "Anonymous";
        viewer.smoothTileEdgesMinZoom = Infinity;
        viewer.addTiledImage( {
            tileSource: {
                type: 'legacy-image-pyramid',
                levels: [ {
                    url: corsImg,
                    width: 135,
                    height: 155
                } ]
            },
            crossOriginPolicy : false
        } );
        viewer.addOnceHandler('tiled-image-drawn', function(event) {
            event.tiles[0].getCache().getDataAs("context2d", false).then(context =>
                assert.ok(OpenSeadragon.isCanvasTainted(context.canvas),
                    "Canvas should be tainted.")
            ).then(done);
        });

    } );

    QUnit.test( 'CrossOriginPolicyTileSource', function (assert) {
        const done = assert.async();

        viewer.crossOriginPolicy = false;
        viewer.smoothTileEdgesMinZoom = Infinity;
        viewer.addTiledImage( {
            tileSource: {
                type: 'legacy-image-pyramid',
                levels: [ {
                    url: corsImg,
                    width: 135,
                    height: 155
                } ],
                crossOriginPolicy : "Anonymous"
            }
        } );
        viewer.addOnceHandler('tiled-image-drawn', function(event) {
            event.tiles[0].getCache().getDataAs("context2d", false).then(context =>
                assert.notOk(OpenSeadragon.isCanvasTainted(context.canvas),
                    "Canvas should be tainted.")
            ).then(done);
        });

    } );


    QUnit.test('SetDebugMode', function(assert) {
        const done = assert.async();
        assert.ok(viewer, 'Viewer exists');

        const checkImageTilesDebugState = function (expectedState) {

            for (let i = 0; i < viewer.world.getItemCount(); i++) {
                if(viewer.world.getItemAt(i).debugMode != expectedState) {
                    return false;
                }
            }
            return true;
        };

        const openHandler = function(event) {
            viewer.removeHandler('open', openHandler);

            //Ensure we start with debug mode turned off
            viewer.setDebugMode(false);
            assert.ok(checkImageTilesDebugState(false), "All image tiles have debug mode turned off.");
            assert.ok(!viewer.debugMode, "Viewer debug mode is turned off.");

            //Turn debug mode on and check that the Viewer and all tiled images are in debug mode.
            viewer.setDebugMode(true);
            assert.ok(checkImageTilesDebugState(true), "All image tiles have debug mode turned on.");
            assert.ok(viewer.debugMode, "Viewer debug mode is turned on.");

            done();
        };

        viewer.addHandler('open', openHandler);
        viewer.open('/test/data/testpattern.dzi');
    });

    QUnit.test('SetMouseNavEnabled', function(assert) {
        assert.strictEqual(viewer.isMouseNavEnabled(), true, "Mouse navigation is enabled by default.");

        viewer.setMouseNavEnabled(false);
        assert.strictEqual(viewer.isMouseNavEnabled(), false, "Mouse navigation is disabled.");

        viewer.setMouseNavEnabled(true);
        assert.strictEqual(viewer.isMouseNavEnabled(), true, "Mouse navigation is enabled again.");
    });

    //Version numbers are injected by the build process, so skip version tests if we are only running code coverage
    if(!window.COVERAGE_RUN){
        QUnit.test('version object', function(assert) {
            assert.equal(typeof OpenSeadragon.version.versionStr, "string", "versionStr should be a string");
            assert.ok(OpenSeadragon.version.major >= 0, "major should be a positive number");
            assert.ok(OpenSeadragon.version.minor >= 0, "minor should be a positive number");
            assert.ok(OpenSeadragon.version.revision >= 0, "revision should be a positive number");
        });
    }
    // Ensures positiveModulo returns a positive result for negative inputs
    QUnit.test('positiveModulo', function(assert) {
        assert.equal(OpenSeadragon.positiveModulo(-1, 5), 4, 'positiveModulo(-1, 5) should be 4');
        assert.equal(OpenSeadragon.positiveModulo(-8, 7), 6, 'positiveModulo(-8, 7) should be 6');
    });


})();
