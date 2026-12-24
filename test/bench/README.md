# Tile loading bench

A tile server and an automated browser runner for measuring how OpenSeadragon loads tiles over real HTTP/1.1,
HTTP/2 and HTTP/3 connections. The simulator in `test/demo/simnetwork.js` can't show some things, and this setup can:
the browser's own connection pool, ALPN, `Timing-Allow-Origin` and protocol detection, and info requests
queueing ahead of tiles.

All of it is plain Node with no extra dependencies. The runner uses Puppeteer, which is already a devDependency.

## Quick start

```sh
npx grunt build                      # the runner serves build/openseadragon/openseadragon.js as "current"
npm run bench -- --scenarios grid-20 --origins http,h2 --repeat 3
```

Results go to `test/bench/results/bench-<date>.json` (every run, raw) and `.md` (medians and p90 per
scenario × origin × build × variant). A short table is printed as well.

Compare with another build, for example master built in a separate checkout:

```sh
npm run bench -- --baseline ../osd-master/build/openseadragon/openseadragon.js --repeat 5
```

Each scenario then also runs on `baseline`, and the summary shows `current / baseline` ratios. A baseline
build doesn't know `serverProtocol` or `tileLoadBudget`, so it runs once instead of once per value.

## Server

```sh
node test/bench/server.js [--build baseline=path/to/openseadragon.js] [--origin h3=https://{host}:8443]
```

| listener | default | what |
|---|---|---|
| page | `http://:8100` | `bench/bench.html`, builds at `/builds/<name>/openseadragon.js`, `/config.json`, `/stats/<run>` |
| http | `http://:8101` | tiles over HTTP/1.1; browsers never use HTTP/2 without TLS |
| https1 | `https://:8102` | tiles over HTTP/1.1, with ALPN limited to `http/1.1` |
| h2 | `https://:8103` | tiles over HTTP/2 (`--h2-streams`, default 128 concurrent streams) |
| h3 | `https://:8443` | Caddy front, see below |

Each listener is its own origin, so the browser keeps a separate connection pool for each. The page is
cross-origin to all of them, as on a real site.

TLS: without `--cert/--key`, a self-signed certificate for `localhost` is generated into `test/bench/certs/`
with `openssl`. The runner tells Chrome to accept it.

### Server behaviour in the URL

```
/t/<cfg>/<image>.dzi
/t/<cfg>/<image>_files/<level>/<x>_<y>.png
```

`<cfg>` is a comma list, for example `delay=50,jitter=0.2,workers=8,info=200,kb=20,tao=1,fail=0,size=32768,tile=256,run=abc`:

