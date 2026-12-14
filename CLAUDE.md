# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

OpenSeadragon is an open-source, web-based viewer for zoomable images (deep zoom / pyramidal
tile sources), implemented in pure JavaScript with no runtime dependencies. It ships as a single
UMD bundle built from `src/*.js`, plus hand-maintained TypeScript declarations in `types/index.d.ts`.

## Commands

All commands are Grunt tasks (via `npx grunt <task>`), most also exposed as npm scripts.

- `grunt build` (or `npm run build`) — lint, concat, minify, copy images into `build/`. This also
  runs automatically via `npm install` (`prepare` script).
- `grunt dev` (or `npm run dev`) — build, start a server at `http://localhost:8000`, and watch
  `src/*.js` for changes, rebuilding automatically.
- `grunt watch` — like `dev` but without the server. Add `--min` to only produce the unminified build.
- `grunt test` (or `npm test`) — full pipeline: build, start server, run the QUnit/Puppeteer suite
  against `test/test.html`, then TypeScript declaration checks.
- Run a single test module: `grunt test --module="navigator"` (or
  `npm run test -- --module="navigator"`). The module name comes from `QUnit.module('<name>', ...)`
  in the test file (see `test/modules/*.js`).
- Interactive/manual testing: `grunt connect watch`, then open `http://localhost:8000/test/test.html`
  in a browser (or `http://localhost:8000/test/demo/basic.html` to exercise the viewer directly).
- `grunt coverage` (or `npm run coverage`) — instruments `src/` with nyc, runs the suite via a custom
  Puppeteer runner (`test/coverage-runner.js`, needed because `window.__coverage__` isn't otherwise
  exposed), then generates a report at `coverage/index.html`. Supports `--module=X`.
- `grunt package` (or `npm run package`) — build plus `.zip`/`.tar.gz` distributables in `build/`.
- `grunt dts:check` — TypeScript-compiles `types/index.d.ts` against `tsconfig.dts.json`.
- `grunt dts:smoke` — runs `tsd` against `test-dts/index.test-d.ts`, a hand-written suite asserting
  the public API's typings behave correctly. Both run as part of `grunt test`.
- `npm run audit-dts` — heuristic AST diff between `src/*.js`'s public API and `types/index.d.ts`
  (`scripts/audit-dts.js`). Neither `dts:check` nor `dts:smoke` ever look at `src/`, so this is the
  only check that can catch a declaration missing for a real method/property, or a declaration left
  behind after the JS it described was removed. Not part of `grunt test` — findings need human
  triage (inherited members, indirected `extend()` calls, and intentionally-undocumented internals
  all show up as noise) before acting on them.
- `npm run bundlesize` — checks `build/openseadragon/openseadragon.min.js` against the size budgets
  declared in `package.json` (`bundlesize` field). CI enforces this on PRs, along with an automated
  size-diff comment.
- `grunt publish` — builds and copies output into a sibling `../site-build` checkout (the docs/site
  repo); requires that repo to be cloned alongside this one.

`build/`, `coverage/`, `instrumented/`, and `.nyc_output/` are all gitignored, generated output.

## Architecture

### Namespace and module loading

Everything lives on a single global `OpenSeadragon` namespace (aliased `$` inside each source file).
There is no per-file module system at the source level — `src/*.js` files are concatenated in the
exact order listed in `Gruntfile.js` (`sources` array) to produce `build/openseadragon/openseadragon.js`.
That ordering matters: a file may reference `$.SomeClass` defined later in the array only inside
function bodies (deferred execution), never at top-level parse time. When adding a new source file,
it must be added to both the `sources` array in `Gruntfile.js` and the `eslint.target`.

Most types are defined the same way: `$.ClassName = function(options) { ... }` followed by
`$.ClassName.prototype = { ... }` or `$.extend($.ClassName.prototype, ...)`. `DrawerBase`
(`src/drawerbase.js`) is a notable exception using ES6 `class` syntax — concrete drawers extend it.
Many core types (e.g. `Viewer`) mix in `EventSource.prototype` for pub/sub (`addHandler`,
`raiseEvent`) via `$.extend`.

### Core object graph

- **`Viewer`** (`src/viewer.js`, the largest file) is the top-level controller: owns the DOM,
  input handling setup, UI controls (via `ControlDock`), and a `Navigator` mini-map. It selects and
  instantiates a **drawer** and holds a **`World`**.
- **`World`** (`src/world.js`) is an ordered collection of **`TiledImage`** instances — one per
  opened image layer, supporting multi-image composites.
- **`TiledImage`** (`src/tiledimage.js`, largest single-class file) tracks the pyramid state for one
  image: which tiles are needed at the current viewport, their positions/opacity, and drives
  loading/eviction through the **`TileCache`** and **`ImageLoader`**.
- **`TileSource`** (`src/tilesource.js`) is the abstract base for pyramid formats; concrete
  subclasses translate a description into tile URLs/coordinates: `DziTileSource`, `IIIFTileSource`,
  `IIPTileSource`, `OsmTileSource`, `TmsTileSource`, `ZoomifyTileSource`, `LegacyTileSource`,
  `ImageTileSource`, `IrisTileSource`. `TileSourceCollection` composes several sources as one grid.
- **Drawers** (`DrawerBase` in `src/drawerbase.js`, implemented by `CanvasDrawer`, `WebGLDrawer`,
  `HTMLDrawer`) are the rendering backends — same interface, different rendering strategy. `Viewer`
  picks one based on the `drawer` option (`'auto'`, or an ordered list like `['webgl', 'canvas']`);
  `'auto'` resolves to `['canvas']` on iOS-like devices and `['webgl', 'canvas']` elsewhere, and the
  viewer falls back down that list if a candidate fails to initialize (see `getDrawerTypeString`
  and `determineDrawer`-related logic near the end of `viewer.js`).
- **`Viewport`** (`src/viewport.js`) handles the coordinate-system math (image space vs. viewport
  space vs. pixel space) and camera state (pan/zoom/rotation), independent of rendering.
- **`MouseTracker`** (`src/mousetracker.js`, largest non-viewer file) centralizes pointer/gesture
  input handling used throughout the viewer and controls.
- Supporting pieces: `Tile` (single tile state), `Overlay` (DOM/element overlays positioned in
  viewport space), `Spring` (animated value easing, used for smooth pan/zoom), `Button`/`ButtonGroup`/
  `ControlDock` (UI chrome), `ReferenceStrip` (thumbnail strip navigator), `Rectangle`/`Point`/
  `DisplayRectangle` (geometry primitives), `Profiler`, `PriorityQueue`.

### TypeScript declarations

`types/index.d.ts` is hand-maintained (not generated) and must be kept in sync with any public API
change in `src/`. `test-dts/index.test-d.ts` is a `tsd` assertion suite over that file — update it
alongside API changes. Both are checked by `grunt test` (`dts:check`, `dts:smoke`) and excluded from
ESLint (`.eslintrc.json` `ignorePatterns`).

### Async debugging

Data loading/tile processing is asynchronous. Use `OpenSeadragon.trace(...)` to log without
disturbing timing/ordering; don't leave calls to it in code you commit.

## Code style

- Match existing style; the codebase is mid-migration away from spaces inside parens/brackets
  (see issue #456) — avoid adding new instances of that spacing.
- Four-space indentation (see `.editorconfig`).
- Public API methods/properties get JSDoc 3 comments; update these when changing behavior.
- When fixing bugs or adding features, update/add unit tests in `test/modules/` and, for public API
  changes, `types/index.d.ts` + `test-dts/index.test-d.ts`.
