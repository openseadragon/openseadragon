/* global TouchUtil, $ */

(function () {

    let touches;
    let identifier;
    let target;

    // ----------
    window.TouchUtil = {
        reset: function () {
            touches = [];
            identifier = 0;
        },

        initTracker: function ( tracker ) {
            // for testing in other touch-enabled browsers
            if ( !('ontouchstart' in window) ) {
                tracker.setTracking( false );
                OpenSeadragon.MouseTracker.subscribeEvents.push('touchstart', 'touchend', 'touchmove');
                tracker.setTracking( true );
            }

            target = tracker.element;
        },

        resetTracker: function ( tracker ) {
            // for testing in other touch-enabled browsers
            if ( !('ontouchstart' in window) ) {
                tracker.setTracking( false );
                ['touchstart', 'touchend', 'touchmove'].forEach(function (type) {
                    const index = OpenSeadragon.MouseTracker.subscribeEvents.indexOf( type );
                    if ( index > -1 ) {
                      OpenSeadragon.MouseTracker.subscribeEvents.splice( index, 1 );
                    }
                });
                tracker.setTracking( true );
            }

            target = null;
        },

        start: function () {
            let touch;
            const newTouches = [];

            for ( let i = 0; i < arguments.length; i++ ) {
                touch = createTouch(arguments[i][0], arguments[i][1]);

                touches.push( touch );
                newTouches.push( touch );
            }

            const event = createTouchEvent( 'touchstart', newTouches );
            target.dispatchEvent( event );
            return newTouches.length === 1 ? newTouches[ 0 ] : newTouches;
        },

        move: function (touch, x, y) {
            const moved = createTouch(x, y, touch.identifier);

            touches = touches.map(function (current) {
                return current === touch ? moved : current;
            });

            const event = createTouchEvent('touchmove', [moved]);
            target.dispatchEvent(event);
            return moved;
        },

        end: function ( changedTouches ) {
            if ( !$.isArray( changedTouches ) ) {
                changedTouches = [ changedTouches ];
            }

            touches = touches.filter(function ( touch ) {
                return changedTouches.indexOf( touch ) === -1;
            });

            const event = createTouchEvent( 'touchend', changedTouches );
            target.dispatchEvent( event );
        }

    };

    // ----------
    function createTouch(x, y, touchIdentifier) {
        const id = touchIdentifier === undefined ? identifier++ : touchIdentifier;
        const bounds = target.getBoundingClientRect();
        const clientX = bounds.left + x;
        const clientY = bounds.top + y;
        const pageX = clientX + window.scrollX;
        const pageY = clientY + window.scrollY;
        try {
            // new spec
            return new Touch({
                identifier: id,
                target: target,
                clientX: clientX,
                clientY: clientY,
                pageX: pageX,
                pageY: pageY
            } );
        } catch (e) {
            // legacy
            return document.createTouch(window, target, id, pageX, pageY, clientX, clientY);
        }
    }

    function createTouchList( touches ) {
        // legacy
        return document.createTouchList.apply( document, touches );
    }

    function createTouchEvent( type, changedTouches ) {
        try {
            // new spec
            return new TouchEvent( type, {
                view: window,
                bubbles: true,
                cancelable: true,
                touches: touches,
                targetTouches: touches,
                changedTouches: changedTouches
            } );
        } catch (e) {
            // legacy
            const touchEvent = document.createEvent( 'TouchEvent' );
            const touch1 = changedTouches[ 0 ];
            touchEvent.initTouchEvent(
                createTouchList( touches ),         // touches
                createTouchList( touches ),         // targetTouches
                createTouchList( changedTouches ),  // changedTouches
                type,                               // type
                window,                             // view
                touch1.screenX,                     // screenX
                touch1.screenY,                     // screenY
                touch1.clientX,                     // clientX
                touch1.clientY,                     // clientY
                false,                              // ctrlKey
                false,                              // altKey
                false,                              // shiftKey
                false                               // metaKey
            );
            return touchEvent;
        }
    }

})();