| key | meaning |
|---|---|
| `delay`, `jitter` | service time per tile in ms, ± jitter fraction |
| `workers` | tiles served at once; the rest queue at the server (a server that can't keep up) |
| `info` | delay of the `.dzi` request in ms |
| `kb` | tile size; padded with a private PNG chunk, so the transfer is realistic but decoding stays cheap |
| `tao` | `1` sends `Timing-Allow-Origin: *`, so resource timing exposes the protocol to the page |
| `fail` | fraction of tiles that answer 500; the same tiles fail on every run |
| `size`, `tile` | square image size and tile size of the synthetic DZI |
| `run` | key for the statistics |

Tiles are generated on the fly: one colour per level, a checker over x/y, and a dark border.

`/stats/<run>` returns what the server saw: info and tile request counts, statuses, protocols
(`HTTP/1.1`, `HTTP/2.0`, `HTTP/3.0` through Caddy), aborted requests, and peak concurrent and queued requests.
`DELETE` clears it.

## Scenarios

`node test/bench/run.js --list`. Defined in `scenarios.js`:

| key | what |
|---|---|
| `single-large` | one 32768² image, 50 ms per tile: open, animated zoom ×8, then an immediate jump to another region |
| `grid-20` | 20 one-tile DZIs in a grid |
| `grid-60` | 60 DZIs in a grid, 10 s tile timeout; 1.5 s info requests and a 6-worker server fill the connection pool, so tiles wait behind info requests until they time out |
| `stacked-20` | 20 stacked DZIs (420 tiles), `imageLoaderLimit: 2`, tiles over AJAX, `maxImageCacheCount` 200 vs 2000 |

Any part can be overridden from the command line (`--set`) or multiplied (`--variants`):
- server keys (above)
- `layout=single|grid|stacked`, `count`, `cols`, `size`, `tile`
- `actions=open+zoom`
- any OpenSeadragon option

```sh
# ad-hoc: 40 stacked 4096² layers from a slow server, fixed vs adaptive budget, with and without TAO
npm run bench -- --scenarios stacked-20 --set count=40,size=4096,delay=120,workers=8 \
    --variants "tileLoadBudget=fixed|adaptive;tao=0|1" --origins https1,h2
```

## Runner options

```
--scenarios a,b          default: all
--origins a,b            http, https1, h2, h3 (default: http,h2)
--builds a,b             default: current (+ baseline with --baseline)
--baseline <file>        build to compare against
--build name=<file>      more builds (repeatable); --branch-builds lists the ones that know the scheduler options
--compare-to <build>     build the ratios are computed against (default: baseline)
--summarize <file.json>  rebuild the tables of an earlier run, e.g. with another --compare-to
--variants "k=a|b;k2=c"  cartesian product of axes; cpu=<rate> is applied by the runner (Chrome CPU
                         throttling, e.g. cpu=1|4), which slows the main thread the frame-paced loader depends on;
                         screen=xga|fhd|fhd2|uhd|<W>x<H>@<dpr> (viewer size and devicePixelRatio) and
                         net=lan|wan|slow (Chrome network emulation, overrides --throttle) are applied by it too
--set k=v,k2=v2          fixed overrides
--repeat <n>             default 3; repetitions run on the outside, so drift spreads over all combinations
--remote <host>          use a server already running there (page on :8100)
--h3 <url>               HTTP/3 origin; required for --origins h3 unless --remote
--throttle rtt,downKbps  Chrome network emulation on top of the server's own delays
--host-alias <name>      reach the local server as <name> (mapped to 127.0.0.1 in Chrome), so OpenSeadragon applies
                         its remote limits instead of the loopback ones
--resume <file.jsonl>    every run is appended to a JSONL log as it finishes; resume skips the runs logged there
--fps <n>                pace requestAnimationFrame to n Hz (default 60; 0 = the browser's own vsync, which drops to
                         about 10 Hz on some machines when the display sleeps, headless too)
--timeout <ms>           hard limit per run (default 180000)
--headful                watch it
```

Every run uses a fresh browser context, so no connections or cache carry over, with the HTTP cache
disabled and a 1024×768 viewer unless `screen` says otherwise. Large screens need a larger
`maxImageCacheCount`: one 1920×1080@2 view needs about 341 tiles per image, more than the default 200.

The summary shows the median with [min-max] over the repetitions. Groups whose runs spread more than 1.5×
on open, jump or tile requests (and, for times, by more than 1 s) are flagged as unstable, and their individual runs are listed, because a
median of a bimodal group hides its bad runs.

A run ends when every image is fully loaded and the view has settled. If tiles fail, the view never becomes
fully loaded, so the run instead ends once no tile has loaded or failed and no image has opened for `timeout + 3 s` (the viewer's
tile timeout, 30 s by default), or at the hard limit. Such runs are reported as incomplete, with
`settledMs` set to the time of the last progress.

### Metrics

- `openMs`: viewer created until every image is fully loaded. Includes the info requests.
- `zoomMs`: from the animated zoom until fully loaded again. This is bounded below by `animationTime`
  (1.2 s by default), so on its own it can't tell loaders apart. `zoomAfterArrivalMs` is the part after
  the animation finished, meaning how long the user waits once the view has arrived.
- `jumpMs`: an immediate move to another region (no animation), until fully loaded: pure loading time.
- `frameMs`: mean interval between animation frames (about 16.7 at 60 fps). Shows how much CPU
  throttling actually lowered the frame rate.
- `tilesFailed`, `tilesLoaded`: `tile-load-failed` and `tile-loaded` events.
- `server.tiles` / `server.info`: requests the server received. Counted on the server, so retries and
  re-requests after cache eviction show up.
- `updateMs`: count, total, mean, p95 and max time of `viewer.world.update()` per frame. The mean depends on
  how many idle frames a run has, so compare `total` (CPU spent selecting tiles over the run) as well.
- `busyUpdateMs`: the same, only over frames where some item was not fully loaded yet.
- `scheduler.peakInFlight`, `limit`, `budget`: only on builds that have the scheduler. The peak includes
  info requests, which are booked but not gated.
- `client.protocols`: `nextHopProtocol` as the page sees it. It shows `(not exposed)` unless `tao=1`, which is
  exactly the situation `serverProtocol: 'auto'` has to deal with.

## HTTP/3 and remote deployment (Docker)

Node has no HTTP/3 server, so a Caddy front terminates QUIC and proxies to the bench server. It forwards the
protocol in `X-Bench-Proto`, so the server statistics show `HTTP/3.0`.

```sh
npx grunt build
docker compose -f test/bench/docker-compose.yml up --build
npm run bench -- --remote localhost --origins h2,h3
```

Locally, Caddy presents the bench server's self-signed certificate, which is bind-mounted into
`test/bench/certs/`. QUIC in Chrome ignores `--ignore-certificate-errors`, so the runner allow-lists that
certificate's SPKI hash and forces QUIC with `--origin-to-force-quic-on`. Without that, Chrome would only
switch to h3 after an `Alt-Svc` round trip. This path depends on Chrome and Caddy flags, so treat it as
experimental. Caddy also adds one proxy hop that the other origins don't have.

On a remote host:

1. Build OpenSeadragon (`npx grunt build`) and copy the repository, or at least `test/bench` and `build/openseadragon`.
2. Get a certificate for the Node TLS listeners (for example with certbot) and pass it in, for example:
   `BENCH_ARGS="--cert /tls/fullchain.pem --key /tls/privkey.pem"`. Mount `/tls` into the `bench`
   service. Without it, the remote https origins use the self-signed certificate, which the runner accepts
   anyway.
3. For h3 with a real certificate: `CADDYFILE=Caddyfile BENCH_SITE=bench.example.org:8443 ACME_EMAIL=...`,
   and uncomment the port 80 mapping for the ACME challenge.
4. To serve a baseline build from the server, put it in `test/bench/builds/` and add
   `--build baseline=/builds/baseline.js` to `BENCH_ARGS`.
5. From your machine: `npm run bench -- --remote bench.example.org --origins http,https1,h2,h3 --builds current,baseline`.

Open ports 8100-8103 (TCP) and 8443 (TCP and UDP).

## Manual use

Open `http://localhost:8100/bench/bench.html?scenario=single-large&origin=h2&tileLoadBudget=adaptive`.
The same query parameters as the runner apply. The result JSON is shown under the viewer.
