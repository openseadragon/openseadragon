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

// Requests are bounded per origin, because that is what the browser and the server both bound: an HTTP/1.1
// origin gets about six connections, an HTTP/2 origin multiplexes over one and tolerates far more.
const BASE_LIMITS = {
    'http/1.1': 6,
    'http/1.0': 6,
    h2: 24,
    h2c: 24,
    h3: 24
};
// An https:// origin whose protocol could not be detected (most cross-origin tile servers omit
// Timing-Allow-Origin). HTTP/2 or later is the common case over TLS, and the two possible mistakes cost
// differently: too high on HTTP/1.1 parks some requests in the browser queue, too low on HTTP/2 slows loading.
const UNKNOWN_HTTPS_LIMIT = 16;
// Origins nobody uses yet, and the shared bucket below.
const FALLBACK_LIMIT = 6;
// Tiles that never yield an origin (data: URLs, blobs, custom loaders) all share one budget.
const FALLBACK_ORIGIN = '*';
// Resource timing entries seen from an origin without a protocol before detection gives up on it: a response
// without Timing-Allow-Origin reports none, and the header is a server setting, so later ones will not either.
const MAX_PROTOCOL_PROBES = 10;

// Only used with tileLoadBudget: 'adaptive'; the default 'fixed' mode uses the protocol limit as is.
//
// The per-origin budget adapts to the measured request wait, between MIN_BUDGET and a ceiling: the protocol
// limit when the protocol is known, CEILING_UNKNOWN when it is a guess, so an undetected origin can grow past
// UNKNOWN_HTTPS_LIMIT. The controller looks at one round of `budget` completions at a time and splits them by
// how many requests were in flight when each was dispatched. If the ones dispatched into a fuller pipeline
// waited longer by more than QUEUE_TOLERANCE, the pipeline is queueing somewhere and the budget shrinks by
// STEP; if they waited the same and every slot was in use, it grows by STEP.
//
// QUEUE_TOLERANCE holds at GROW_BAND_SAMPLES per band and is scaled up for fewer samples, down for more. A
// round can end once it holds at least `budget` completions (never fewer than MIN_ROUND) with at least
// MIN_BAND_SAMPLES in each band; growing takes GROW_BAND_SAMPLES per band and GROW_ROUNDS consecutive flat
// rounds. A round that cannot fill both bands within STALE_ROUNDS times its length is discarded. After a
// shrink, HOLD_ROUNDS rounds pass before growing.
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

// Request latency, as a moving average of the measured waits, tells the tile planner how far ahead of the
// animation it has to request: a tile asked for now arrives about one latency later. Until an origin has
// delivered anything, DEFAULT_LATENCY_MS stands in.
const DEFAULT_LATENCY_MS = 150;
const LATENCY_SMOOTHING = 0.2;
// A wait longer than this says nothing about the network (a suspended tab, a clock that jumped) and would
// make the planner believe it can never load ahead.
const MAX_LATENCY_SAMPLE_MS = 60000;

// Whether a wish list entry still needs loading: the list was built before the most recent completions
// landed, so a tile in it may already have been satisfied elsewhere. A tile that no longer exists (it
// failed, or its cache was dropped) is skipped too: a failed tile comes back only through the ImageLoader
// retry queue, which enforces tileRetryMax and tileRetryDelay.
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
 * @classdesc Decides how many tile downloads may be in flight, and which tiles they should be. Internal:
 * configured through the viewer's serverProtocol and tileLoadBudget options, not used directly.
 *
 * There is one instance for the whole page ({@link OpenSeadragon.tileLoadScheduler}), because the limit that
 * matters is per origin and several viewers on a page routinely share one tile server. Dispatch is driven by
 * request completion rather than by the frame loop, so download throughput follows network latency instead
 * of the client's frame rate.
 *
 * Each participating {@link OpenSeadragon.TiledImage} publishes a ranked wish list once per frame; the
 * scheduler round-robins over the images and takes the head of each list while the origin has capacity.
 * Because a wish list is rebuilt from scratch every frame, a tile that is no longer wanted simply stops
 * being offered - no queue has to be cleared to abandon it.
 *
 * How many requests an origin carries follows its protocol: about six for HTTP/1.1, which is all the browser
 * will open, considerably more for HTTP/2 and HTTP/3. The protocol is, in order: stated through the
 * serverProtocol option; HTTP/1.1 for an http:// origin, since browsers speak HTTP/2 and HTTP/3 only over
 * TLS; detected from resource timing; or, for an https:// origin that could not be detected, a moderate
 * guess in between.
 *
 * With tileLoadBudget: 'adaptive' (every image on the origin has to ask for it) the budget then adapts to
 * the wait each request actually sees, compared with how full the pipeline was when it was dispatched:
 * requests that wait longer for having been dispatched behind more others are queueing, and the budget
 * shrinks; requests that wait the same however many are ahead of them are not, and with every slot in use
 * the budget grows. The default 'fixed' mode keeps the protocol figure, which is easier to reason about.
 */
