/*
 * OpenSeadragon - TileCache
 *
 * Copyright (C) 2009 CodePlex Foundation
 * Copyright (C) 2010-2025 OpenSeadragon contributors
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are
 * met:
 *
 * - Redistributions of source code must retain the above copyright notice,
 *   this list of conditions and the following disclaimer.
 *
 * - Redistributions in binary form must reproduce the above copyright
 *   notice, this list of conditions and the following disclaimer in the
 *   documentation and/or other materials provided with the distribution.
 *
 * - Neither the name of CodePlex Foundation nor the names of its
 *   contributors may be used to endorse or promote products derived from
 *   this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT
 * OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
 * TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
 * PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
 * LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
 * NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

(function( $ ){

    const OpenSeadragon = $; // alias for JSDoc

    const DRAWER_INTERNAL_CACHE = Symbol("DRAWER_INTERNAL_CACHE");

    // Cool-off before a failed internal cache build is attempted again. A drawer that fails
    // deterministically (e.g. a WebGL context that never comes back) must not restart the build
    // on every single frame, but a transient failure must still heal without waiting for the
    // next invalidation routine.
    const INTERNAL_CACHE_RETRY_INTERVAL = 1000;

    // Thrash detection, see TileCache#_noteEviction: this many evictions of tiles still in view within
    // THRASH_WINDOW_MS mean the cache is too small for the view. It then grows by AUTO_GROW_STEP, up to
    // AUTO_GROW_CEILING times maxImageCacheCount: the limit counts tiles, not bytes, and a decoded 256px tile
    // is about 256 kB, so the ceiling is what keeps a huge view from taking all memory.
    const THRASH_EVICTIONS = 8;
    const THRASH_WINDOW_MS = 1000;
    const AUTO_GROW_STEP = 1.5;
    const AUTO_GROW_CEILING = 4;

    /**
     * Duck-typed promise test. Deliberately broader than either idiom used elsewhere in the
     * library: $.type(x) === "promise" matches native promises but not the $.Promise fallback
     * class (a plain class, so it stringifies as [object Object]), while instanceof $.Promise
     * matches whichever of the two $.Promise currently is but not the other. A drawer may hand
     * us either, or a thenable from a third-party promise library, and a missed detection is
     * silent and severe - the promise object itself would be handed to the drawer as its data.
     * @param {*} x
     * @return {boolean}
     * @private
     */
    function isThenable(x) {
        return !!x && typeof x.then === "function";
    }

    /**
     * @class OpenSeadragon.CacheRecord
     * @memberof OpenSeadragon
     * @classdesc Cached Data Record, the cache object. Keeps only latest object type required.
     *
     * This class acts like the Maybe type:
     *  - it has 'loaded' flag indicating whether the tile data is ready
     *  - it has 'data' property that has value if loaded=true
     *
     * Furthermore, it has a 'getData' function that returns a promise resolving
     * with the value on the desired type passed to the function.
     */
    OpenSeadragon.CacheRecord = class CacheRecord {
        constructor() {
            this.revive();
        }

        /**
         * Access the cache record data directly. Preferred way of data access.
         * Might be undefined if this.loaded = false.
         * You can access the data in synchronous way, but the data might not be available.
         * If you want to access the data indirectly (await), use this.transformTo or this.getDataAs
         * @returns {any}
         */
        get data() {
            return this._data;
        }

        /**
         * Read the cache type. The type can dynamically change, but should be consistent at
         * one point in the time. For available types see the OpenSeadragon.Converter, or the tutorials.
         * @returns {string}
         */
        get type() {
            return this._type;
        }

        /**
         * Await ongoing process so that we get cache ready on callback.
         * @returns {OpenSeadragon.Promise<?>}
         */
        await() {
            if (!this._promise) { //if not cache loaded, do not fail
                return $.Promise.resolve(this._data);
            }
            return this._promise;
        }

        getImage() {
            $.console.error("[CacheRecord.getImage] options.image is deprecated. Moreover, it might not work" +
                " correctly as the cache system performs conversion asynchronously in case the type needs to be converted.");
            this.transformTo("image");
            return this.data;
        }

        getRenderedContext() {
            $.console.error("[CacheRecord.getRenderedContext] options.getRenderedContext  is deprecated. Moreover, it might not work" +
                " correctly as the cache system performs conversion asynchronously in case the type needs to be converted.");
            this.transformTo("context2d");
            return this.data;
        }

        /**
         * Set the cache data. Asynchronous.
         * @param {any} data
         * @param {string} type
         * @returns {OpenSeadragon.Promise<?>} the old cache data that has been overwritten
         */
        setDataAs(data, type) {
            //allow set data with destroyed state, destroys the data if necessary
            $.console.assert(data !== undefined && data !== null, "[CacheRecord.setDataAs] needs valid data to set!");
            if (this._conversionJobQueue) {
                //delay saving if ongiong conversion, these were registered first
                let resolver = null;
                const promise = new $.Promise((resolve, reject) => {
                    resolver = resolve;
                });
                this._conversionJobQueue.push(() => resolver(this._overwriteData(data, type)));
                return promise;
            }
            return this._overwriteData(data, type);
        }

        /**
         * Access the cache record data indirectly. Preferred way of data access. Asynchronous.
         * @param {string} [type=undefined]
         * @param {boolean} [copy=true] if false and same type is retrieved as the cache type,
         *  copy is not performed: note that this is potentially dangerous as it might
         *  introduce race conditions (you get a cache data direct reference you modify).
         * @returns {OpenSeadragon.Promise<?>} desired data type in promise, undefined if the cache was destroyed
         */
        getDataAs(type = undefined, copy = true) {
            if (this.loaded) {
                if (type === this._type) {
                    return copy ? $.converter.copy(this._tRef, this._data, type || this._type) : this._promise;
                }
                return this._transformDataIfNeeded(this._tRef, this._data, type || this._type, copy) || this._promise;
            }
            return this._promise.then(data => this._transformDataIfNeeded(this._tRef, data, type || this._type, copy) || data);
        }

        _transformDataIfNeeded(referenceTile, data, type, copy) {
            //might get destroyed in meanwhile
            if (this._destroyed) {
                return $.Promise.resolve();
            }

            let result;
            if (type !== this._type) {
                result = $.converter.convert(referenceTile, data, this._type, type);
            } else if (copy) { //convert does not copy data if same type, do explicitly
                result = $.converter.copy(referenceTile, data, type);
            }
            if (result) {
                return result.then(finalData => {
                    if (this._destroyed) {
                        $.converter.destroy(finalData, type);
                        return undefined;
                    }
                    return finalData;
                }).catch(e => {
                    this._handleConversionError(e);
                    return undefined;
                });
            }
            return false; // no conversion needed, parent function returns item as-is
        }

        /**
         * Access of the data by drawers, synchronous function. Should always access a valid main cache.
         * This is ensured by invalidation routine that executes data modification on a copy record, and
         * then synchronously swaps records (main caches) to the new data between render calls.
         *
         * If a drawer decides to have internal cache with synchronous behavior, it is (if necessary)
         * performed during this phase.
         *
         * @param {OpenSeadragon.DrawerBase} drawer drawer reference which requests the data: the drawer
         *   defines the supported formats this cache should return **synchronously**
         * @param {OpenSeadragon.Tile} tileToDraw reference to the tile that is in the process of drawing and
         *   for which we request the data; if we attempt to draw such tile while main cache target is destroyed,
         *   attempt to reset the tile state to force system to re-download it again
         * @returns {OpenSeadragon.CacheRecord|OpenSeadragon.InternalCacheRecord|undefined} desired data if available,
         *   wrapped in the cache container. This data is guaranteed to be loaded & in the type supported by the drawer.
         *   Returns undefined if the data is not ready for rendering.
         * @private
         */
        getDataForRendering(drawer, tileToDraw) {
            // Test cache state
            if (this._destroyed) {
                $.console.error(`Attempt to draw tile with destroyed main cache ${this}!`);
                tileToDraw._unload();
                return undefined;
            }
            if (!this.loaded) {
                // If a conversion/load is in progress, it is normal that the cache is temporarily not loaded.
                // Avoid spamming errors; just skip drawing this tile this frame.
                if (this._promise) {
                    return undefined;
                }
                $.console.error(`Attempt to draw cache ${this} when not loaded!`);
                return undefined;
            }
            if (this._destroyed) {
                $.console.error(`Attempt to draw tile with destroyed main cache ${this}!`);
                tileToDraw._unload();  // try to restore the state so that the tile is later on fetched again
                return undefined;
            }

            // Ensure cache in a format suitable for the current drawer. If not it is an error, prepareForRendering
            // should be called at the end of invalidation routine instead. Since the processing is async, we are
            // unable to provide the rendering data immediatelly - return.
            const supportedTypes = drawer.getSupportedDataFormats();
            if (!supportedTypes.includes(this.type)) {
                $.console.error(`Attempt to draw tile cache ${this} with unsupported type '${this.type}' for the target drawer!`);
                this.prepareForRendering(drawer);
                return undefined;
            }

            // If we support internal cache
            if (drawer.options.usePrivateCache) {
                // let sync preparation handle data if no preloading desired: such a drawer must not
                // perform async work at all, which prepareInternalCacheSync() asserts
                if (!drawer.options.preloadCache) {
                    const record = this.prepareInternalCacheSync(drawer);
                    return record && record.loaded ? record : undefined;
                }
                // or check internal cache state before returning
                const internalCache = this._getInternalCacheRef(drawer);
                if (!internalCache || !this._checkInternalCacheUpToDate(internalCache, drawer)) {
                    // Preloading has not caught up: either this cache was never prepared for the drawer,
                    // or the drawer invalidated its internal caches outside of the invalidation routine
                    // (setInternalCacheNeedsRefresh, e.g. on context recreation or a smoothing change).
                    // Build it now rather than dropping the tile for an unbounded number of frames.
                    // Preloading drawers may create asynchronously, and the drawing loop must never
                    // own a pending build: hand it to the async path, which stores the record
                    // synchronously, absorbs failures and forces a redraw once it settles. A cheap
                    // synchronous creator (e.g. a GL texture upload) is therefore still drawable in
                    // this very frame; an async one becomes drawable in a later one.
                    this.prepareInternalCacheAsync(drawer);
                    const fresh = this._getInternalCacheRef(drawer);
                    return fresh && fresh.loaded ? fresh : undefined;
                }
                // up to date, but an async build may still be in flight
                return internalCache.loaded ? internalCache : undefined;
            }

            // else just return self reference
            return this;
        }

        /**
         * Check whether the cache is usable for the given drawer. The cache is considered
         * usable if it is in a format supported by the drawer and, if the drawer uses internal cache,
         * the internal cache was created (it might not be loaded yet though).
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {boolean}
         */
        isUsableForDrawer(drawer) {
            const supportedTypes = drawer.getSupportedDataFormats();
            if (!supportedTypes.includes(this.type)) {
                return false;
            }
            if (drawer.options.usePrivateCache) {
                const internalCache = this._getInternalCacheRef(drawer);
                if (!internalCache) {
                    return false;
                }
            }
            return true;
        }

        /**
         * Preparation for rendering ensures the CacheRecord is in a format supported by the current
         * drawer. Furthermore, if internal cache is to be used by a drawer with preloading enabled,
         * it happens in this step.
         *
         * Note: Should not be called if cache type is already among supported types.
         * @private
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {OpenSeadragon.Promise<*>} reference to the data,
         *  or null if not data yet loaded/ready (usually due to error)
         */
        prepareForRendering(drawer) {
            const supportedTypes = drawer.getRequiredDataFormats();

            // If not loaded, await until ready and try again
            if (!this.loaded) {
                return this.await().then(_ => this.prepareForRendering(drawer));
            }

            let selfPromise;
            // If not in one of required types, transform
            if (!supportedTypes.includes(this.type)) {
                selfPromise = this.transformTo(supportedTypes);
            } else {
                selfPromise = this.await();
            }

            const swallow = (p) => p.catch(e => {
                this._handleConversionError(e);
                return null;
            });

            // If internal cache wanted and preloading enabled, convert now
            if (drawer.options.usePrivateCache && drawer.options.preloadCache) {
                return swallow(selfPromise.then(_ => this.prepareInternalCacheAsync(drawer)));
            }
            return swallow(selfPromise);
        }

        /**
         * Internal cache is defined by a Drawer. Async preparation happens as the last step in the
         * invalidation routine.
         * Must not be called if drawer.options.usePrivateCache == false. Called inside prepareForRendering
         * by cache itself if preloadCache == true, and from getDataForRendering when preloading has
         * not caught up: this is the only route allowed to start an asynchronous build, so that the
         * drawing loop never owns a pending one.
         *
         * @private
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {OpenSeadragon.Promise<*>} reference to the data wrapped in a promise,
         *  or null if not data yet loaded/ready (usually due to error)
         */
        prepareInternalCacheAsync(drawer) {
            let internalCache = this._getInternalCacheRef(drawer);
            if (this._checkInternalCacheUpToDate(internalCache, drawer)) {
                return internalCache.await();
            }

            const drawerID = drawer.getId();

            // always destroy the outdated record so we do not leak its resources
            if (internalCache) {
                this._safeDestroyInternal(internalCache);
                delete this[DRAWER_INTERNAL_CACHE][drawerID];
            }

            internalCache = this._safeInternalCacheCreate(drawer, drawerID);
            if (!internalCache) {
                setTimeout(() => this._triggerNeedsDraw(), INTERNAL_CACHE_RETRY_INTERVAL);
                return $.Promise.resolve(undefined);
            }
            if (internalCache.loaded) {
                // built synchronously: the caller is either mid-frame or about to draw anyway
                return internalCache.await();
            }
            // The build is in flight. Nothing else will schedule a frame for it - the invalidation
            // routine is already done, and an idle viewer never draws on its own - so ask for one.
            return internalCache.await().then(data => {
                this._triggerNeedsDraw();
                if (internalCache.failed) {
                    setTimeout(() => this._triggerNeedsDraw(), INTERNAL_CACHE_RETRY_INTERVAL);
                }
                return data;
            });
        }

        /**
         * Internal cache is defined by a Drawer. Sync preparation happens directly before rendering.
         * Must not be called if drawer.options.usePrivateCache == false. Called inside getDataForRendering
         * by cache itself if preloadCache == false (without support for async behavior).
         * @private
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {OpenSeadragon.InternalCacheRecord|undefined} reference to the cache, or undefined
         *   if the drawer declined to build it (returned null/undefined) or threw
         */
        prepareInternalCacheSync(drawer) {
            let internalCache = this._getInternalCacheRef(drawer);
            if (this._checkInternalCacheUpToDate(internalCache, drawer)) {
                return internalCache;
            }

            const drawerID = drawer.getId();

            if (internalCache) {
                this._safeDestroyInternal(internalCache);
                delete this[DRAWER_INTERNAL_CACHE][drawerID];
            }

            return this._safeInternalCacheCreate(drawer, drawerID);
        }

        /**
         * Build and register an internal cache record for the given drawer. Shared by every build
         * site so that a faulty drawer behaves identically no matter who asked for the data.
         *
         * The drawer hook may return a value or, when preloadCache is enabled, a thenable; it may
         * also throw. A synchronous throw must never unwind into the drawing loop
         * (CacheRecord.getDataForRendering -> DrawerBase.getDataToDraw -> the drawer's draw pass),
         * where it would abort the frame mid-batch, so it is caught here and reported - the same
         * treatment $.converter.copy() gives a throwing copy handler.
         *
         * @param {OpenSeadragon.DrawerBase} drawer
         * @param {string} drawerID
         * @return {OpenSeadragon.InternalCacheRecord|undefined} undefined if the drawer declined
         *   (returned null/undefined) or threw; a failed marker record is registered in the drawer
         *   slot in that case, see _storeFailedInternal()
         * @private
         */
        _safeInternalCacheCreate(drawer, drawerID) {
            $.console.assert(this._tRef, "Data Create needs tile reference!");

            let transformedData;
            try {
                transformedData = drawer.internalCacheCreate(this, this._tRef);
            } catch (e) {
                $.console.error("[CacheRecord] internalCacheCreate threw:", e);
                this._storeFailedInternal(drawer, drawerID);
                return undefined;
            }

            $.console.assert(transformedData !== undefined, "[DrawerBase.internalCacheCreate] must return a value if usePrivateCache is enabled!");
            if (transformedData === undefined || transformedData === null) {
                // do not store the value itself, it would later be handed to the drawer destructor
                this._storeFailedInternal(drawer, drawerID);
                return undefined;
            }

            // Only preloading drawers are allowed to create asynchronously. Without preloading the
            // record is consumed by the drawing loop in the very same frame, so a pending build
            // would simply hand the drawer no data at all.
            $.console.assert(drawer.options.preloadCache || !isThenable(transformedData),
                "[DrawerBase.internalCacheCreate] must be synchronous when preloadCache is false!");

            const internalCache = this[DRAWER_INTERNAL_CACHE][drawerID] = new $.InternalCacheRecord(transformedData,
                drawerID, (data) => drawer.internalCacheFree(data));
            internalCache._drawer = drawer; // kept so in-place data overwrite can rebuild via same drawer
            return internalCache;
        }

        /**
         * Park a failed-build marker in the drawer slot. The cool-off in _checkInternalCacheUpToDate()
         * throttles rebuilds only for a record that exists and is marked failed - an empty slot reads
         * as plain 'not up to date', so a drawer that declines (returns null/undefined) or throws
         * would be re-invoked from every single frame, which is exactly what the cool-off exists to
         * prevent (e.g. the WebGL drawer declining while its context is lost).
         *
         * The marker holds no data: destroying it is a no-op and internalCacheFree() is never called
         * with it. It does not delay recovery either - setInternalCacheNeedsRefresh() outdates it
         * immediately, since _dataNeedsRefresh is tested before the cool-off.
         * @param {OpenSeadragon.DrawerBase} drawer
         * @param {string} drawerID
         * @private
         */
        _storeFailedInternal(drawer, drawerID) {
            const marker = new $.InternalCacheRecord(undefined, drawerID, (data) => drawer.internalCacheFree(data));
            marker._drawer = drawer; // as in the success path: lets an in-place overwrite retry the build
            this[DRAWER_INTERNAL_CACHE][drawerID] = marker._markFailed();
        }

        /**
         * Get an internal cache reference for given drawer
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {OpenSeadragon.InternalCacheRecord|undefined}
         * @private
         */
        _getInternalCacheRef(drawer) {
            const options = drawer.options;
            if (!options.usePrivateCache) {
                $.console.error("[CacheRecord._getInternalCacheRef] must not be called when usePrivateCache is false.");
                return undefined;
            }

            // we can get here only if we want to render incompatible type
            let internalCache = this[DRAWER_INTERNAL_CACHE];
            if (!internalCache) {
                internalCache = this[DRAWER_INTERNAL_CACHE] = {};
            }
            return internalCache[drawer.getId()];
        }

        /**
         * Check if internal cache is up to date. Might be in loading state.
         * @param {OpenSeadragon.InternalCacheRecord} internalCache
         * @param {OpenSeadragon.DrawerBase} drawer
         * @return {boolean} false if the internal cache is outdated
         * @private
         */
        _checkInternalCacheUpToDate(internalCache, drawer) {
            // We respect existing records, unless they are outdated. Invalidation routine by its nature
            // destroys internal cache, therefore we do not need to check if internal cache is consistent with its parent.
            if (!internalCache || internalCache.tstamp < drawer._dataNeedsRefresh) {
                return false;
            }
            if (internalCache.failed) {
                // A failed build must not sit in the slot forever: it is 'up to date' only for a
                // cool-off period, after which the usual stale handling destroys and rebuilds it.
                // tstamp was reset to the moment of failure, so this measures time since failure.
                return $.now() - internalCache.tstamp < INTERNAL_CACHE_RETRY_INTERVAL;
            }
            return true;
        }

        /**
         * Transform cache to desired type and get the data after conversion.
         * Does nothing if the type equals to the current type. Asynchronous.
         * Transformation is LAZY, meaning conversions are performed only to
         * match the last conversion request target type.
         * @param {string|string[]} type if array provided, the system will
         *   try to optimize for the best type to convert to.
         * @return {OpenSeadragon.Promise<?>}
         */
        transformTo(type = this._type) {
            if (!this.loaded) {
                this._conversionJobQueue = this._conversionJobQueue || [];
                let resolver = null;
                const promise = new $.Promise((resolve, reject) => {
                    resolver = resolve;
                });

                // Todo consider submitting only single tranform job to queue: any other transform calls will have
                //  no effect, the last one decides the target format
                this._conversionJobQueue.push(() => {
                    if (this._destroyed) {
                        return;
                    }
                    //must re-check types since we perform in a queue of conversion requests
                    if ((typeof type === "string" && type !== this._type) || (Array.isArray(type) && !type.includes(this._type))) {
                        //ensures queue gets executed after finish
                        this._convert(this._type, type);
                        this._promise.then(data => resolver(data));
                    } else {
                        //must ensure manually, but after current promise finished, we won't wait for the following job
                        this._promise.then(data => {
                            this._checkAwaitsConvert();
                            return resolver(data);
                        });
                    }
                });
                return promise;
            }

            if ((typeof type === "string" && type !== this._type) || (Array.isArray(type) && !type.includes(this._type))) {
                this._convert(this._type, type);
            }
            return this._promise;
        }

        /**
         * If cache ceases to be the primary one, free data
         * @param {string} drawerId if undefined, all caches are freed, else only target one
         * @private
         */
        destroyInternalCache(drawerId = undefined) {
            const internal = this[DRAWER_INTERNAL_CACHE];
            if (internal) {
                if (drawerId) {
                    const cache = internal[drawerId];
                    if (cache) {
                        this._safeDestroyInternal(cache);
                        delete internal[drawerId];
                    }
                } else {
                    for (const iCache in internal) {
                        this._safeDestroyInternal(internal[iCache]);
                    }
                    delete this[DRAWER_INTERNAL_CACHE];
                }
            }
        }

        /**
         * Destroy a single internal cache record without letting a faulty drawer
         * destructor abort the surrounding cleanup loop. If the record is still loading
         * (async/preload build in flight), defer the destroy until it resolves, otherwise
         * InternalCacheRecord.destroy() is a no-op (guarded by 'loaded') and the resource
         * would leak once the pending build completes on an already-orphaned record.
         * @param {OpenSeadragon.InternalCacheRecord} cache
         * @private
         */
        _safeDestroyInternal(cache) {
            if (cache.loaded) {
                try {
                    cache.destroy();
                } catch (e) {
                    $.console.error("[CacheRecord] internal cache destroy threw:", e);
                }
            } else {
                cache.await().then(() => cache.destroy())
                    .catch((e) => $.console.error("[CacheRecord] internal cache destroy threw:", e));
            }
        }

        /**
         * Rebuild every drawer's internal (derived) cache from the current main data after an
         * in-place overwrite. Double-buffered. Preload/async drawers therefore keep
         * drawing the previous texture until the replacement is loaded (no blink).
         * @private
         */
        _refreshInternalCaches() {
            const internal = this[DRAWER_INTERNAL_CACHE];
            if (!internal) {
                return;
            }
            for (const drawerID in internal) {
                this._rebuildInternalCache(drawerID, internal[drawerID]);
            }
        }

        /**
         * @param {string} drawerID
         * @param {OpenSeadragon.InternalCacheRecord} old the record being replaced
         * @private
         */
        _rebuildInternalCache(drawerID, old) {
            const internal = this[DRAWER_INTERNAL_CACHE];
            const drawer = old && old._drawer;

            if (!internal || !drawer || !this._tRef) {
                if (old) {
                    this._safeDestroyInternal(old);
                }
                if (internal) {
                    delete internal[drawerID];
                }
                return;
            }

            // Build into a detached slot: _safeInternalCacheCreate registers whatever it produced (a
            // record, or a failed marker) under drawerID, but the whole point here is to keep the old one
            // visible until the replacement is ready, so take it back out, put the old one straight back
            // and swap explicitly below.
            const fresh = this._safeInternalCacheCreate(drawer, drawerID);
            const marker = fresh ? undefined : internal[drawerID];
            internal[drawerID] = old;
            if (!fresh) {
                this._safeDestroyInternal(old);
                // Keep the failed marker so the draw path honours the retry cool-off instead of calling
                // the failing drawer again on the very next frame.
                if (marker && marker !== old) {
                    internal[drawerID] = marker;
                } else {
                    delete internal[drawerID];
                }
                return;
            }

            const swap = () => {
                const currentMap = this[DRAWER_INTERNAL_CACHE];
                if (this._destroyed || !currentMap || currentMap[drawerID] !== old) {
                    this._safeDestroyInternal(fresh);
                    return;
                }
                currentMap[drawerID] = fresh;
                this._safeDestroyInternal(old);
                this._triggerNeedsDraw();
            };

            if (fresh.loaded) {
                swap(); // sync (non-preload) drawer: replace immediately, no blink
            } else {
                // await() resolves even when the build failed, so the outcome must be tested here:
                // swapping a failed record in would free the old, still working data and blank the
                // tile. Keeping the old record instead degrades to 'refresh did not happen'.
                fresh.await().then(() => {
                    if (fresh.failed) {
                        this._safeDestroyInternal(fresh);
                        return;
                    }
                    swap();
                }).catch(e => {
                    $.console.error("[CacheRecord._rebuildInternalCache] internal cache refresh failed:", e);
                    this._safeDestroyInternal(fresh);
                });
            }
        }

        /**
         * Conversion requires tile references:
         * keep the most 'up to date' ref here. It is called and managed automatically.
         * @param {OpenSeadragon.Tile} ref
         * @return {OpenSeadragon.CacheRecord} self reference for builder pattern
         * @private
         */
        withTileReference(ref) {
            this._tRef = ref;
            return this;
        }

        /**
         * Get cache description. Used for system messages and errors.
         * @return {string}
         */
        toString() {
            const tile = this._tRef || (this._tiles.length && this._tiles[0]);
            return tile ? `Cache ${this.type} [used e.g. by ${tile.toString()}]` : `Orphan cache!`;
        }

        /**
         * Set initial state, prepare for usage.
         * Must not be called on active cache, e.g. first call destroy().
         */
        revive() {
            $.console.assert(!this.loaded && !this._type, "[CacheRecord.revive] must not be called when loaded!");
            this._tiles = [];
            this._data = null;
            this._type = null;
            this.loaded = false;
            this._promise = null;
            this._destroyed = false;

            // Optional ownership metadata (set by TileCache for managed records).
            // Working caches created during invalidation are intentionally left without an owner.
            this._ownerTileCache = null;
            this.cacheKey = null;
        }

        /**
         * Free all the data and call data destructors if defined.
         */
        destroy() {
            if (!this._destroyed) {
                delete this._conversionJobQueue;
                this._destroyed = true;

                // make sure this gets destroyed even if loaded=false
                if (this.loaded) {
                    this._destroySelfUnsafe(this._data, this._type);
                } else if (this._promise) {
                    const oldType = this._type;
                    this._promise.then(x => this._destroySelfUnsafe(x, oldType))
                        .catch((e) => $.console.error("[CacheRecord.destroy] async threw:", e));
                }
            }

        }

        _destroySelfUnsafe(data, type) {
            // ensure old data destroyed - never let a data/internal destructor throw abort the
            // bookkeeping reset below, or the cache system is left in an inconsistent state.
            try {
                $.converter.destroy(data, type);
            } catch (e) {
                $.console.error("[CacheRecord._destroySelfUnsafe] data destroy threw:", e);
            }
            this.destroyInternalCache();
            // might've got revived in meanwhile if async ...
            if (!this._destroyed) {
                return;
            }
            this.loaded = false;
            this._tiles = null;
            this._data = null;
            this._type = null;
            this._tRef = null;
            this._promise = null;
        }

        /**
         * Add tile dependency on this record
         * @param tile
         * @param data can be null|undefined => optimization, will skip data initialization and just adds tile reference
         * @param type
         */
        addTile(tile, data, type) {
            if (this._destroyed) {
                return;
            }
            $.console.assert(tile, '[CacheRecord.addTile] tile is required');

            // first come first served, data for existing tiles is NOT overridden
            if (data !== undefined && data !== null && this._tiles.length < 1) {
                // Since we IGNORE new data if already initialized, we support 'data getter'
                if (typeof data === 'function') {
                    data = data();
                }

                // in case we attempt to write to existing data object
                if (this.type && this._promise) {
                    if (data instanceof $.Promise) {
                        this._promise = data.then(d => {
                            this._overwriteData(d, type);
                        });
                    } else {
                        this._overwriteData(data, type);
                    }
                } else {
                    // If we receive async callback, we consume the async state
                    if (data instanceof $.Promise) {
                        this._promise = data.then(data => {
                            if (this._destroyed) {
                                try {
                                    $.converter.destroy(data, this._type);
                                } catch (e) {
                                    // no-op
                                }
                                return undefined;
                            }
                            this.loaded = true;
                            this._data = data;
                            return data;
                        }).catch(e => {
                            this._handleConversionError(e);
                            return undefined;
                        });
                        this._data = null;
                    } else {
                        this._promise = $.Promise.resolve(data);
                        this._data = data;
                        this.loaded = true;
                    }

                    this._type = type;
                }
                this._tiles.push(tile);
            } else {
                const tileExists = this._tiles.includes(tile);
                if (!tileExists && this.type && this._promise) {
                    // here really check we are loaded, since if optimization allows sending no data and we add tile without
                    // proper initialization it is a bug
                    this._tiles.push(tile);
                } else if (!tileExists) {
                    $.console.warn("Tile %s caching attempt without data argument on uninitialized cache entry!", tile);
                }
            }
        }

        /**
         * Remove tile dependency on this record.
         * @param tile
         * @returns {Boolean} true if record removed
         */
        removeTile(tile) {
            if (this._destroyed) {
                return false;
            }
            for (let i = 0; i < this._tiles.length; i++) {
                if (this._tiles[i] === tile) {
                    this._tiles.splice(i, 1);
                    if (this._tRef === tile) {
                        // keep a valid fresh ref: pick any remaining tile (splice already shifted
                        // later tiles down into index i), or null when none remain
                        this._tRef = this._tiles.length ? this._tiles[Math.min(i, this._tiles.length - 1)] : null;
                    }
                    return true;
                }
            }
            $.console.warn('[CacheRecord.removeTile] trying to remove unknown tile', tile);
            return false;
        }

        /**
         * Get the amount of tiles sharing this record.
         * @return {number}
         */
        getTileCount() {
            return this._tiles ? this._tiles.length : 0;
        }

        /**
         * Private conversion that makes sure collided requests are
         * processed eventually
         * @private
         */
        _checkAwaitsConvert() {
            if (!this._conversionJobQueue || this._destroyed) {
                return;
            }
            //let other code finish first
            setTimeout(() => {
                //check again, meanwhile things might've changed
                if (!this._conversionJobQueue || this._destroyed) {
                    return;
                }
                const job = this._conversionJobQueue[0];
                this._conversionJobQueue.splice(0, 1);
                if (this._conversionJobQueue.length === 0) {
                    delete this._conversionJobQueue;
                }
                job();
            });
        }

        _triggerNeedsDraw() {
            // A tile unloaded while an asynchronous plugin was still working keeps referencing this
            // record, but its tiledImage is gone by then - so look for one that can still draw rather
            // than assuming the first one can.
            for (const tile of this._tiles || []) {
                const tiledImage = tile.tiledImage;
                if (tiledImage && tiledImage.viewer) {
                    tiledImage.viewer.forceRedraw();
                    return;
                }
            }
        }

        /**
         * Safely overwrite the cache data and return the old data
         * @private
         */
        _overwriteData(data, type) {
            if (this._destroyed) {
                //we have received the ownership of the data, destroy it too since we are destroyed
                $.converter.destroy(data, type);
                return $.Promise.resolve();
            }
            if (this.loaded) {
                // No-op if attempt to replace with the same object
                if (this._data === data && this._type === type) {
                    return this._promise;
                }
                $.converter.destroy(this._data, this._type);
                this._type = type;
                this._data = data;
                this._promise = $.Promise.resolve(data);
                // main data changed: rebuild each drawer's internal (derived) cache from the new
                // data. Double-buffered so preload/async drawers keep showing the old texture
                // until the replacement is ready (no blink); the old one is freed after the swap.
                this._refreshInternalCaches();
                this._triggerNeedsDraw();
                return this._promise;
            }
            return this._promise.then(() => {
                // No-op if attempt to replace with the same object
                if (this._data === data && this._type === type) {
                    return this._data;
                }
                $.converter.destroy(this._data, this._type);
                this._type = type;
                this._data = data;
                this._promise = $.Promise.resolve(data);
                const internal = this[DRAWER_INTERNAL_CACHE];
                if (internal) {
                    // same as above - force regenerate
                    for (const iCache in internal) {
                        this._safeDestroyInternal(internal[iCache]);
                    }
                    delete this[DRAWER_INTERNAL_CACHE];
                }
                this._triggerNeedsDraw();
                return this._data;
            });
        }

        /**
         * Private conversion that makes sure the cache knows its data is ready
         * @param to array or a string - allowed types
         * @param from string - type origin
         * @private
         */
        _convert(from, to) {
            const converter = $.converter,
                conversionPath = converter.getConversionPath(from, to);
            if (!conversionPath) {
                $.console.error(`[CacheRecord._convert] Conversion ${from} ---> ${to} cannot be done!`);
                return; //no-op
            }

            const originalData = this._data;
            const stepCount = conversionPath.length;
            const _this = this;
            const convert = (x, i) => {
                if (i >= stepCount) {
                    _this._data = x;
                    _this.loaded = true;
                    _this._checkAwaitsConvert();
                    return $.Promise.resolve(x);
                }
                const edge = conversionPath[i];
                let y;
                try {
                    y = edge.transform(_this._tRef, x);
                } catch (err) {
                    converter.destroy(x, edge.origin.value); // prevent leak
                    return $.Promise.reject(`[CacheRecord._convert] sync failure (while converting using ${edge.target.value}, ${edge.origin.value})`);
                }
                if (y === undefined) {
                    _this.loaded = false;
                    converter.destroy(x, edge.origin.value); // prevent leak
                    return $.Promise.reject(`[CacheRecord._convert] data mid result undefined value (while converting using ${edge.target.value}, ${edge.origin.value})`);
                }
                converter.destroy(x, edge.origin.value);
                const result = $.type(y) === "promise" ? y : $.Promise.resolve(y);
                return result.then(res => convert(res, i + 1));
            };

            this.loaded = false;
            this._data = undefined;
            // Read target type from the conversion path: [edge.target] = Vertex, its value=type
            this._type = conversionPath[stepCount - 1].target.value;

            // IMPORTANT: conversion failures must not poison the cache record with a permanently
            // rejected promise (methods rely on being able to await() without throwing).
            this._promise = convert(originalData, 0).catch(e => {
                this._handleConversionError(e);
                return undefined;
            });
        }

        /**
         * Handle conversion error by cleaning up and unloading affected tiles
         * @param {Error} e
         * @private
         */
        _handleConversionError(e) {
            $.console.error("[CacheRecord] Conversion/preparation error:", e);

            // Release what the record still holds before losing the reference to it: destroy() is a no-op
            // once _destroyed is set, so this is the last chance to run the destructors. Read paths such
            // as getDataAs() do not consume their input, so the data here is often still the live one.
            if (this._data !== null && this._data !== undefined) {
                try {
                    $.converter.destroy(this._data, this._type);
                } catch (destroyError) {
                    $.console.error("[CacheRecord] data destroy threw while handling a conversion error:",
                        destroyError);
                }
            }
            this.destroyInternalCache();

            this._destroyed = true;
            this.loaded = false;
            this._data = null;

            // WORKING CACHE: do not escalate to TileCache, do not unload tiles.
            // A working cache is not registered (no cacheKey and/or no owner).
            if (!this.cacheKey || !this._ownerTileCache) {
                this._promise = $.Promise.resolve(undefined);
                this._tiles = [];
                this._tRef = null;
                return;
            }

            // MANAGED CACHE: notify TileCache to remove record and possibly mark tile missing.
            this._ownerTileCache._handleBrokenCacheRecord(this);
        }
    };

    /**
     * @class OpenSeadragon.InternalCacheRecord
     * @memberof OpenSeadragon
     * @classdesc Simple cache record without robust support for async access. Meant for internal use only.
     *
     * This class acts like the Maybe type:
     *  - it has 'loaded' flag indicating whether the tile data is ready
     *  - it has 'data' property that has value if loaded=true
     *
     * This class supposes synchronous access, no collision of transform calls.
     * It also does not record tiles nor allows cache/tile sharing.
     * @private
     */
    OpenSeadragon.InternalCacheRecord = class InternalCacheRecord {
        constructor(data, type, onDestroy) {
            this.tstamp = $.now();
            this._ondestroy = onDestroy;
            this._type = type;
            this.loaded = false;
            this.failed = false;
            this._data = undefined;

            if (!isThenable(data)) {
                this._promise = null;
                this.loaded = true;
                this._data = data;
                return;
            }

            if (!$.supportsAsync) {
                // The $.Promise fallback used in sync mode is not a real promise and cannot adopt
                // one, so there is no way to ever read this value out.
                $.console.error("[InternalCacheRecord] asynchronous internal cache is not supported " +
                    "when $.supportsAsync is false!");
                this._markFailed();
                this._promise = $.Promise.resolve(undefined);
                return;
            }

            // Adopt foreign thenables explicitly. $.Promise.resolve() is not usable for this: the
            // fallback implementation stores whatever it is given as the value instead of unwrapping it.
            const promise = (data instanceof $.Promise || $.type(data) === "promise") ? data :
                new $.Promise((resolve, reject) => data.then(resolve, reject));

            // IMPORTANT: a failed build must not poison the record with a permanently rejected
            // promise - await() is used by the destroy and drawing paths, which cannot handle a
            // rejection, and an unobserved rejection would additionally surface as an unhandled
            // one in the console. Settle into an explicit 'failed' state instead; the record then
            // goes stale on its own (see CacheRecord._checkInternalCacheUpToDate) and is rebuilt.
            // Note the two separate calls: the $.Promise fallback's then() accepts one handler only.
            this._promise = promise.then(result => {
                if (result === undefined || result === null) {
                    // nothing to draw, and nothing to hand to the drawer destructor later
                    this._markFailed();
                    return undefined;
                }
                // tstamp deliberately stays at the build START time: a build that began before the drawer
                // called setInternalCacheNeedsRefresh() read pre-invalidation source data, so
                // _checkInternalCacheUpToDate() is right to discard it. Refreshing it here would publish
                // a texture built from outdated data.
                this.loaded = true;
                this._data = result;
                return result;
            }).catch(e => {
                $.console.error("[InternalCacheRecord] internal cache creation failed:", e);
                this._markFailed();
                return undefined;
            });
        }

        /**
         * Sync access to the data
         * @returns {any}
         */
        get data() {
            return this._data;
        }

        /**
         * Sync access to the current type
         * @returns {string}
         */
        get type() {
            return this._type;
        }

        /**
         * Await ongoing process so that we get cache ready on callback.
         * Never rejects: a failed build resolves with undefined and sets 'failed', so callers must
         * test loaded/failed rather than relying on a catch handler.
         * @returns {OpenSeadragon.Promise<?>}
         */
        await() {
            if (!this._promise) { //if not cache loaded, do not fail
                return $.Promise.resolve(this._data);
            }
            return this._promise;
        }

        /**
         * Enter the 'failed build' state: no data, not loaded, and the timestamp reset to the
         * moment of failure so that CacheRecord's cool-off measures time since the failure.
         * @return {OpenSeadragon.InternalCacheRecord} self reference for builder pattern
         * @private
         */
        _markFailed() {
            this.failed = true;
            this.loaded = false;
            this._data = undefined;
            this.tstamp = $.now();
            return this;
        }

        /**
         * Must be called before transformTo or setDataAs. To keep
         * compatible api with CacheRecord where tile refs are known.
         * @param {OpenSeadragon.Tile} referenceTile reference tile for conversion
         * @return {OpenSeadragon.InternalCacheRecord} self reference for builder pattern
         */
        withTileReference(referenceTile) {
            this._temporaryTileRef = referenceTile;
            return this;
        }

        /**
         * Free all the data and call data destructors if defined.
         */
        destroy() {
            if (this.loaded) {
                // only invoke destroy on real data, otherwise skip
                if (this._ondestroy && this._data !== null && this._data !== undefined) {
                    try {
                        this._ondestroy(this._data);
                    } catch (e) {
                        $.console.error("[InternalCacheRecord.destroy] drawer internal cache free threw:", e);
                    }
                }
                this._data = null;
                this.loaded = false;
            }
        }
    };


    /**
     * @class OpenSeadragon.TileCache
     * @memberof OpenSeadragon
     * @classdesc Stores all the tiles displayed in a {@link OpenSeadragon.Viewer}.
     * You generally won't have to interact with the TileCache directly.
     * @param {Object} options - Configuration for this TileCache.
     * @param {Number} [options.maxImageCacheCount] - See maxImageCacheCount in
     * {@link OpenSeadragon.Options} for details.
     */
    OpenSeadragon.TileCache = class TileCache {
        constructor( options ) {

            options = options || {};

            this._maxCacheItemCount = options.maxImageCacheCount || $.DEFAULT_SETTINGS.maxImageCacheCount;
            // Thrash detection, see _noteEviction(): the configured size, whether the cache may grow past it,
            // the start of the viewer's latest update pass, and the in-view evictions of the current window.
            this._baseCacheItemCount = this._maxCacheItemCount;
            this._autoGrow = options.imageCacheAutoGrow === undefined ?
                $.DEFAULT_SETTINGS.imageCacheAutoGrow : !!options.imageCacheAutoGrow;
            this._updatePassStart = 0;
            this._thrashWindowStart = 0;
            this._thrashCount = 0;
            this._thrashWarned = false;
            // requestInvalidate() touches this private property due to performance reasons
            this._tilesLoaded = [];
            this._zombiesLoaded = [];
            this._zombiesLoadedCount = 0;
            this._cachesLoaded = [];
            this._cachesLoadedCount = 0;
        }

        /**
         * @returns {Number} The total number of tiles that have been loaded by
         * this TileCache. Note that the tile might be recorded here mutliple times,
         * once for each cache it uses.
         */
        numTilesLoaded() {
            return this._tilesLoaded.length;
        }

        /**
         * @returns {Number} The total number of cached objects (+ zombies)
         */
        numCachesLoaded() {
            return this._zombiesLoadedCount + this._cachesLoadedCount;
        }

        /**
         * Caches the specified tile, removing an old tile if necessary to stay under the
         * maxImageCacheCount specified on construction. Note that if multiple tiles reference
         * the same image, there may be more tiles than maxImageCacheCount; the goal is to keep
         * the number of images below that number. Note, as well, that even the number of images
         * may temporarily surpass that number, but should eventually come back down to the max specified.
         * @private
         * @param {Object} options - Cache creation parameters.
         * @param {OpenSeadragon.Tile} options.tile - The tile to cache.
         * @param {?String} [options.cacheKey=undefined] - Cache Key to use. Defaults to options.tile.cacheKey
         * @param {String} options.tile.cacheKey - The unique key used to identify this tile in the cache.
         *   Used if options.cacheKey not set.
         * @param {Image} options.image - The image of the tile to cache. Deprecated.
         * @param {*} options.data - The data of the tile to cache. If `typeof data === 'function'` holds,
         *   the data is called to obtain the data item: this is an optimization to load data only when necessary.
         * @param {string} [options.dataType] - The data type of the tile to cache. Required.
         * @param {Number} [options.cutoff=0] - If adding this tile goes over the cache max count, this
         *   function will release an old tile. The cutoff option specifies a tile level at or below which
         *   tiles will not be released.
         * @returns {OpenSeadragon.CacheRecord} - The cache record the tile was attached to.
         */
        cacheTile(options) {
            $.console.assert(options, "[TileCache.cacheTile] options is required");
            const theTile = options.tile;
            $.console.assert(theTile, "[TileCache.cacheTile] options.tile is required");
            $.console.assert(theTile.cacheKey, "[TileCache.cacheTile] options.tile.cacheKey is required");

            if (options.image instanceof Image) {
                $.console.warn("[TileCache.cacheTile] options.image is deprecated!");
                options.data = options.image;
                options.dataType = "image";
            }

            const cacheKey = options.cacheKey || theTile.cacheKey;

            let cacheRecord = this._cachesLoaded[cacheKey];
            if (!cacheRecord) {
                if (options.data === undefined) {
                    $.console.error("[TileCache.cacheTile] options.image was renamed to options.data. '.image' attribute " +
                        "has been deprecated and will be removed in the future.");
                    options.data = options.image;
                }

                cacheRecord = this._zombiesLoaded[cacheKey];
                if (cacheRecord) {
                    // zombies should not be (yet) destroyed, but if we encounter one...
                    if (cacheRecord._destroyed) {
                        // if destroyed, invalidation routine will get triggered for us automatically
                        cacheRecord.revive();
                    } else {
                        // if zombie ready, do not overwrite its data, in that case try to call
                        // we need to trigger invalidation routine, data was not part of the system!
                        if (typeof options.data === 'function') {
                            options.data();
                        }
                        delete options.data;
                    }
                    delete this._zombiesLoaded[cacheKey];
                    this._zombiesLoadedCount--;
                    this._cachesLoaded[cacheKey] = cacheRecord;
                    this._cachesLoadedCount++;
                } else {
                    //allow anything but undefined, null, false (other values mean the data was set, for example '0')
                    const validData = options.data !== undefined && options.data !== null && options.data !== false;
                    $.console.assert(validData, "[TileCache.cacheTile] options.data is required to create an CacheRecord");
                    cacheRecord = this._cachesLoaded[cacheKey] = new $.CacheRecord();
                    this._cachesLoadedCount++;
                }
            }

            if (!options.dataType) {
                $.console.error("[TileCache.cacheTile] options.dataType is newly required. " +
                    "For easier use of the cache system, use the tile instance API.");

                // We need to force data acquisition now to guess the type
                if (typeof options.data === 'function') {
                    $.console.error("[TileCache.cacheTile] options.dataType is mandatory " +
                        " when data item is a callback!");
                }
                options.dataType = $.converter.guessType(options.data);
            }

            cacheRecord._ownerTileCache = this;
            cacheRecord.cacheKey = cacheKey;
            cacheRecord.addTile(theTile, options.data, options.dataType);
            this._freeOldRecordRoutine(theTile, options.cutoff || 0);
            return cacheRecord;
        }

        /**
         * Changes cache key
         * @private
         * @param {Object} options - Cache creation parameters.
         * @param {String} options.oldCacheKey - Current key
         * @param {String} options.newCacheKey - New key to set
         * @return {OpenSeadragon.CacheRecord | null}
         */
        renameCache(options) {
            const newKey = options.newCacheKey,
                oldKey = options.oldCacheKey;
            let originalCache = this._cachesLoaded[oldKey];

            if (!originalCache) {
                originalCache = this._zombiesLoaded[oldKey];
                $.console.assert(originalCache, "[TileCache.renameCache] oldCacheKey must reference existing cache!");
                if (this._zombiesLoaded[newKey]) {
                    $.console.error("Cannot rename zombie cache %s to %s: the target cache is occupied!",
                        oldKey, newKey);
                    return null;
                }
                this._zombiesLoaded[newKey] = originalCache;
                delete this._zombiesLoaded[oldKey];
            } else if (this._cachesLoaded[newKey]) {
                $.console.error("Cannot rename cache %s to %s: the target cache is occupied!",
                    oldKey, newKey);
                return null; // do not remove, we perform additional fixes on caches later on when swap occurred
            } else {
                // As in injectCache: a zombie under the target key is superseded by this record.
                this._discardZombie(newKey);
                this._cachesLoaded[newKey] = originalCache;
                delete this._cachesLoaded[oldKey];
            }

            originalCache._ownerTileCache = this;
            originalCache.cacheKey = newKey;
            for (const tile of originalCache._tiles) {
                tile.reflectCacheRenamed(oldKey, newKey);
            }

            // do not call free old record routine, we did not increase cache size
            return originalCache;
        }

        /**
         * Reads a cache if it exists and creates a new copy of a target, different cache if it does not
         * @param {Object} options
         * @param {OpenSeadragon.Tile} options.tile - The tile to own ot add record for the cache.
         * @param {String} options.copyTargetKey - The unique key used to identify this tile in the cache.
         * @param {String} options.newCacheKey - The unique key the copy will be created for.
         * @param {String} [options.desiredType=undefined] - For optimization purposes, the desired type. Can
         *   be ignored.
         * @param {Number} [options.cutoff=0] - If adding this tile goes over the cache max count, this
         *   function will release an old tile. The cutoff option specifies a tile level at or below which
         *   tiles will not be released.
         * @returns {OpenSeadragon.Promise<OpenSeadragon.CacheRecord>} - New record.
         * @private
         */
        cloneCache(options) {
            const theTile = options.tile;
            const cacheKey = options.copyTargetKey;
            const cacheRecord = this._cachesLoaded[cacheKey] || this._zombiesLoaded[cacheKey];
            $.console.assert(cacheRecord, "[TileCache.cloneCache] attempt to clone non-existent cache %s!", cacheKey);
            $.console.assert(!this._cachesLoaded[options.newCacheKey],
                "[TileCache.cloneCache] attempt to copy clone to existing cache %s!", options.newCacheKey);

            const desiredType = options.desiredType || undefined;
            return cacheRecord.getDataAs(desiredType, true).then(data => {
                const newRecord = this._cachesLoaded[options.newCacheKey] = new $.CacheRecord();
                newRecord.addTile(theTile, data, cacheRecord.type);
                this._cachesLoadedCount++;
                this._freeOldRecordRoutine(theTile, options.cutoff || 0);
                return newRecord;
            });
        }

        /**
         * Inject new cache to the system
         * @param {Object} options
         * @param {OpenSeadragon.Tile} options.tile - Reference tile. All tiles sharing original data will be affected.
         * @param {OpenSeadragon.CacheRecord} options.cache - Cache that will be injected.
         * @param {String} options.targetKey - The target cache key to inhabit. Can replace existing cache.
         * @param {Boolean} options.setAsMainCache - If true, tiles main cache gets updated to consumerKey.
         *   Otherwise, if consumerKey==tile.cacheKey the cache is set as main too.
         * @param {Boolean} options.tileAllowNotLoaded - if true, tile that is not loaded is also processed,
         *   this is internal parameter used in tile-loaded completion routine, as we need to prepare tile but
         *   it is not yet loaded and cannot be marked as so (otherwise the system would think it is ready)
         * @return {Boolean} true if the cache was installed, false if it was refused - the caller keeps
         *   ownership of a refused cache and is responsible for destroying it
         * @private
         */
        injectCache(options) {
            const targetKey = options.targetKey,
                tile = options.tile;
            if (!options.tileAllowNotLoaded && !tile.loaded && !tile.loading) {
                $.console.warn("Attempt to inject cache on tile in invalid state: this is probably a bug!");
                return false;
            }
            const consumer = this._cachesLoaded[targetKey];
            if (consumer) {
                // We need to avoid async execution here: replace consumer instead of overwriting the data.
                const iterateTiles = [...consumer._tiles];  // unloadCacheForTile() will modify the array, use a copy
                for (const tile of iterateTiles) {
                    this.unloadCacheForTile(tile, targetKey, true, false);
                }
            }
            if (this._cachesLoaded[targetKey]) {
                $.console.error("The inject routine should've freed cache!");
            }

            const cache = options.cache;
            // A zombie may still hold the previous data under this key; it is superseded by what we
            // are about to install, and keeping it would leave two records competing for one key.
            this._discardZombie(targetKey);
            // The unload above already decremented for the consumer it removed, so the replacement has
            // to be counted here. Guarded, so that the error path above cannot count the same key twice.
            if (!this._cachesLoaded[targetKey]) {
                this._cachesLoadedCount++;
            }
            this._cachesLoaded[targetKey] = cache;
            cache._ownerTileCache = this;
            cache.cacheKey = targetKey;

            // Update cache: add the new cache, we must add since we removed above with unloadCacheForTile()
            for (const t of tile.getCache(tile.originalCacheKey)._tiles) {  // grab all cache-equal tiles
                t.setCache(targetKey, cache, options.setAsMainCache, false);
            }
            return true;
        }

        /**
         * Replace cache (and update tile references) by another cache
         * @param {Object} options
         * @param {OpenSeadragon.Tile} options.tile - The tile to own ot add record for the cache.
         * @param {String} options.victimKey - Cache that will be erased. In fact, the victim _replaces_ consumer,
         *   inheriting its tiles and key.
         * @param {String} options.consumerKey - The cache that consumes the victim. In fact, it gets destroyed and
         *   replaced by victim, which inherits all its metadata.
         * @param {Boolean} options.setAsMainCache - If true, tiles main cache gets updated to consumerKey.
         *   Otherwise, if consumerKey==tile.cacheKey the cache is set as main too.
         * @param {Boolean} options.tileAllowNotLoaded - if true, tile that is not loaded is also processed,
         *   this is internal parameter used in tile-loaded completion routine, as we need to prepare tile but
         *   it is not yet loaded and cannot be marked as so (otherwise the system would think it is ready)
         * @private
         */
        replaceCache(options) {
            const victimKey = options.victimKey,
                consumerKey = options.consumerKey,
                victim = this._cachesLoaded[victimKey],
                tile = options.tile;
            if (!victim || (!options.tileAllowNotLoaded && !tile.loaded && !tile.loading)) {
                $.console.warn("Attempt to consume cache on tile in invalid state: this is probably a bug!");
                return;
            }
            const consumer = this._cachesLoaded[consumerKey];
            if (consumer) {
                // We need to avoid async execution here: replace consumer instead of overwriting the data.
                const iterateTiles = [...consumer._tiles];  // unloadCacheForTile() will modify the array, use a copy
                for (const tile of iterateTiles) {
                    this.unloadCacheForTile(tile, consumerKey, true, false);
                }
            }
            if (this._cachesLoaded[consumerKey]) {
                $.console.error("The consume routine should've freed cache!");
            }
            // Just swap victim to become new consumer
            const resultCache = this.renameCache({
                oldCacheKey: victimKey,
                newCacheKey: consumerKey
            });

            if (resultCache) {
                // Only one cache got working item, other caches were idle: update cache: add the new cache
                // we must add since we removed above with unloadCacheForTile()
                for (const t of tile.getCache(tile.originalCacheKey)._tiles) {  // grab all cache-equal tiles
                    t.setCache(consumerKey, resultCache, options.setAsMainCache, false);
                }
            }
        }

        /**
         * This method ensures other tiles are restored if one of the tiles
         * was requested restore().
         * @param tile
         * @param originalCache
         * @param freeIfUnused if true, zombie is not created
         * @private
         */
        restoreTilesThatShareOriginalCache(tile, originalCache, freeIfUnused) {
            for (const t of originalCache._tiles) {
                if (t.cacheKey !== t.originalCacheKey) {
                    this.unloadCacheForTile(t, t.cacheKey, freeIfUnused, true);
                    delete t._caches[t.cacheKey];
                    t.cacheKey = t.originalCacheKey;
                }
            }
        }

        /**
         * Mark the start of a viewer update pass. Every tile the pass reaches is touched at or after this
         * time, which is what lets an eviction tell a tile still in view from one the view has left.
         * @private
         * @param {Number} time
         */
        noteUpdatePass(time) {
            this._updatePassStart = time;
        }

        /**
         * The current item limit; above maxImageCacheCount when the cache has grown, see imageCacheAutoGrow.
         * @returns {Number}
         */
        getMaxCacheItemCount() {
            return this._maxCacheItemCount;
        }

        /**
         * Thrash detection. Eviction takes the least recently touched tile, so if even that one was touched by
         * the latest update pass, every tile in the cache is in view: the view needs more tiles than the cache
         * holds, and the evicted tile will be requested again. A few of these within a short window (a zoom
         * briefly shows two levels) are tolerated; past that the cache grows, up to a fixed multiple of
         * maxImageCacheCount, and once it cannot grow further a warning says so.
         * @private
         * @param {OpenSeadragon.Tile} evicted
         */
        _noteEviction(evicted) {
            if (!this._updatePassStart || !(evicted.lastTouchTime >= this._updatePassStart)) {
                return;
            }
            const now = $.now();
            if (now - this._thrashWindowStart > THRASH_WINDOW_MS) {
                this._thrashWindowStart = now;
                this._thrashCount = 0;
            }
            if (++this._thrashCount < THRASH_EVICTIONS) {
                return;
            }
            this._thrashWindowStart = now;
            this._thrashCount = 0;

            const ceiling = this._autoGrow ? this._baseCacheItemCount * AUTO_GROW_CEILING : this._baseCacheItemCount;
            if (this._maxCacheItemCount < ceiling) {
                this._maxCacheItemCount = Math.min(ceiling, Math.ceil(this._maxCacheItemCount * AUTO_GROW_STEP));
            } else if (!this._thrashWarned) {
                this._thrashWarned = true;
                $.console.warn('[TileCache] The view needs more tiles than the cache holds (' +
                    this._maxCacheItemCount + '), so tiles are evicted while still visible and downloaded again. ' +
                    'Raise maxImageCacheCount' + (this._autoGrow ? '.' : ' or enable imageCacheAutoGrow.'));
            }
        }

        _freeOldRecordRoutine(theTile, cutoff) {
            let insertionIndex = this._tilesLoaded.length,
                worstTileIndex = -1;

            // Note that just because we're unloading a tile doesn't necessarily mean
            // we're unloading its cache records. With repeated calls it should sort itself out, though.
            if (this._cachesLoadedCount + this._zombiesLoadedCount > this._maxCacheItemCount) {
                //prefer zombie deletion, faster, better
                if (this._zombiesLoadedCount > 0) {
                    for (const zombie in this._zombiesLoaded) {
                        this._zombiesLoaded[zombie].destroy();
                        delete this._zombiesLoaded[zombie];
                        this._zombiesLoadedCount--;
                        break;
                    }
                } else {
                    let worstTile = null;
                    let prevTile, worstTime, worstLevel, prevTime, prevLevel;

                    for (let i = this._tilesLoaded.length - 1; i >= 0; i--) {
                        prevTile = this._tilesLoaded[i];

                        if (prevTile.level <= cutoff ||
                            prevTile.beingDrawn ||
                            prevTile.loading ||
                            prevTile.processing) {
                            continue;
                        }
                        if (!worstTile) {
                            worstTile = prevTile;
                            worstTileIndex = i;
                            continue;
                        }

                        prevTime = prevTile.lastTouchTime;
                        worstTime = worstTile.lastTouchTime;
                        prevLevel = prevTile.level;
                        worstLevel = worstTile.level;

                        if (prevTime < worstTime ||
                            (prevTime === worstTime && prevLevel > worstLevel)) {
                            worstTile = prevTile;
                            worstTileIndex = i;
                        }
                    }

                    if (worstTile && worstTileIndex >= 0) {
                        this._noteEviction(worstTile);
                        this._unloadTile(worstTile, true);
                        insertionIndex = worstTileIndex;
                    }
                }
            }

            if (theTile.getCacheSize() === 0) {
                this._tilesLoaded[insertionIndex] = theTile;
            } else if (worstTileIndex >= 0) {
                //tile is already recorded, do not add tile, but remove the tile at insertion index
                this._tilesLoaded.splice(insertionIndex, 1);
            }
        }

        _handleBrokenCacheRecord(cache) {
            if (!cache) {
                return;
            }

            const key = cache.cacheKey;

            if (key && this._cachesLoaded[key] === cache) {
                delete this._cachesLoaded[key];
                this._cachesLoadedCount--;
            }
            if (key && this._zombiesLoaded[key] === cache) {
                delete this._zombiesLoaded[key];
                this._zombiesLoadedCount--;
            }

            const tiles = cache._tiles ? [...cache._tiles] : [];
            for (const tile of tiles) {
                const isMainCache = tile.getCache && tile.getCache() === cache;
                const isOriginalCache = key && tile.originalCacheKey === key;

                if (isMainCache || isOriginalCache) {
                    tile.exists = false; // prevents the tile from loading (TODO: consider ability to revive!)
                    tile.unload(true);
                } else {
                    if (tile.removeCache && key) {
                        tile.removeCache(key);
                    }
                    cache.removeTile(tile);
                }
            }

            cache._promise = $.Promise.resolve(undefined);
            cache._tiles = [];
            cache._tRef = null;
            cache._ownerTileCache = null;
        }

        /**
         * Clears all tiles associated with the specified tiledImage.
         * @param {OpenSeadragon.TiledImage} tiledImage
         */
        clearTilesFor(tiledImage) {
            $.console.assert(tiledImage, '[TileCache.clearTilesFor] tiledImage is required');
            let tile;

            let cacheOverflows = this._cachesLoadedCount + this._zombiesLoadedCount > this._maxCacheItemCount;
            if (tiledImage._zombieCache && cacheOverflows && this._zombiesLoadedCount > 0) {
                //prefer newer (fresh ;) zombies
                for (const zombie in this._zombiesLoaded) {
                    this._zombiesLoaded[zombie].destroy();
                    delete this._zombiesLoaded[zombie];
                }
                this._zombiesLoadedCount = 0;
                cacheOverflows = this._cachesLoadedCount > this._maxCacheItemCount;
            }
            for (let i = this._tilesLoaded.length - 1; i >= 0; i--) {
                tile = this._tilesLoaded[i];

                if (tile.tiledImage === tiledImage) {
                    if (!tile.loaded) {
                        //iterates from the array end, safe to remove
                        this._tilesLoaded.splice(i, 1);
                    } else if (tile.tiledImage === tiledImage) {
                        this._unloadTile(tile, !tiledImage._zombieCache || cacheOverflows, i);
                    }
                }
            }
        }

        /**
         * Delete all data in the cache
         * @param {boolean} withZombies
         */
        clear(withZombies = true) {
            for (const zombie in this._zombiesLoaded) {
                this._zombiesLoaded[zombie].destroy();
            }
            // _tilesLoaded is a real array: for..in would hand out index strings instead of tiles, and
            // every tile would be skipped without unloading a single cache.
            for (const tile of this._tilesLoaded) {
                this._unloadTile(tile, true);
            }
            // Records holding no tiles are not reachable through the loop above, and dropping the map
            // without destroying them would strand their data - canvases, bitmaps, GPU textures.
            for (const key in this._cachesLoaded) {
                this._cachesLoaded[key].destroy();
            }
            this._tilesLoaded = [];
            this._zombiesLoaded = [];
            this._zombiesLoadedCount = 0;
            this._cachesLoaded = [];
            this._cachesLoadedCount = 0;
        }

        /**
         * Clean up internal drawer data for a given drawer
         * @param {OpenSeadragon.DrawerBase} drawer
         */
        clearDrawerInternalCache(drawer) {
            const drawerId = drawer.getId();
            for (const key in this._zombiesLoaded) {
                const zombie = this._zombiesLoaded[key];
                if (zombie) {
                    zombie.destroyInternalCache(drawerId);
                }
            }
            for (const key in this._cachesLoaded) {
                const cache = this._cachesLoaded[key];
                if (cache) {
                    cache.destroyInternalCache(drawerId);
                }
            }
        }

        /**
         * Returns reference to all tiles loaded by a particular
         * tiled image item
         * @param {OpenSeadragon.TiledImage|null} tiledImage if null, gets all tiles, else filters out tiles
         *   that belong to a specific image
         */
        getLoadedTilesFor(tiledImage) {
            if (!tiledImage) {
                return [...this._tilesLoaded];
            }
            return this._tilesLoaded.filter(tile => tile.tiledImage === tiledImage);
        }

        /**
         * Get cache record (might be a unattached record, i.e. a zombie)
         * @param cacheKey
         * @returns {OpenSeadragon.CacheRecord|undefined}
         */
        getCacheRecord(cacheKey) {
            $.console.assert(cacheKey, '[TileCache.getCacheRecord] cacheKey is required');
            return this._cachesLoaded[cacheKey] || this._zombiesLoaded[cacheKey];
        }

        /**
         * Release a zombie parked under a key that a live record is about to take over. Leaving it
         * behind leaks the record, and makes two entries compete for a single key.
         * @param {string} key
         * @private
         */
        _discardZombie(key) {
            const zombie = this._zombiesLoaded[key];
            if (zombie) {
                delete this._zombiesLoaded[key];
                this._zombiesLoadedCount--;
                zombie.destroy();
            }
        }

        /**
         * Delete cache safely from the system if it is not needed
         * @param {OpenSeadragon.CacheRecord} cache
         */
        safeUnloadCache(cache) {
            if (cache && !cache._destroyed && cache.getTileCount() < 1) {
                for (const i in this._zombiesLoaded) {
                    const c = this._zombiesLoaded[i];
                    if (c === cache) {
                        delete this._zombiesLoaded[i];
                        this._zombiesLoadedCount--;
                        c.destroy();
                        return;
                    }
                }
                $.console.error("Attempt to delete an orphan cache that is not in zombie list: this could be a bug!", cache);
                cache.destroy();
            }
        }

        /**
         * Delete cache record for a given til
         * @param {OpenSeadragon.Tile} tile
         * @param {string} key cache key
         * @param {boolean} destroy if true, empty cache is destroyed, else left as a zombie
         * @param {boolean} okIfNotExists sometimes we call destruction just to make sure, if true do not report as error
         * @private
         */
        unloadCacheForTile(tile, key, destroy, okIfNotExists) {
            const cacheRecord = this._cachesLoaded[key];
            //unload record only if relevant - the tile exists in the record
            if (cacheRecord) {
                if (cacheRecord.removeTile(tile)) {
                    if (!cacheRecord.getTileCount()) {
                        if (destroy) {
                            // #1 tile marked as destroyed (e.g. too much cached tiles or not a zombie)
                            cacheRecord.destroy();
                        } else {
                            // #2 Tile is a zombie. Do not delete record, reuse.
                            // Count only a genuinely new entry, and never silently drop a zombie
                            // already parked here - that would leak it and inflate the counter.
                            const previous = this._zombiesLoaded[key];
                            if (previous !== cacheRecord) {
                                if (previous) {
                                    previous.destroy();
                                } else {
                                    this._zombiesLoadedCount++;
                                }
                                this._zombiesLoaded[key] = cacheRecord;
                            }
                        }
                        // Either way clear cache
                        delete this._cachesLoaded[key];
                        this._cachesLoadedCount--;
                    }
                    return true;
                }
                $.console.error("[TileCache.unloadCacheForTile] System tried to delete tile from cache it " +
                    "does not belong to! This could mean a bug in the cache system.");
                return false;
            }
            if (!okIfNotExists) {
                $.console.warn("[TileCache.unloadCacheForTile] Attempting to delete missing cache!");
            }
            return false;
        }

        /**
         * Unload tile: this will free the tile data and mark the tile as unloaded.
         * @param {OpenSeadragon.Tile} tile
         * @param {boolean} destroy if set to true, tile data is not preserved as zombies but deleted immediatelly
         */
        unloadTile(tile, destroy = false) {
            if (!tile.loaded) {
                $.console.warn("Attempt to unload already unloaded tile.");
                return;
            }
            const index = this._tilesLoaded.findIndex(x => x === tile);
            this._unloadTile(tile, destroy, index);
        }

        /**
         * @param {OpenSeadragon.Tile} tile tile to unload
         * @param {boolean} destroy destroy tile cache if the cache tile counts falls to zero
         * @param {Number} [deleteAtIndex=undefined] index to remove the tile record at, will not remove from _tilesLoaded if not set
         * @private
         */
        _unloadTile(tile, destroy, deleteAtIndex = undefined) {
            $.console.assert(tile, '[TileCache._unloadTile] tile is required');

            for (const key in tile._caches) {
                //we are 'ok' to remove tile caches here since we later call destroy on tile, otherwise
                //tile has count of its cache size --> would be inconsistent
                this.unloadCacheForTile(tile, key, destroy, false);
            }
            //delete also the tile record
            if (deleteAtIndex !== undefined) {
                this._tilesLoaded.splice(deleteAtIndex, 1);
            }

            // Possible error: it can happen that unloaded tile gets to this stage. Should it even be allowed to happen?
            if (!tile.loaded) {
                return;
            }

            const tiledImage = tile.tiledImage;
            tile._unload();

            /**
             * Triggered when a tile has just been unloaded from memory.
             @@ -255,12 +668,15 @@ $.TileCache.prototype = {
             * @type {object}
             * @property {OpenSeadragon.TiledImage} tiledImage - The tiled image of the unloaded tile.
             * @property {OpenSeadragon.Tile} tile - The tile which has been unloaded.
             * @property {boolean} destroyed - False if the tile data was kept in the system.
             */
            tiledImage.viewer.raiseEvent("tile-unloaded", {
                tile: tile,
                tiledImage: tiledImage,
                destroyed: destroy
            });
        }
    };

}(OpenSeadragon));
