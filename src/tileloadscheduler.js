/*
 * OpenSeadragon - TileLoadScheduler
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
 * A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 * OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 * LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 * DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

(function( $ ){

// Concurrent requests per origin, by wire protocol.
const BASE_LIMITS = {
    'http/1.1': 6,
    'http/1.0': 6,
    h2: 24,
    h2c: 24,
    h3: 24
};
// An https:// origin whose protocol could not be detected; usually HTTP/2 or later.
const UNKNOWN_HTTPS_LIMIT = 16;
const FALLBACK_LIMIT = 6;
// Shared budget for tiles without a real origin (data: URLs, blobs, custom loaders).
const FALLBACK_ORIGIN = '*';
// Resource entries without a protocol (no Timing-Allow-Origin) before detection gives up on an origin.
const MAX_PROTOCOL_PROBES = 10;

// tileLoadBudget: 'adaptive' controller, see noteFinish() and _adjustBudget().
const ADAPTIVE = {
    MIN_BUDGET: 2,
    CEILING_UNKNOWN: 24,
    STEP: 0.25,
    QUEUE_TOLERANCE: 0.15,
    MIN_ROUND: 6,
    MIN_BAND_SAMPLES: 2,
    GROW_BAND_SAMPLES: 4,
    GROW_ROUNDS: 2,
    STALE_ROUNDS: 6,
    HOLD_ROUNDS: 4
};

const DEFAULT_LATENCY_MS = 150;
const LATENCY_SMOOTHING = 0.2;
// Longer waits (suspended tab, clock jump) are not latency samples.
const MAX_LATENCY_SAMPLE_MS = 60000;

// A failed tile (exists === false) is retried only by the ImageLoader retry queue.
function isWanted(tile) {
    return !!tile && tile.exists !== false && !tile.loaded && !tile.loading;
}

const PROTOCOL_ALIASES = {
    'http/2': 'h2',
    http2: 'h2',
    'http/3': 'h3',
    http3: 'h3',
    'http1.1': 'http/1.1',
    'http/1': 'http/1.1'
};

/**
 * @class TileLoadScheduler
 * @memberof OpenSeadragon
 * @private
 * @classdesc Page-wide, per-origin limit on tile downloads in flight. Each registered TiledImage publishes a
 * ranked wish list per frame; the scheduler dispatches from them round-robin as request completions free slots.
 */
$.TileLoadScheduler = function() {
    this._origins = new Map();
    this._images = [];
    this._cursor = 0;
    this._pumping = false;
    this._observer = null;
    this._observing = false;
};