$.TileLoadScheduler = function() {
    // origin -> { inFlight, protocol, probes, limit }, see _recordFor()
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
     * Normalize a protocol identifier. Accepts the ALPN ids reported by the Performance API as well as the
     * friendlier spellings a developer is likely to write.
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
            // Falls through to the shared bucket below wherever URL or its origin is unavailable.
            // eslint-disable-next-line compat/compat
            const origin = new URL(url, window.location.href).origin;
            // Opaque origins (data:, blob: in some browsers) stringify to "null"; they are not a real
            // connection pool, so they go in the shared bucket.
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
     * Stop scheduling for a tiled image. Must be called when the image is destroyed, or the scheduler keeps
     * it - and everything it references - alive for the lifetime of the page.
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
     * Record which origin an image's tiles come from, learned from its first dispatched tile. This is also
     * the first moment protocol detection has anything to look for.
     * @private
     * @param {OpenSeadragon.TiledImage} tiledImage
     * @param {String} url of the tile being dispatched
     */
    assignOrigin: function(tiledImage, url) {
        tiledImage._schedulerOrigin = this.originOf(url);
        // The image leaves the shared bucket, so both budgets change.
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
     * Book a slot on an origin. Called when a request is dispatched, not when it reaches the wire: a job
     * waiting behind imageLoaderLimit, or staged for batching, is still work we have committed to.
     * @private
     * @param {String} [origin] falsey means the shared budget
     * @returns {Number} how many requests the origin carries now, this one included; hand it back to
     *   noteFinish() so the wait can be compared with the pipeline it was dispatched into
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
        // Dispatched into the emptier or the fuller half of the budget.
        if (!(concurrency > Math.ceil(budget / 2))) {
            record.lowSum += waitMs;
            record.lowCount++;
        } else {
            record.highSum += waitMs;
            record.highCount++;
        }
        // One decision per round, so a change gets a chance to show before the next.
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
     * Book a slot for a tile source's info request (a DZI descriptor, an info.json...). These go out before
     * any image exists to be scheduled, yet they take a connection from the same browser pool as the tiles:
     * left uncounted, tiles dispatched into a budget that looks free queue behind them in the browser and time
     * out. They are not gated - an image cannot request a tile before its info has arrived - and their waits
     * are not fed to the budget controller, since a descriptor says nothing about tile throughput.
     *
     * Booked on the tile source's lifecycle rather than in the transport, so it holds whether the info is
     * fetched by AJAX, JSONP or an overridden getImageInfo().
     * @private
     * @param {String} url of the info request
     * @param {Number} [maxHoldMs] release the slot after this long at the latest, in case the tile source
     *   never reports back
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
    // The budget controller, run whenever a round has enough samples to say something.
    _adjustBudget: function(origin, record, samples) {
        const ceiling = this.limitFor(origin);
        const budget = this.budgetFor(origin);
        const low = record.lowSum / record.lowCount;
        const high = record.highSum / record.highCount;
        const tolerance = 1 + ADAPTIVE.QUEUE_TOLERANCE * Math.sqrt(ADAPTIVE.GROW_BAND_SAMPLES / samples);

        if (high > low * tolerance) {
            // Requests dispatched behind more others waited longer: they were queueing - in the browser
            // past its connection limit, at the server, or on the link - and fewer in flight will not
            // slow anything down.
            this._resetRound(record);
            record.budget = Math.max(ADAPTIVE.MIN_BUDGET, Math.round(budget * (1 - ADAPTIVE.STEP)));
            record.hold = ADAPTIVE.HOLD_ROUNDS;
            record.flatRounds = 0;
            return;
        }
        if (samples < ADAPTIVE.GROW_BAND_SAMPLES) {
            // Flat, but on too little to build on: let the round run on.
            return;
        }

        const saturated = record.saturated;
        this._resetRound(record);
        if (record.hold > 0) {
            record.hold--;
        }
        if (++record.flatRounds >= ADAPTIVE.GROW_ROUNDS && saturated && budget < ceiling && record.hold === 0) {
            // Same wait however full the pipeline, round after round, and every slot was in use: the
            // origin takes more.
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
            // The table beats whatever the controller had reached; it starts over from there.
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
     * The most concurrent requests this origin may ever carry: what its protocol allows, capped by
     * imageLoaderLimit. Scans the registered images, so the answer is cached on the origin and invalidated
     * by whatever can change it: registration, origin discovery and protocol detection. In the default fixed
     * mode this is also the budget; in adaptive mode the budget moves at or below it, see budgetFor().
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

        // Before its first tile is dispatched an image has no known origin and draws on the shared budget.
        const images = this._images.filter(image => (image._schedulerOrigin || FALLBACK_ORIGIN) === origin);
        // Adaptive only if every image on the origin asks for it, so one image cannot change how another's
        // tiles are paced behind its back.
        const adaptive = images.length > 0 && images.every(image => image.tileLoadBudget === 'adaptive');
        if (adaptive !== record.adaptive) {
            // A budget learned under the other mode says nothing now; the controller starts over.
            record.adaptive = adaptive;
            record.budget = 0;
            this._resetRound(record);
            record.hold = 0;
            record.flatRounds = 0;
        }

        let limit = Infinity;
        let start = Infinity;
        for (const image of images) {
            // Where several images disagree about an origin the most conservative answer wins. An unknown
            // protocol is a guess: fixed mode keeps it, adaptive mode starts there and may grow past it.
            const protocol = this._protocolFor(image, origin, record);
            const known = protocol ? BASE_LIMITS[protocol] : UNKNOWN_HTTPS_LIMIT;
            limit = Math.min(limit, protocol || !record.adaptive ? known : ADAPTIVE.CEILING_UNKNOWN);
            start = Math.min(start, known);

            // imageLoaderLimit is enforced by the loader queue anyway; matching it here just avoids
            // dispatching tiles that would only sit in that queue.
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
     * How many requests this origin should carry right now. In fixed mode, limitFor(). In adaptive mode, the
     * controller's budget: it starts at the protocol figure (or the https guess) and moves between
     * ADAPTIVE.MIN_BUDGET and limitFor() as noteFinish() measures the waits.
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
     * Destination tiles still to be delivered across every image on the origin. The origin's throughput is
     * shared, so this, not one image's count, is what decides whether the destination can still be finished in
     * time. Other images report what their last frame counted; one that has not planned this animation yet -
     * its last frame was at rest - is assumed to need as much as the asking image, which is exact for stacked
     * layers and errs towards loading the destination first otherwise.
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
     * Dispatch as many wanted tiles as the origins have room for, taking one tile from each image in turn so
     * that a busy image cannot starve a quiet one. Visibility scores are computed against each image's own
     * pyramid, so they are not comparable across images and cannot be used to order them.
     */
    pump: function() {
        // Dispatching can complete synchronously (cached data, mock sources, failures), and completion pumps
        // again; the outer sweep already repeats while anything moves, so the nested call has nothing to add.
        if (this._pumping) {
            return;
        }
        this._pumping = true;

        const images = this._images;
        let dispatched;
        try {
            // Each sweep hands out at most one tile per image. Repeat while anything is still moving, so a
            // completion that frees several slots refills all of them without waiting for the next frame.
            // The list can shrink during a sweep (an image destroyed from a load callback), hence the re-checks.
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
                // The next sweep - in this pump or the next one, once completions free slots - starts right
                // after the last image served. Advancing by a fixed step instead would hand the freed slots
                // back to the images just served while those beyond the budget wait: with 60 layers on a
                // budget of 24, the same 24 images would be served over and over.
                if (images.length) {
                    this._cursor = next % images.length;
                }
            } while (dispatched && images.length);
        } finally {
            // A tile source throwing from a load callback must not leave the scheduler stuck as "pumping".
            this._pumping = false;
        }
    },

    // private
    _dispatchOne: function(image) {
        const wishList = image._wishList;
        if (!wishList || !wishList.length) {
            return false;
        }

        if (image._schedulerOrigin === null) {
            // The origin is learned from the first tile dispatched, but the budget has to be checked against it
            // before that tile goes out: checked against the shared bucket instead, every image that has not
            // loaded anything yet would get one request past its origin's budget - 60 at once for 60 layers.
            const head = this._firstWanted(wishList);
            if (!head) {
                return false;
            }
            this.assignOrigin(image, head.getUrl());
        }

        const record = this._recordFor(image._schedulerOrigin);
        if (record.inFlight >= this.budgetFor(image._schedulerOrigin)) {
            // Remembered for the controller: growing the budget only makes sense if it was actually used up.
            record.saturated = true;
            return false;
        }

        // The list holds only tiles worth loading - TiledImage#_updateLevelsForViewport leaves out those the
        // viewport will have passed before they could arrive - so the per-origin budget is the only throttle.
        while (wishList.length) {
            const tile = wishList.shift();
            if (isWanted(tile)) {
                image._loadTile(tile, image._wishListTime);
                return true;
            }
        }
        return false;
    },

    // private
    // The first tile of a wish list that still needs loading, without taking it off the list.
    _firstWanted: function(wishList) {
        for (let i = 0; i < wishList.length; i++) {
            if (isWanted(wishList[i])) {
                return wishList[i];
            }
        }
        return null;
    },

    // private
    // The protocol an image's origin is taken to speak, a key of BASE_LIMITS, or null when it can only be
    // guessed. In order: stated by the image, implied by an http:// origin (browsers speak HTTP/2 and HTTP/3
    // only over TLS), detected from resource timing.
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
    // Whether the origin's budget is driven by the controller (tileLoadBudget: 'adaptive' on every image).
    _isAdaptive: function(origin) {
        this.limitFor(origin);
        return this._recordFor(origin).adaptive;
    },

    // private
    // The single funnel for every per-origin read and write, and therefore the one place that has to know
    // what an absent origin means: an image whose first tile has not been dispatched yet, or a tile with no
    // real origin at all, draws on the shared budget.
    _recordFor: function(origin) {
        origin = origin || FALLBACK_ORIGIN;
        let record = this._origins.get(origin);
        if (!record) {
            record = {
                inFlight: 0,
                // detected wire protocol, a key of BASE_LIMITS
                protocol: null,
                // resource entries seen without a protocol, see MAX_PROTOCOL_PROBES
                probes: 0,
                // cached limitFor() answers, limit 0 when they have to be recomputed: the ceiling, where an
                // adaptive budget starts, and whether the origin is adaptive at all
                limit: 0,
                start: 0,
                adaptive: false,
                // adaptive budget, 0 until budgetFor() initialises it
                budget: 0,
                // controller state, see noteFinish() and _adjustBudget()
                lowSum: 0,
                lowCount: 0,
                highSum: 0,
                highCount: 0,
                roundCount: 0,
                saturated: false,
                hold: 0,
                flatRounds: 0,
                // moving average of completed waits, 0 until the first delivery; see latencyFor()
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
    // Whether some image still waits for its origin's protocol to be detected. Only such images justify
    // watching resource timing, which otherwise costs a callback for every resource the page loads.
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
                        // not a tile server of ours
                        continue;
                    }
                    // nextHopProtocol is the empty string for a cross-origin response without a
                    // Timing-Allow-Origin header, which is the default for most tile servers. That is why
                    // serverProtocol can also be stated outright.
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
            // buffered picks up responses that arrived before the first scheduled image was registered.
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
