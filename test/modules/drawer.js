/* global QUnit, $, Util, testLog */

(function() {
    let viewer;
    OpenSeadragon.getBuiltInDrawersForTest().forEach(runDrawerTests);

    function runDrawerTests(drawerType){
        let getContextPrototypeRestore = null;
        let initShaderProgramRestore = null;

        QUnit.module('Drawer-'+drawerType, {
            beforeEach: function () {
                $('<div id="example"></div>').appendTo("#qunit-fixture");

                testLog.reset();
            },
            afterEach: function () {
                if (initShaderProgramRestore) {
                    initShaderProgramRestore();
                    initShaderProgramRestore = null;
                }
                if (getContextPrototypeRestore) {
                    getContextPrototypeRestore();
                    getContextPrototypeRestore = null;
                }
                if (viewer){
                    viewer.destroy();
                }
                viewer = null;
            }
        });

        // ----------
        const createViewer = function(options) {
            options = options || {};
            // eslint-disable-next-line new-cap
            viewer = OpenSeadragon(OpenSeadragon.extend({
                id:            'example',
                prefixUrl:     '/build/openseadragon/images/',
                springStiffness: 100, // Faster animation = faster tests
                drawer: drawerType,
            }, options));
        };

        // ----------
        QUnit.test('basics', function(assert) {
            const done = assert.async();
            createViewer();
            assert.ok(viewer.drawer, 'Drawer exists');
            assert.equal(viewer.drawer.canRotate(), ['webgl','canvas'].includes(drawerType), 'we can rotate if we have canvas or webgl');
            done();
        });

        // ----------
        QUnit.test('isWebGL2', function(assert) {
            const done = assert.async();
            createViewer();

            if (viewer.drawer.getType() !== 'webgl') {
                assert.expect(0);
                done();
                return;
            }

            const probeCanvas = document.createElement('canvas');
            const webgl2Context = probeCanvas.getContext('webgl2');
            const webgl2Supported = !!webgl2Context;
            if (webgl2Context && webgl2Context.getExtension) {
                const ext = webgl2Context.getExtension('WEBGL_lose_context');
                if (ext) {
                    ext.loseContext();
                }
            }

            assert.equal(
                viewer.drawer.isWebGL2(),
                webgl2Supported,
                'isWebGL2 matches WebGL2 context availability'
            );
            done();
        });

        // ----------
        // The WebGL drawer preloads its internal cache, so gl.texImage2D happens in the tile
        // invalidation routine. Uploading from the drawing loop stalls exactly the frames on which
        // new tiles arrive, which throttles tile downloads to maxTilesPerFrame * fps.
        QUnit.test('webgl: textures are created outside of the drawing loop', function(assert) {
            const done = assert.async();

            createViewer();

            if (viewer.drawer.getType() !== 'webgl') {
                assert.expect(0);
                done();
                return;
            }

            const drawer = viewer.drawer;
            assert.ok(drawer.options.preloadCache, 'webgl drawer preloads its internal cache');

            const originalDraw = drawer._draw;
            const originalCreate = drawer.internalCacheCreate;
            let drawing = false, created = 0, createdWhileDrawing = 0;

            drawer._draw = function() {
                drawing = true;
                try {
                    return originalDraw.apply(this, arguments);
                } finally {
                    drawing = false;
                }
            };
            drawer.internalCacheCreate = function() {
                created++;
                if (drawing) {
                    createdWhileDrawing++;
                }
                return originalCreate.apply(this, arguments);
            };

            viewer.addHandler('open', function() {
                viewer.world.getItemAt(0).whenFullyLoaded(function() {
                    drawer._draw = originalDraw;
                    drawer.internalCacheCreate = originalCreate;

                    assert.ok(created > 0, 'textures were created for the loaded tiles');
                    assert.equal(createdWhileDrawing, 0, 'no texture was created from inside the drawing loop');
                    done();
                });
            });

            viewer.open('/test/data/testpattern.dzi');
        });

        // ----------
        QUnit.test('rotation', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: '/test/data/testpattern.dzi'
            });

            // this test only makes sense for canvas drawer because of how it is
            // detected by watching for the canvas context rotate function
            // TODO: add test for actual rotation of the drawn image in a way that
            // applies to the webgl drawer as well as the canvas drawer.
            if(viewer.drawer.getType() !== 'canvas'){
                assert.expect(0);
                done();
            };


            viewer.addHandler('open', function handler(event) {
                viewer.viewport.setRotation(30, true);
                Util.spyOnce(viewer.drawer.context, 'rotate', function() {
                    assert.ok(true, 'drawing with new rotation');
                    done();
                });
            });
        });

        // ----------
        QUnit.test('debug', function(assert) {
            const done = assert.async();
            createViewer({
                tileSources: '/test/data/testpattern.dzi',
                debugMode: true
            });

            // only test this for canvas and webgl drawers
            if( !['canvas','webgl'].includes(viewer.drawer.getType() )){
                assert.expect(0);
                done()
            }
            Util.spyOnce(viewer.drawer, '_drawDebugInfo', function() {
                assert.ok(true, '_drawDebugInfo is called');
                done();
            });
        });

        // ----------
        QUnit.test('sketchCanvas', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: '/test/data/testpattern.dzi',
            });
            const drawer = viewer.drawer;

            // this test only makes sense for canvas drawer
            if(viewer.drawer.getType() !== 'canvas'){
                assert.expect(0);
                done();
            };

            viewer.addHandler('tile-drawn', function noOpacityHandler() {
                viewer.removeHandler('tile-drawn', noOpacityHandler);
                assert.equal(drawer.sketchCanvas, null,
                    'The sketch canvas should be null if no decimal opacity is used.');
                assert.equal(drawer.sketchContext, null,
                    'The sketch context should be null if no decimal opacity is used.');
                testOpacityDecimal();
            });

            function testOpacityDecimal() {
                let tiledImage;
                viewer.addTiledImage({
                    tileSource: '/test/data/testpattern.dzi',
                    opacity: 0.5,
                    success: function(event) {
                        tiledImage = event.item;
                    }
                });

                viewer.addHandler('tile-drawn', function opacityDecimalHandler(event) {
                    if (tiledImage !== event.tiledImage) {
                        return;
                    }
                    viewer.removeHandler('tile-drawn', opacityDecimalHandler);
                    assert.notEqual(drawer.sketchCanvas, null,
                        'The sketch canvas should not be null once a decimal opacity has been used.');
                    assert.notEqual(drawer.sketchContext, null,
                        'The sketch context should not be null once a decimal opacity has been used.');
                    done();
                });
            }
        });

        // ----------
        QUnit.test('imageSmoothingEnabled applies to the sketch canvas', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: '/test/data/testpattern.dzi',
            });
            const drawer = viewer.drawer;

            // this test only makes sense for canvas drawer, which is the only one with a sketch canvas
            if(drawer.getType() !== 'canvas'){
                assert.expect(0);
                done();
                return;
            }

            let tiledImage;
            viewer.addHandler('open', function openHandler() {
                viewer.removeHandler('open', openHandler);
                // a decimal opacity forces the drawer to render through the sketch canvas
                viewer.addTiledImage({
                    tileSource: '/test/data/testpattern.dzi',
                    opacity: 0.5,
                    success: function(event) {
                        tiledImage = event.item;
                    }
                });
            });

            viewer.addHandler('tile-drawn', function drawnHandler(event) {
                if (tiledImage !== event.tiledImage) {
                    return;
                }
                viewer.removeHandler('tile-drawn', drawnHandler);

                assert.notEqual(drawer.sketchContext, null,
                    'The sketch context exists once a decimal opacity has been used.');

                drawer.setImageSmoothingEnabled(false);
                assert.equal(drawer.context.imageSmoothingEnabled, false,
                    'Disabling smoothing applies to the main context.');
                assert.equal(drawer.sketchContext.imageSmoothingEnabled, false,
                    'Disabling smoothing applies to the sketch context as well.');

                // resizing a canvas resets its 2d context state, so the rotation-triggered
                // resize of the sketch canvas must re-apply the setting
                viewer.viewport.setRotation(30, true);
                assert.equal(drawer.sketchContext.imageSmoothingEnabled, false,
                    'Resizing the sketch canvas on rotation preserves the smoothing setting.');

                drawer.setImageSmoothingEnabled(true);
                assert.equal(drawer.context.imageSmoothingEnabled, true,
                    'Enabling smoothing applies to the main context.');
                assert.equal(drawer.sketchContext.imageSmoothingEnabled, true,
                    'Enabling smoothing applies to the sketch context as well.');

                done();
            });
        });

        // ----------
        QUnit.test('canvas edge smoothing scales the sketch by the tile resolution', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: '/test/data/testpattern.dzi',
                smoothTileEdgesMinZoom: 0,
            });
            const drawer = viewer.drawer;

            if (drawer.getType() !== 'canvas') {
                assert.expect(0);
                done();
                return;
            }

            viewer.addHandler('open', function openHandler() {
                viewer.removeHandler('open', openHandler);
                viewer.viewport.zoomTo(4, null, true);
            });

            viewer.world.addHandler('add-item', function addItemHandler(event) {
                viewer.world.removeHandler('add-item', addItemHandler);
                const tiledImage = event.item;

                tiledImage.addHandler('fully-loaded-change', function loadedHandler(loadedEvent) {
                    if (!loadedEvent.fullyLoaded) {
                        return;
                    }
                    tiledImage.removeHandler('fully-loaded-change', loadedHandler);

                    const tile = tiledImage.getTilesToDraw()[0].tile;
                    const expected = drawer.getDataToDraw(tile).canvas.width /
                        (tile.size.x * OpenSeadragon.pixelDensityRatio);

                    const originalBlend = drawer.blendSketch;
                    let scale;
                    drawer.blendSketch = function(options) {
                        scale = options.scale;
                        return originalBlend.apply(this, arguments);
                    };
                    drawer.draw([tiledImage]);
                    drawer.blendSketch = originalBlend;

                    assert.ok(tiledImage.getTilesToDraw().length > 1, 'Several tiles are drawn');
                    assert.notEqual(scale, 1, 'The sketch is not drawn at a scale of 1');
                    assert.equal(scale, expected, 'The sketch scale is the native to displayed tile size ratio');
                    done();
                });
            });
        });

        // ----------
        QUnit.test('html drawer clears the tile flip when unflipped', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: {
                    tileSource: '/test/data/testpattern.dzi',
                    flipped: true,
                },
            });
            const drawer = viewer.drawer;

            if (drawer.getType() !== 'html') {
                assert.expect(0);
                done();
                return;
            }

            viewer.addHandler('tile-drawn', function flippedHandler(event) {
                viewer.removeHandler('tile-drawn', flippedHandler);
                const cacheKey = event.tile.cacheKey;
                assert.equal(drawer.getDataToDraw(event.tile).style.transform, 'scaleX(-1)',
                    'A flipped tile is mirrored');

                // Unflipping replaces the Tile, but the new one reuses the cached element
                viewer.addHandler('tile-drawn', function unflippedHandler(unflippedEvent) {
                    if (unflippedEvent.tile.flipped || unflippedEvent.tile.cacheKey !== cacheKey) {
                        return;
                    }
                    viewer.removeHandler('tile-drawn', unflippedHandler);
                    assert.equal(drawer.getDataToDraw(unflippedEvent.tile).style.transform, '',
                        'The cached tile element is no longer mirrored once unflipped');
                    done();
                });
                event.tiledImage.setFlip(false);
            });
        });

        // ----------
        QUnit.test('deprecations', function(assert) {
            const done = assert.async();

            createViewer({
                tileSources: '/test/data/testpattern.dzi'
            });
            viewer.world.addHandler('add-item', function() {
                // no current deprecated methods
                assert.expect(0);
                done();
            });
        });

        if (drawerType === 'webgl') {
            QUnit.test('composites translucent image tiles over one another', async function(assert) {
                createViewer({ blendTime: 0 });
                function addImage(color) {
                    const tile = document.createElement('canvas');
                    tile.width = tile.height = 16;
                    const ctx = tile.getContext('2d');
                    ctx.fillStyle = color;
                    ctx.fillRect(0, 0, tile.width, tile.height);

                    return new Promise((resolve, reject) => {
                        viewer.addTiledImage({
                            tileSource: { type: 'image', url: tile.toDataURL(), buildPyramid: false },
                            error: reject,
                            success: ({item}) => {
                                item.addHandler('fully-loaded-change', function loaded(event) {
                                    if (event.fullyLoaded) {
                                        item.removeHandler('fully-loaded-change', loaded);
                                        resolve();
                                    }
                                });
                            }
                        });
                    });
                }

                await addImage('red');
                await addImage('rgba(0, 255, 0, 0.5)');
                viewer.drawer.draw([viewer.world.getItemAt(0), viewer.world.getItemAt(1)]);
                const ctx = viewer.drawer.context;
                const pixel = ctx.getImageData(ctx.canvas.width / 2, ctx.canvas.height / 2, 1, 1).data;
                assert.ok(Math.abs(pixel[0] - 127) <= 1 && Math.abs(pixel[1] - 128) <= 1 &&
                    pixel[2] === 0 && pixel[3] === 255,
                    'Half-transparent green over opaque red: ' + Array.from(pixel));
            });

            QUnit.test('uploads decoded ImageBitmap tiles with premultiplied color', async function(assert) {
                if (typeof createImageBitmap !== 'function') {
                    assert.expect(0);
                    return;
                }
                createViewer();
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1;
                const context = canvas.getContext('2d');
                context.fillStyle = 'rgba(0, 255, 0, 0.5)';
                context.fillRect(0, 0, 1, 1);
                const image = new Image();
                await new Promise((resolve, reject) => {
                    image.onload = resolve;
                    image.onerror = reject;
                    image.src = canvas.toDataURL();
                });

                // Browsers may choose straight alpha when the bitmap's alpha mode is unspecified.
                const createBitmap = window.createImageBitmap;
                let bitmap;
                try {
                    window.createImageBitmap = (source, options) =>
                        createBitmap.call(window, source, Object.assign({ premultiplyAlpha: 'none' }, options));
                    bitmap = await OpenSeadragon.converter.convert({}, image, 'image', 'imageBitmap');
                } finally {
                    window.createImageBitmap = createBitmap;
                }

                const manager = viewer.drawer._glContext;
                const gl = manager.getContext();
                const texture = manager.createTexture(bitmap);
                const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
                const framebuffer = gl.createFramebuffer();
                try {
                    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
                    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
                    const pixel = new Uint8Array(4);
                    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
                    assert.deepEqual(Array.from(pixel), [0, 128, 0, 128], 'The uploaded bitmap is ready for premultiplied blending.');
                } finally {
                    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer);
                    gl.deleteFramebuffer(framebuffer);
                    gl.deleteTexture(texture);
                    bitmap.close();
                }
            });

            // ----------
            QUnit.test('accepts imageBitmap tile data', function(assert) {
                const done = assert.async();
                createViewer();

                if (typeof createImageBitmap !== 'function') {
                    assert.expect(0);
                    done();
                    return;
                }

                // ImageBitmap is the only tile format that can be decoded off the main thread, and texImage2D
                // uploads it directly. Advertising it is what lets the converter route blobs the fast way.
                assert.ok(viewer.drawer.getSupportedDataFormats().includes('imageBitmap'),
                    'WebGL drawer advertises imageBitmap support.');

                const image = new Image();
                image.onerror = image.onabort = function() {
                    assert.ok(false, 'Test image failed to load.');
                    done();
                };
                image.onload = function() {
                    createImageBitmap(image).then(function(bitmap) {
                        const tile = {
                            x: 0,
                            y: 0,
                            isRightMost: true,
                            isBottomMost: true,
                            sourceBounds: { width: bitmap.width, height: bitmap.height },
                            tiledImage: {
                                getIssue: function() { return undefined; },
                                source: { tileOverlap: 0 }
                            }
                        };
                        const textureInfo = viewer.drawer.internalCacheCreate({ data: bitmap }, tile);
                        assert.ok(textureInfo && textureInfo.texture,
                            'An ImageBitmap uploads to a WebGL texture directly.');
                        viewer.drawer.internalCacheFree(textureInfo);
                        done();
                    });
                };
                image.src = '/test/data/A.png';
            });

            // ----------
            QUnit.test('Webgl context recovery: enabled. Recreates webgl drawer and fires webgl-context-recovered', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 5000);

                // Create viewer without tileSources so we can setup testing before we open and draw an image
                createViewer();

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(true);

                // Patch before opening an image
                const oldDrawer = viewer.drawer;
                const oldGlContext = oldDrawer._glContext;
                const gl = oldDrawer._glContext.getContext();
                const originalGetParameter = gl.getParameter;

                gl.getParameter = function(param) {
                    if (param === gl.MAX_TEXTURE_IMAGE_UNITS) {
                        return 0;
                    }
                    return originalGetParameter.call(this, param);
                };
                // the value is queried once per context and cached, so invalidate the cached copy
                oldGlContext._glNumTextures = 0;

                // Set up event handler before opening an image
                viewer.addOnceHandler('webgl-context-recovered', function(event) {
                    gl.getParameter = originalGetParameter;
                    timeout.done();

                    assert.ok(event.drawer, 'event.drawer is present');
                    assert.strictEqual(event.drawer, oldDrawer, 'event.drawer is the same drawer instance');
                    assert.strictEqual(viewer.drawer, oldDrawer, 'viewer.drawer is the same drawer instance');
                    assert.strictEqual(viewer.drawer, event.drawer, 'viewer.drawer matches event.drawer');
                    assert.notStrictEqual(viewer.drawer._glContext, oldGlContext, 'glContext is a new instance');
                    assert.ok(viewer.drawer._glContext.getContext(), 'new glContext has valid context');
                    assert.equal(viewer.drawer.getType(), 'webgl', 'viewer.drawer remains WebGL after recovery');
                    done();
                });

                // open the image - this will trigger draw cycle with patched code and event handlers in place
                viewer.open('/test/data/testpattern.dzi');
            });

            // ----------
            QUnit.test('Webgl context recovery: disabled. Rethrows on WebGL failure (no fallback)', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 5000);

                // Create viewer without tileSources so we can setup testing before we open and draw an image
                createViewer();

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(false);

                // Patch before opening an image so getMaxTextures() returns 0 and draw throws
                const oldDrawer = viewer.drawer;
                const gl = oldDrawer._glContext.getContext();
                const originalGetParameter = gl.getParameter;

                gl.getParameter = function(param) {
                    if (param === gl.MAX_TEXTURE_IMAGE_UNITS) {
                        return 0;
                    }
                    return originalGetParameter.call(this, param);
                };
                oldDrawer._glContext._glNumTextures = 0;

                const previousOnError = window.onerror;
                window.onerror = function(message) {
                    if (message && message.indexOf('MAX_TEXTURE_IMAGE_UNITS') !== -1) {
                        gl.getParameter = originalGetParameter;
                        window.onerror = previousOnError;
                        timeout.done();
                        assert.strictEqual(viewer.drawer, oldDrawer, 'viewer.drawer unchanged when recovery disabled (no fallback)');
                        assert.equal(viewer.drawer.getType(), 'webgl', 'drawer remains WebGL when recovery disabled');
                        done();
                        return true;
                    }
                    if (previousOnError) {
                        return previousOnError.apply(this, arguments);
                    }
                    return false;
                };

                // open the image - this will trigger draw cycle with patched code; error will be caught by window.onerror
                viewer.open('/test/data/testpattern.dzi');
            });

            // ----------
            QUnit.test('Webgl context recovery: enabled. Falls back to canvas when recreation fails', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 5000);

                // Create viewer with webgl and canvas so canvas fallback is allowed when recovery fails
                createViewer({ drawer: ['webgl', 'canvas'] });

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(true);

                // Patch before opening an image
                const oldDrawer = viewer.drawer;
                const gl = oldDrawer._glContext.getContext();
                const originalGetParameter = gl.getParameter;
                const originalRequestDrawer = viewer.requestDrawer;

                gl.getParameter = function(param) {
                    if (param === gl.MAX_TEXTURE_IMAGE_UNITS) {
                        return 0;
                    }
                    return originalGetParameter.call(this, param);
                };
                oldDrawer._glContext._glNumTextures = 0;

                // Patch HTMLCanvasElement.prototype.getContext so _recreateContext()'s new canvas gets a context with invalid MAX_TEXTURE_IMAGE_UNITS
                const originalGetContextProto = HTMLCanvasElement.prototype.getContext;
                getContextPrototypeRestore = function() {
                    HTMLCanvasElement.prototype.getContext = originalGetContextProto;
                    getContextPrototypeRestore = null;
                };
                HTMLCanvasElement.prototype.getContext = function(contextType) {
                    const ctx = originalGetContextProto.apply(this, arguments);
                    if (ctx && typeof ctx.getParameter === 'function' && ctx.MAX_TEXTURE_IMAGE_UNITS !== undefined) {
                        const orig = ctx.getParameter.bind(ctx);
                        ctx.getParameter = function(p) {
                            if (p === ctx.MAX_TEXTURE_IMAGE_UNITS) {
                                return 0;
                            }
                            return orig(p);
                        };
                    }
                    return ctx;
                };

                // Set up event handler before opening an image
                viewer.addOnceHandler('webgl-context-recovery-failed', function(event) {
                    if (getContextPrototypeRestore) {
                        getContextPrototypeRestore();
                    }
                    viewer.requestDrawer = originalRequestDrawer;
                    gl.getParameter = originalGetParameter;
                    timeout.done();

                    assert.strictEqual(event.drawer, oldDrawer, 'event.drawer is the failing WebGL drawer');
                    assert.ok(event.canvasDrawer, 'event.canvasDrawer is provided');
                    assert.strictEqual(viewer.drawer, event.canvasDrawer, 'viewer.drawer is replaced with canvasDrawer');
                    assert.equal(viewer.drawer.getType(), 'canvas', 'viewer.drawer switches to CanvasDrawer on failed recovery');
                    done();
                });

                // open the image - this will trigger draw cycle with patched code and event handlers in place
                viewer.open('/test/data/testpattern.dzi');
            });

            // ----------
            QUnit.test('Webgl context recovery: enabled. Recovery succeeds when new context is valid', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 5000);

                createViewer();

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(true);

                // Patch only the current context so first draw throws; do NOT patch getContext,
                // so the new context created in _recreateContext() will have valid MAX_TEXTURE_IMAGE_UNITS
                const gl = viewer.drawer._glContext.getContext();
                const originalGetParameter = gl.getParameter;

                gl.getParameter = function(param) {
                    if (param === gl.MAX_TEXTURE_IMAGE_UNITS) {
                        return 0;
                    }
                    return originalGetParameter.call(this, param);
                };
                viewer.drawer._glContext._glNumTextures = 0;

                viewer.addOnceHandler('webgl-context-recovered', function(event) {
                    gl.getParameter = originalGetParameter;
                    timeout.done();

                    assert.ok(event.drawer, 'event.drawer is the WebGL drawer');
                    assert.equal(event.drawer.getType(), 'webgl', 'drawer remains WebGL after recovery');
                    assert.strictEqual(viewer.drawer, event.drawer, 'viewer.drawer is unchanged (same instance)');
                    assert.equal(viewer.drawer.getType(), 'webgl', 'viewer.drawer remains WebGL after successful recovery');
                    done();
                });

                viewer.open('/test/data/testpattern.dzi');
            });

            // ----------
            // Real context loss, as opposed to a patched MAX_TEXTURE_IMAGE_UNITS. The count is cached per context
            // and stays positive after the context is lost, so tiles that are already loaded kept drawing into
            // a dead context without ever triggering recovery. Opens the image, waits until it is fully loaded,
            // then loses the context and redraws. Returns false when WEBGL_lose_context is unavailable.
            const loseContextAfterLoad = function(assert, onLost) {
                viewer.addOnceHandler('open', function() {
                    viewer.whenFullyLoaded(function() {
                        const gl = viewer.drawer._glContext.getContext();
                        const ext = gl.getExtension('WEBGL_lose_context');
                        if (!ext) {
                            onLost(false);
                            return;
                        }
                        ext.loseContext();
                        assert.ok(gl.isContextLost(), 'context is lost');
                        assert.equal(viewer.drawer._glContext.getMaxTextures(), 0,
                            'a lost context reports no texture units');
                        onLost(true);
                        viewer.forceRedraw();
                    });
                });
                viewer.open('/test/data/testpattern.dzi');
            };

            // ----------
            QUnit.test('Webgl context recovery: enabled. Recovers from real context loss with loaded tiles', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 10000);

                createViewer();

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(true);
                const oldDrawer = viewer.drawer;
                const oldGlContext = oldDrawer._glContext;

                viewer.addOnceHandler('webgl-context-recovered', function(event) {
                    timeout.done();
                    assert.strictEqual(event.drawer, oldDrawer, 'event.drawer is the same drawer instance');
                    assert.notStrictEqual(viewer.drawer._glContext, oldGlContext, 'glContext is a new instance');
                    const gl = viewer.drawer._glContext.getContext();
                    assert.ok(gl && !gl.isContextLost(), 'new glContext is alive');
                    assert.equal(viewer.drawer.getType(), 'webgl', 'viewer.drawer remains WebGL after recovery');
                    done();
                });

                loseContextAfterLoad(assert, function(lost) {
                    if (!lost) {
                        timeout.done();
                        assert.ok(true, 'WEBGL_lose_context unavailable, nothing to test.');
                        done();
                    }
                });
            });

            // ----------
            QUnit.test('Webgl context recovery: enabled. Falls back to canvas on real context loss when recreation fails', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 10000);

                createViewer({ drawer: ['webgl', 'canvas'] });

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(true);
                const oldDrawer = viewer.drawer;

                viewer.addOnceHandler('webgl-context-recovery-failed', function(event) {
                    if (getContextPrototypeRestore) {
                        getContextPrototypeRestore();
                    }
                    timeout.done();
                    assert.strictEqual(event.drawer, oldDrawer, 'event.drawer is the failing WebGL drawer');
                    assert.ok(event.canvasDrawer, 'event.canvasDrawer is provided');
                    assert.equal(viewer.drawer.getType(), 'canvas', 'viewer.drawer switches to CanvasDrawer');
                    done();
                });

                loseContextAfterLoad(assert, function(lost) {
                    if (!lost) {
                        timeout.done();
                        assert.ok(true, 'WEBGL_lose_context unavailable, nothing to test.');
                        done();
                        return;
                    }
                    // Only the context recreated after the loss is broken.
                    const originalGetContextProto = HTMLCanvasElement.prototype.getContext;
                    getContextPrototypeRestore = function() {
                        HTMLCanvasElement.prototype.getContext = originalGetContextProto;
                        getContextPrototypeRestore = null;
                    };
                    HTMLCanvasElement.prototype.getContext = function() {
                        const ctx = originalGetContextProto.apply(this, arguments);
                        if (ctx && typeof ctx.getParameter === 'function' && ctx.MAX_TEXTURE_IMAGE_UNITS !== undefined) {
                            const orig = ctx.getParameter.bind(ctx);
                            ctx.getParameter = function(p) {
                                return p === ctx.MAX_TEXTURE_IMAGE_UNITS ? 0 : orig(p);
                            };
                        }
                        return ctx;
                    };
                });
            });

            // ----------
            QUnit.test('Webgl context recovery: disabled. Rethrows on real context loss with loaded tiles', function(assert) {
                const done = assert.async();
                const timeout = Util.timeWatcher(assert, 10000);

                createViewer();

                if (viewer.drawer.getType() !== 'webgl') {
                    assert.expect(0);
                    done();
                    return;
                }

                viewer.drawer.setContextRecoveryEnabled(false);
                const oldDrawer = viewer.drawer;

                const previousOnError = window.onerror;
                const restoreOnError = function() {
                    window.onerror = previousOnError;
                };
                window.onerror = function(message) {
                    if (message && message.indexOf('MAX_TEXTURE_IMAGE_UNITS') !== -1) {
                        restoreOnError();
                        timeout.done();
                        assert.strictEqual(viewer.drawer, oldDrawer, 'viewer.drawer unchanged when recovery disabled');
                        done();
                        return true;
                    }
                    if (previousOnError) {
                        return previousOnError.apply(this, arguments);
                    }
                    return false;
                };

                loseContextAfterLoad(assert, function(lost) {
                    if (!lost) {
                        restoreOnError();
                        timeout.done();
                        assert.ok(true, 'WEBGL_lose_context unavailable, nothing to test.');
                        done();
                    }
                });
            });

            // ----------
            // Bad shader (simulated) with fallback. isSupported() functional test rejects WebGL; viewer falls back to canvas. Mirrors demo scenario 3.
            QUnit.test('Falls back to canvas when WebGL error is detected because of a shader error', function(assert) {
                const done = assert.async();
                const originalInitShaderProgram = OpenSeadragon.WebGLDrawer.initShaderProgram;
                let initShaderCallCount = 0;
                OpenSeadragon.WebGLDrawer.initShaderProgram = function(gl, vsSource, fsSource) {
                    initShaderCallCount++;
                    const originalAttach = gl.attachShader.bind(gl);
                    let attachCount = 0;
                    gl.attachShader = function(program, shader) {
                        attachCount++;
                        if (initShaderCallCount === 1 && attachCount === 1) {
                            shader = null;
                        }
                        return originalAttach(program, shader);
                    };
                    try {
                        return originalInitShaderProgram(gl, vsSource, fsSource);
                    } finally {
                        gl.attachShader = originalAttach;
                    }
                };
                initShaderProgramRestore = function() {
                    OpenSeadragon.WebGLDrawer.initShaderProgram = originalInitShaderProgram;
                };
                createViewer({ drawer: ['webgl', 'canvas'] });
                assert.ok(viewer.drawer, 'viewer has a drawer');
                assert.equal(viewer.drawer.getType(), 'canvas', 'viewer uses canvas when WebGL shader fails');
                done();
            });

            // ----------
            // Simulates failure to draw correctly. isSupported() functional test rejects WebGL; viewer falls back to canvas. Mirrors demo scenario 4.
            QUnit.test('Falls back to canvas when WebGL fails to correctly draw test pixels', function(assert) {
                const done = assert.async();
                const originalGetContext = HTMLCanvasElement.prototype.getContext;
                getContextPrototypeRestore = function() {
                    HTMLCanvasElement.prototype.getContext = originalGetContext;
                };
                HTMLCanvasElement.prototype.getContext = function(type) {
                    const gl = originalGetContext.apply(this, arguments);
                    if (gl && (type === 'webgl2' || type === 'webgl')) {
                        const originalReadPixels = gl.readPixels.bind(gl);
                        gl.readPixels = function(x, y, width, height, format, pixelType, pixels) {
                            originalReadPixels(x, y, width, height, format, pixelType, pixels);
                            if (pixels && pixels.length) {
                                for (let i = 0; i < pixels.length; i++) {
                                    pixels[i] = 0;
                                }
                            }
                        };
                    }
                    return gl;
                };
                createViewer({ drawer: ['webgl', 'canvas'] });
                assert.ok(viewer.drawer, 'viewer has a drawer');
                assert.equal(viewer.drawer.getType(), 'canvas', 'viewer uses canvas when WebGL readback fails');
                done();
            });
        }
    }

    QUnit.module('WebGLDrawer internals');

    function createFakeGl() {
        const gl = {
            TEXTURE0: 100,
            TEXTURE_2D: 'TEXTURE_2D',
            ARRAY_BUFFER: 'ARRAY_BUFFER',
            DYNAMIC_DRAW: 'DYNAMIC_DRAW',
            TRIANGLES: 'TRIANGLES',
            FLOAT: 'FLOAT',
            divisorCalls: [],
            activeTextures: [],
            boundTextures: [],
            drawArraysCalls: [],
            drawArraysInstancedCalls: [],
            uniformMatrixCalls: [],
            uniform1fvCalls: [],
            uniform1ivCalls: [],
            bufferDataCalls: [],
            bindBufferCalls: [],
            activeTexture(unit) {
                this.activeTextures.push(unit);
            },
            bindTexture(target, texture) {
                this.boundTextures.push({target, texture});
            },
            bindBuffer(target, buffer) {
                this.bindBufferCalls.push({target, buffer});
            },
            bufferData(target, data, usage) {
                this.bufferDataCalls.push({target, data: Array.from(data), usage});
            },
            uniformMatrix3fv(location, transpose, matrix) {
                this.uniformMatrixCalls.push({location, transpose, matrix: Array.from(matrix)});
            },
            uniform1fv(location, value) {
                this.uniform1fvCalls.push({location, value: Array.from(value)});
            },
            uniform1iv(location, value) {
                this.uniform1ivCalls.push({location, value: Array.from(value)});
            },
            useProgram() {},
            vertexAttribPointer() {},
            vertexAttribDivisor(location, value) {
                this.divisorCalls.push({location, value});
            },
            drawArrays(mode, first, count) {
                this.drawArraysCalls.push({mode, first, count});
            },
            drawArraysInstanced(mode, first, count, instances) {
                this.drawArraysInstancedCalls.push({mode, first, count, instances});
            }
        };
        return gl;
    }

    function createFakeGlContext(gl, options = {}) {
        return {
            getContext() {
                return gl;
            },
            getFirstPass() {
                return options.firstPass || null;
            },
            getMaxTextures() {
                return options.maxTextures || 0;
            },
            getUnitQuad() {
                return options.unitQuad || null;
            }
        };
    }

    QUnit.test('WebGLDrawer batched rendering skips missing textures and does not bind beyond draw count', function(assert) {
        const gl = createFakeGl();
        const firstPass = {
            shaderProgram: 'program',
            bufferTexturePosition: 'textureBuffer',
            bufferOutputPosition: 'outputBuffer',
            bufferIndex: 'indexBuffer',
            aOutputPosition: 'aOutput',
            aTexturePosition: 'aTexture',
            aIndex: 'aIndex',
            uTransformMatrices: ['m0', 'm1'],
            uOpacities: 'uOpacities'
        };
        const drawer = {
            _glContext: createFakeGlContext(gl, {firstPass: firstPass, maxTextures: 2}),
            getDataToDraw(tile) {
                return tile.skip ? null : {texture: tile.texture};
            },
            _getTileData(tile, tiledImage, textureInfo, overallMatrix, index, texturePositionArray, textureDataArray, matrixArray, opacityArray) {
                texturePositionArray.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], index * 12);
                textureDataArray[index] = textureInfo.texture;
                matrixArray[index] = [index + 1, 0, 0, 0, index + 1, 0, 0, 0, 1];
                opacityArray[index] = 1;
            },
            _allocateBatchBuffers: OpenSeadragon.WebGLDrawer.prototype._allocateBatchBuffers,
            _bindTileTextures: OpenSeadragon.WebGLDrawer.prototype._bindTileTextures
        };

        OpenSeadragon.WebGLDrawer.prototype._drawTilesBatched.call(drawer, [
            {tile: {texture: 'tex-a'}},
            {tile: {skip: true}},
            {tile: {texture: 'tex-b'}}
        ], null, null, 2);

        assert.deepEqual(gl.activeTextures, [100, 101], 'binds exactly the used texture units');
        assert.deepEqual(gl.boundTextures.map(item => item.texture), ['tex-a', 'tex-b'], 'binds only drawable tile textures');
        assert.strictEqual(gl.drawArraysCalls.length, 1, 'draws a single batch');
        assert.strictEqual(gl.drawArraysCalls[0].count, 12, 'draw count reflects the two drawable tiles');
        assert.strictEqual(gl.uniformMatrixCalls.length, 2, 'updates uniforms only for drawable tiles');
        assert.deepEqual(gl.uniform1fvCalls[0].value, [1, 1], 'opacity uniform excludes skipped tiles');

        const buffers = [drawer._batchTexturePosition, drawer._batchTextures, drawer._batchMatrices, drawer._batchOpacities];
        OpenSeadragon.WebGLDrawer.prototype._drawTilesBatched.call(drawer, [
            {tile: {skip: true}},
            {tile: {texture: 'tex-c'}}
        ], null, null, 2);
        assert.ok(buffers.every((buffer, index) => buffer === [drawer._batchTexturePosition, drawer._batchTextures, drawer._batchMatrices, drawer._batchOpacities][index]), 'reuses all batch buffers across draws');
        assert.strictEqual(gl.drawArraysCalls[1].count, 6, 'a smaller batch does not draw stale slots');
        assert.deepEqual(gl.uniform1fvCalls[1].value, [1], 'a smaller batch uploads only its active opacity');
    });

    QUnit.test('WebGLDrawer instanced rendering resets divisors after draw failure', function(assert) {
        const gl = createFakeGl();
        gl.drawArraysInstanced = function(mode, first, count, instances) {
            this.drawArraysInstancedCalls.push({mode, first, count, instances});
            throw new Error('draw failed');
        };

        const pass = {
            shaderProgram: 'instanced-program',
            uImages: 'uImages',
            bufferTexturePositionTL: 'tlBuffer',
            bufferTexturePositionSize: 'sizeBuffer',
            bufferTransformMatrix: 'matrixBuffer',
            bufferOpacity: 'opacityBuffer',
            bufferTextureIndex: 'indexBuffer',
            bufferOutputPosition: 'outputBuffer',
            aTexturePositionTL: 'aTL',
            aTexturePositionSize: 'aSize',
            aTransformCol0: 'aCol0',
            aTransformCol1: 'aCol1',
            aTransformCol2: 'aCol2',
            aOpacity: 'aOpacity',
            aTextureIndex: 'aTextureIndex',
            aOutputPosition: 'aOutput'
        };
        const drawer = {
            _glContext: createFakeGlContext(gl),
            _firstPassInstanced: pass,
            _glNumTextures: 3,
            _textureUnitIndices: null,
            _instancedArrays: null,
            _instancedArrayCapacity: 0,
            getDataToDraw(tile) {
                return tile.skip ? null : {texture: tile.texture};
            },
            _getTextureUnitIndices: OpenSeadragon.WebGLDrawer.prototype._getTextureUnitIndices,
            _ensureInstancedArrays: OpenSeadragon.WebGLDrawer.prototype._ensureInstancedArrays,
            _allocateBatchBuffers: OpenSeadragon.WebGLDrawer.prototype._allocateBatchBuffers,
            _bindTileTextures: OpenSeadragon.WebGLDrawer.prototype._bindTileTextures,
            _resetInstancedAttributeDivisors: OpenSeadragon.WebGLDrawer.prototype._resetInstancedAttributeDivisors,
            _getTileDataInstanced(tile, tiledImage, textureInfo, overallMatrix, index, texturePositionTLArray, texturePositionSizeArray, transformMatrixArray, opacityArray, textureIndexArray, textureDataArray) {
                texturePositionTLArray.set([0, 0], index * 2);
                texturePositionSizeArray.set([1, 1], index * 2);
                transformMatrixArray.set([1, 0, 0, 0, 1, 0, 0, 0, 1], index * 9);
                opacityArray[index] = 1;
                textureIndexArray[index] = index;
                textureDataArray[index] = textureInfo.texture;
            }
        };

        assert.throws(function() {
            OpenSeadragon.WebGLDrawer.prototype._drawTilesInstanced.call(drawer, [
                {tile: {texture: 'tex-a'}},
                {tile: {skip: true}},
                {tile: {texture: 'tex-b'}}
            ], null, null, 4);
        }, /draw failed/, 'surfaces the draw failure');

        assert.strictEqual(gl.drawArraysInstancedCalls.length, 1, 'attempts one instanced draw');
        assert.strictEqual(gl.drawArraysInstancedCalls[0].instances, 2, 'draw count excludes skipped tiles');
        assert.deepEqual(gl.boundTextures.map(item => item.texture), ['tex-a', 'tex-b'], 'binds only drawable tile textures');

        const resetCalls = gl.divisorCalls.slice(-7);
        assert.deepEqual(resetCalls, [
            {location: 'aTL', value: 0},
            {location: 'aSize', value: 0},
            {location: 'aCol0', value: 0},
            {location: 'aCol1', value: 0},
            {location: 'aCol2', value: 0},
            {location: 'aOpacity', value: 0},
            {location: 'aTextureIndex', value: 0}
        ], 'always resets instanced divisors in finally');
    });

    QUnit.test('WebGLDrawer instanced shader setup falls back when shader compilation throws', function(assert) {
        const originalInitShaderProgram = OpenSeadragon.WebGLDrawer.initShaderProgram;
        const warnings = [];

        OpenSeadragon.WebGLDrawer.initShaderProgram = function() {
            throw new Error('shader compile failed');
        };

        const gl = {
            ARRAY_BUFFER: 'ARRAY_BUFFER',
            FLOAT: 'FLOAT',
            STATIC_DRAW: 'STATIC_DRAW',
            createBuffer() { return {}; },
            createProgram() { return {}; },
            bindBuffer() {},
            bufferData() {},
            enableVertexAttribArray() {},
            vertexAttribPointer() {},
            vertexAttribDivisor() {},
            getAttribLocation() { return 0; },
            getUniformLocation() { return {}; },
            useProgram() {},
            uniform1iv() {}
        };
        const drawer = {
            _glContext: createFakeGlContext(gl, {
                maxTextures: 2,
                unitQuad: new Float32Array([0, 0, 1, 0, 0, 1])
            }),
            _textureUnitIndices: null,
            _firstPassInstanced: {stale: true},
            isWebGL2() {
                return true;
            },
            _getTextureUnitIndices: OpenSeadragon.WebGLDrawer.prototype._getTextureUnitIndices,
            _resetInstancedAttributeDivisors: OpenSeadragon.WebGLDrawer.prototype._resetInstancedAttributeDivisors
        };

        const originalWarn = OpenSeadragon.console.warn;
        OpenSeadragon.console.warn = function() {
            warnings.push(Array.from(arguments).join(' '));
        };

        try {
            OpenSeadragon.WebGLDrawer.prototype._makeFirstPassInstancedShaderProgram.call(drawer);
        } finally {
            OpenSeadragon.WebGLDrawer.initShaderProgram = originalInitShaderProgram;
            OpenSeadragon.console.warn = originalWarn;
        }

        assert.strictEqual(drawer._firstPassInstanced, null, 'clears the instanced program on setup failure');
        assert.ok(warnings.some(msg => msg.indexOf('falling back to batched rendering') >= 0), 'logs a fallback warning');
    });

})();
