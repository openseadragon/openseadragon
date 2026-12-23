/* global QUnit, Util, console */

(function () {

    let originalNow;
    let now;

    QUnit.module("spring", {
        beforeEach: function () {
            now = 0;
            originalNow = OpenSeadragon.now;

            OpenSeadragon.now = function() {
                return now;
            };
        },
        afterEach: function () {
            OpenSeadragon.now = originalNow;
        }
    });

    QUnit.test('regular spring', function(assert) {
        const done = assert.async();
        const spring = new OpenSeadragon.Spring({
            initial: 5,
            animationTime: 1,
            springStiffness: 0.000001
        });

        assert.equal(spring.current.value, 5, 'initial current value');
        assert.equal(spring.target.value, 5, 'initial target value');

        spring.springTo(6);
        assert.equal(spring.current.value, 5, 'current value after springTo');
        assert.equal(spring.target.value, 6, 'target value after springTo');

        now = 500;
        spring.update();
        Util.assessNumericValue(assert, spring.current.value, 5.5, 0.00001, 'current value after first update');
        assert.equal(spring.target.value, 6, 'target value after first update');

        now = 1000;
        spring.update();
        assert.equal(spring.current.value, 6, 'current value after second update');
        assert.equal(spring.target.value, 6, 'target value after second update');

        done();
    });

    QUnit.test('exponential spring', function(assert) {
        const done = assert.async();
        const spring = new OpenSeadragon.Spring({
            exponential: true,
            initial: 1,
            animationTime: 1,
            springStiffness: 0.000001
        });

        assert.equal(spring.current.value, 1, 'initial current value');
        assert.equal(spring.target.value, 1, 'initial target value');

        spring.springTo(2);
        assert.equal(spring.current.value, 1, 'current value after springTo');
        assert.equal(spring.target.value, 2, 'target value after springTo');

        now = 500;
        spring.update();
        Util.assessNumericValue(assert, spring.current.value, 1.41421, 0.00001, 'current value after first update');
        assert.equal(spring.target.value, 2, 'target value after first update');

        now = 1000;
        spring.update();
        assert.equal(spring.current.value, 2, 'current value after second update');
        assert.equal(spring.target.value, 2, 'target value after second update');

        done();
    });

    QUnit.test('system clock set back', function(assert) {
        const done = assert.async();
        // The library picks its clock once, so load a second copy that starts with a fake system clock.
        // The coverage page loads the instrumented source files instead of the build.
        const scripts = Array.from(document.querySelectorAll(
            'script[src^="/build/openseadragon/"], script[src^="/instrumented/src/"]'
        ));
        const frame = document.createElement('iframe');
        document.body.appendChild(frame);
        const frameWindow = frame.contentWindow;

        let systemTime = 1000000;
        frameWindow.Date.now = function() {
            return systemTime;
        };

        const runTest = function() {
            const spring = new frameWindow.OpenSeadragon.Spring({
                initial: 5,
                animationTime: 1,
                springStiffness: 5
            });

            systemTime -= 8000;
            spring.update();
            assert.equal(spring.current.value, 5, 'spring at rest keeps its value');

            spring.springTo(6);
            systemTime -= 8000;
            spring.update();
            assert.ok(spring.current.value >= 5 && spring.current.value <= 6,
                'moving spring stays between its start and target, got ' + spring.current.value);

            frame.remove();
            done();
        };

        const frameScripts = scripts.map(function(script) {
            const frameScript = frame.contentDocument.createElement('script');
            frameScript.async = false; // run in order
            frameScript.src = script.src;
            return frameScript;
        });
        frameScripts[frameScripts.length - 1].onload = runTest;
        frame.contentDocument.body.append(...frameScripts);
    });

})();