/** @lends OpenSeadragon.TileLoadScheduler.prototype */
$.TileLoadScheduler.prototype = {

    /**
     * Normalize an ALPN id or a common spelling of a protocol.
     * @private
     * @param {String|Boolean} protocol
     * @returns {String|null} a key of BASE_LIMITS, or null if unrecognized
     */
    normalizeProtocol: function(protocol) {
        if (!protocol || protocol === true || protocol === 'auto') {
            return null;
        }
        const key = String(protocol).toLowerCase();
        const aliased = PROTOCOL_ALIASES[key] || key;
        return BASE_LIMITS[aliased] ? aliased : null;
    },

    /**
     * The origin a URL belongs to, for budgeting purposes.
     * @private
     * @param {String} url
     * @returns {String}
     */
    originOf: function(url) {
        if (!url || typeof url !== 'string') {
            return FALLBACK_ORIGIN;
        }
        try {
            // eslint-disable-next-line compat/compat
            const origin = new URL(url, window.location.href).origin;
            // Opaque origins stringify to "null".
            return (!origin || origin === 'null') ? FALLBACK_ORIGIN : origin;
        } catch (e) {
            return FALLBACK_ORIGIN;
        }
    },

    /**
     * Register a tiled image that wants scheduled loading.
     * @private
     * @param {OpenSeadragon.TiledImage} tiledImage
     */
    register: function(tiledImage) {
        if (this._images.indexOf(tiledImage) === -1) {
            this._images.push(tiledImage);
            this._invalidateLimits();
        }
    },

    /**
     * Stop scheduling for a tiled image; required on destroy, or the page-wide scheduler keeps it alive.
     * @private
     * @param {OpenSeadragon.TiledImage} tiledImage
     */
    unregister: function(tiledImage) {
        const index = this._images.indexOf(tiledImage);
        if (index > -1) {
            this._images.splice(index, 1);
            if (this._cursor > index) {
                this._cursor--;
            }
            this._invalidateLimits();
        }
    },

    /**
     * Record which origin an image's tiles come from, learned from its first dispatched tile.
     * @private
     * @param {OpenSeadragon.TiledImage} tiledImage
     * @param {String} url of the tile being dispatched
     */
    assignOrigin: function(tiledImage, url) {
        tiledImage._schedulerOrigin = this.originOf(url);
        this._invalidateLimit(FALLBACK_ORIGIN);
        this._invalidateLimit(tiledImage._schedulerOrigin);
        if (this._needsDetection()) {
            this._startObserving();
        }
    },

    /**
     * @private
     * @returns {Boolean} whether any image is currently using the scheduler
     */
    isEnabled: function() {
        return this._images.length > 0;
    },

    /**
     * Book a slot on an origin, at dispatch (queued and batched jobs count too).
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number} requests in flight on the origin, this one included; pass it to noteFinish()
     */
    noteStart: function(origin) {
        const record = this._recordFor(origin);
        return ++record.inFlight;
    },

    /**
     * Release a slot on an origin and, for a request that completed, feed its wait to the budget controller.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @param {Number} [waitMs] milliseconds from dispatch to delivery; omitted for aborted or failed requests
     * @param {Number} [concurrency] what noteStart() returned for this request
     */
    noteFinish: function(origin, waitMs, concurrency) {
        const record = this._recordFor(origin);
        record.inFlight = Math.max(0, record.inFlight - 1);
        if (typeof waitMs !== 'number' || !(waitMs >= 0)) {
            return;
        }
        if (waitMs <= MAX_LATENCY_SAMPLE_MS) {
            record.latency = record.latency ?
                record.latency + LATENCY_SMOOTHING * (waitMs - record.latency) : waitMs;
        }
        if (!this._isAdaptive(origin)) {
            return;
        }

        const budget = this.budgetFor(origin);
        if (!(concurrency > Math.ceil(budget / 2))) {
            record.lowSum += waitMs;
            record.lowCount++;
        } else {
            record.highSum += waitMs;
            record.highCount++;
        }
        const roundLength = Math.max(budget, ADAPTIVE.MIN_ROUND);
        record.roundCount++;
        const samples = Math.min(record.lowCount, record.highCount);
        if (record.roundCount >= roundLength && samples >= ADAPTIVE.MIN_BAND_SAMPLES) {
            this._adjustBudget(origin, record, samples);
        } else if (record.roundCount >= ADAPTIVE.STALE_ROUNDS * roundLength) {
            this._resetRound(record);
        }
    },

    /**
     * Book a slot for a tile source's info request, which shares the browser's connection pool with tiles.
     * Not gated, and its wait is not a latency sample.
     * @private
     * @param {String} url of the info request
     * @param {Number} [maxHoldMs] release the slot after this long if the tile source never reports back
     * @returns {Function} releases the slot; safe to call more than once
     */
    bookInfoRequest: function(url, maxHoldMs) {
        const origin = this.originOf(url);
        this.noteStart(origin);
        const _this = this;
        let booked = true;
        let timer = null;
        const release = function() {
            if (!booked) {
                return;
            }
            booked = false;
            clearTimeout(timer);
            _this.noteFinish(origin);
            _this.pump();
        };
        timer = setTimeout(release, maxHoldMs || $.DEFAULT_SETTINGS.timeout);
        return release;
    },

    // private
    _resetRound: function(record) {
        record.lowSum = record.highSum = 0;
        record.lowCount = record.highCount = 0;
        record.roundCount = 0;
        record.saturated = false;
    },

    // private
    _adjustBudget: function(origin, record, samples) {
        const ceiling = this.limitFor(origin);
        const budget = this.budgetFor(origin);
        const low = record.lowSum / record.lowCount;
        const high = record.highSum / record.highCount;
        const tolerance = 1 + ADAPTIVE.QUEUE_TOLERANCE * Math.sqrt(ADAPTIVE.GROW_BAND_SAMPLES / samples);

        if (high > low * tolerance) {
            // Requests dispatched into a fuller pipeline waited longer: they are queueing.
            this._resetRound(record);
            record.budget = Math.max(ADAPTIVE.MIN_BUDGET, Math.round(budget * (1 - ADAPTIVE.STEP)));
            record.hold = ADAPTIVE.HOLD_ROUNDS;
            record.flatRounds = 0;
            return;
        }
        if (samples < ADAPTIVE.GROW_BAND_SAMPLES) {
            return;
        }

        const saturated = record.saturated;
        this._resetRound(record);
        if (record.hold > 0) {
            record.hold--;
        }
        if (++record.flatRounds >= ADAPTIVE.GROW_ROUNDS && saturated && budget < ceiling && record.hold === 0) {
            record.budget = Math.min(ceiling, budget + Math.max(1, Math.round(budget * ADAPTIVE.STEP)));
            record.flatRounds = 0;
        }
    },

    /**
     * Record the wire protocol observed for an origin.
     * @private
     * @param {String} origin
     * @param {String} protocol
     */
    noteProtocol: function(origin, protocol) {
        const normalized = this.normalizeProtocol(protocol);
        if (normalized) {
            const record = this._recordFor(origin);
            record.protocol = normalized;
            record.limit = 0;
            record.budget = 0;
            this._resetRound(record);
            record.hold = 0;
            record.flatRounds = 0;
            if (this._observing && !this._needsDetection()) {
                this._stopObserving();
            }
        }
    },

    /**
     * The most requests this origin may carry: its protocol limit, capped by imageLoaderLimit. Cached on the
     * origin until registration, origin discovery or protocol detection invalidates it.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number}
     */
    limitFor: function(origin) {
        origin = origin || FALLBACK_ORIGIN;
        const record = this._recordFor(origin);
        if (record.limit) {
            return record.limit;
        }

        const images = this._images.filter(image => (image._schedulerOrigin || FALLBACK_ORIGIN) === origin);
        // Adaptive only if every image on the origin asks for it.
        const adaptive = images.length > 0 && images.every(image => image.tileLoadBudget === 'adaptive');
        if (adaptive !== record.adaptive) {
            record.adaptive = adaptive;
            record.budget = 0;
            this._resetRound(record);
            record.hold = 0;
            record.flatRounds = 0;
        }

        let limit = Infinity;
        let start = Infinity;
        for (const image of images) {
            // The most conservative image wins; adaptive mode may grow past a guessed protocol's limit.
            const protocol = this._protocolFor(image, origin, record);
            const known = protocol ? BASE_LIMITS[protocol] : UNKNOWN_HTTPS_LIMIT;
            limit = Math.min(limit, protocol || !record.adaptive ? known : ADAPTIVE.CEILING_UNKNOWN);
            start = Math.min(start, known);
            const jobLimit = image._imageLoader && image._imageLoader.jobLimit;
            if (jobLimit) {
                limit = Math.min(limit, jobLimit);
                start = Math.min(start, jobLimit);
            }
        }
        record.limit = limit === Infinity ? FALLBACK_LIMIT : limit;
        record.start = start === Infinity ? FALLBACK_LIMIT : start;
        return record.limit;
    },

    /**
     * How many requests this origin should carry now: limitFor(), or the adaptive budget below it.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number}
     */
    budgetFor: function(origin) {
        const ceiling = this.limitFor(origin);
        const record = this._recordFor(origin);
        if (!record.adaptive) {
            return ceiling;
        }
        if (!record.budget) {
            record.budget = record.start;
        }
        return Math.min(record.budget, ceiling);
    },

    /**
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number} requests currently booked against the origin
     */
    inFlightFor: function(origin) {
        return this._recordFor(origin).inFlight;
    },

    /**
     * How long a tile requested now is expected to take to arrive.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number} milliseconds
     */
    latencyFor: function(origin) {
        return this._recordFor(origin).latency || DEFAULT_LATENCY_MS;
    },

    /**
     * Destination tiles still to be delivered across every image on the origin. An image that has not
     * planned the animation yet is assumed to need as much as the asking image.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @param {OpenSeadragon.TiledImage} [self] the asking image
     * @param {Number} [ownDemand=0] what the asking image counted this frame
     * @returns {Number}
     */
    destinationDemandFor: function(origin, self, ownDemand) {
        origin = origin || null;
        ownDemand = ownDemand || 0;
        let demand = self ? ownDemand : 0;
        for (let i = 0; i < this._images.length; i++) {
            const image = this._images[i];
            if (image === self || (image._schedulerOrigin || null) !== origin) {
                continue;
            }
            demand += image._destinationKnown ? (image._destinationPending || 0) : ownDemand;
        }
        return demand;
    },

    /**
     * Dispatch as many wanted tiles as the origins have room for, one per image in turn.
     */
    pump: function() {
        // A synchronous completion pumps again; the outer sweep already covers it.
        if (this._pumping) {
            return;
        }
        this._pumping = true;

        const images = this._images;
        let dispatched;
        try {
            // Images can be unregistered from a load callback during a sweep.
            do {
                dispatched = false;
                const count = images.length;
                const start = this._cursor;
                let next = start;
                for (let i = 0; i < count && images.length; i++) {
                    const index = (start + i) % images.length;
                    const image = images[index];
                    if (image && this._dispatchOne(image)) {
                        dispatched = true;
                        next = index + 1;
                    }
                }
                // Resume after the last image served, so images beyond the budget are not starved.
                if (images.length) {
                    this._cursor = next % images.length;
                }
            } while (dispatched && images.length);
        } finally {
            this._pumping = false;
        }
    },

    // private
    _dispatchOne: function(image) {
        const wishList = image._wishList;
        // The list is read from image._wishListHead on: it can outlive a frame, so it is not shifted (O(n)).
        if (!wishList || (image._wishListHead || 0) >= wishList.length) {
            return false;
        }

        if (image._schedulerOrigin === null) {
            // Learn the origin before checking its budget, not after dispatching against the shared one.
            const head = this._firstWanted(wishList, image._wishListHead || 0);
            if (!head) {
                return false;
            }
            this.assignOrigin(image, head.getUrl());
        }

        const record = this._recordFor(image._schedulerOrigin);
        if (record.inFlight >= this.budgetFor(image._schedulerOrigin)) {
            record.saturated = true;
            return false;
        }

        let head = image._wishListHead || 0;
        while (head < wishList.length) {
            const tile = wishList[head++];
            if (isWanted(tile)) {
                image._wishListHead = head;
                image._loadTile(tile, image._wishListTime);
                return true;
            }
        }
        image._wishListHead = head;
        return false;
    },

    // private
    _firstWanted: function(wishList, start) {
        for (let i = start || 0; i < wishList.length; i++) {
            if (isWanted(wishList[i])) {
                return wishList[i];
            }
        }
        return null;
    },

    // private
    // Stated, else http:// implies HTTP/1.1 (h2/h3 need TLS), else detected; null if unknown.
    _protocolFor: function(image, origin, record) {
        return this.normalizeProtocol(image.serverProtocol) ||
            (this._isPlainHttp(origin) ? 'http/1.1' : null) ||
            record.protocol;
    },

    // private
    _isPlainHttp: function(origin) {
        return typeof origin === 'string' && origin.indexOf('http:') === 0;
    },

    // private
    _isAdaptive: function(origin) {
        this.limitFor(origin);
        return this._recordFor(origin).adaptive;
    },

    // private
    _recordFor: function(origin) {
        origin = origin || FALLBACK_ORIGIN;
        let record = this._origins.get(origin);
        if (!record) {
            record = {
                inFlight: 0,
                protocol: null,
                probes: 0,
                // cached limitFor() results; limit 0 means stale
                limit: 0,
                start: 0,
                adaptive: false,
                budget: 0,
                lowSum: 0,
                lowCount: 0,
                highSum: 0,
                highCount: 0,
                roundCount: 0,
                saturated: false,
                hold: 0,
                flatRounds: 0,
                latency: 0
            };
            this._origins.set(origin, record);
        }
        return record;
    },

    // private
    _invalidateLimit: function(origin) {
        const record = this._origins.get(origin || FALLBACK_ORIGIN);
        if (record) {
            record.limit = 0;
        }
    },

    // private
    _invalidateLimits: function() {
        for (const record of this._origins.values()) {
            record.limit = 0;
        }
    },

    // private
    // Resource timing is observed only while some origin's protocol is still undetected.
    _needsDetection: function() {
        for (const image of this._images) {
            const origin = image._schedulerOrigin;
            if (!origin || origin === FALLBACK_ORIGIN || this._isPlainHttp(origin) ||
                this.normalizeProtocol(image.serverProtocol)) {
                continue;
            }
            const record = this._origins.get(origin);
            if (!record || (record.protocol === null && record.probes < MAX_PROTOCOL_PROBES)) {
                return true;
            }
        }
        return false;
    },

    // private
    _startObserving: function() {
        if (this._observing) {
            return;
        }
        if (typeof PerformanceObserver === 'undefined') {
            $.console.warn('PerformanceObserver not available, tile loading concurrency will use the ' +
                'https:// guess. Set the serverProtocol option explicitly.');
            return;
        }

        const _this = this;
        try {
            const observer = new PerformanceObserver(function(list) {
                for (const entry of list.getEntries()) {
                    const origin = _this.originOf(entry.name);
                    const record = _this._origins.get(origin);
                    if (!record) {
                        continue;
                    }
                    // Empty for cross-origin responses without Timing-Allow-Origin.
                    if (entry.nextHopProtocol) {
                        _this.noteProtocol(origin, entry.nextHopProtocol);
                    } else {
                        record.probes++;
                    }
                }
                if (_this._observing && !_this._needsDetection()) {
                    _this._stopObserving();
                }
            });
            observer.observe({ type: 'resource', buffered: true });
            this._observer = observer;
            this._observing = true;
        } catch (e) {
            $.console.warn('Could not observe resource timing, tile loading concurrency will use the ' +
                'https:// guess. Set the serverProtocol option explicitly.', e);
        }
    },

    // private
    _stopObserving: function() {
        if (this._observer) {
            this._observer.disconnect();
            this._observer = null;
        }
        this._observing = false;
    },

    /**
     * Drop all state. Intended for tests.
     */
    reset: function() {
        this._origins.clear();
        this._images.length = 0;
        this._cursor = 0;
        this._pumping = false;
        this._stopObserving();
    }
};

/**
 * The page-wide tile load scheduler.
 * @private
 * @member {OpenSeadragon.TileLoadScheduler} tileLoadScheduler
 * @memberof OpenSeadragon
 */
$.tileLoadScheduler = new $.TileLoadScheduler();

}( OpenSeadragon ));
