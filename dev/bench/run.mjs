// UI benchmark runner. Drives the app over the Chrome DevTools Protocol and writes bench-results/<label>/ui.json
// (browser) or ui-tauri.json (real app window). See dev/bench/README.md for what each metric means.
//
//   node dev/bench/run.mjs --label baseline            build the production bundle, serve it, launch Edge/Chrome
//   node dev/bench/run.mjs --label baseline --tauri    attach to a running `tauri dev` window (port 9333, see README)
//
// Options: --n 50,200 (photo counts)  --frames 120  --runs 3  --only drag,pan (scenarios)  --fixtures photos200,calendar
//          --cpu 4 (CPU throttle factor)  --headless  --viewport 1600x1000  --skip-build  --url <already running app>
//          --dist <built bundle to serve instead of building>  --browser <exe>  --port <cdp port>  --photos <dir of real photos, Tauri mode>
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { ROOT, acquireLock, aggregate, baseMeta, parseArgs, pinPids, pinSelf, printMetrics, writeResult } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), ['headless', 'skip-build', 'no-pin']);
const label = String(args.label ?? args._[0] ?? 'local');
const tauri = args.tauri !== undefined;
const FRAMES = Number(args.frames ?? 120), RUNS = Number(args.runs ?? 3), WARMUP = 15, COUNT_FRAMES = 30;
const NS = String(args.n ?? '50,200').split(',').map(Number).filter(n => n > 0);
const only = args.only ? String(args.only).split(',') : null;
const onlyFixtures = args.fixtures ? String(args.fixtures).split(',') : null;
const [VW, VH] = String(args.viewport ?? '1600x1000').split('x').map(Number);
// Tauri: the port the app was started with. Browser: our own browser picks a free port (read back from its profile),
// so a run can never attach to a browser - or another benchmark run - it did not start.
let cdpPort = Number(args.port ?? (tauri && args.tauri !== true ? args.tauri : tauri ? 9333 : 0));
const prefix = tauri ? 'tauri' : 'ui';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

// ---------------------------------------------------------------- CDP
class CDP {
  static async connect(url) {
    const c = new CDP();
    c.ws = new WebSocket(url);
    c.id = 0; c.pending = new Map();
    await new Promise((res, rej) => { c.ws.onopen = res; c.ws.onerror = () => rej(new Error(`cannot connect to ${url}`)); });
    c.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.method === 'Inspector.targetCrashed') {
        for (const q of c.pending.values()) q.rej(new Error('the page crashed (renderer process died)'));
        c.pending.clear();
        return;
      }
      const p = c.pending.get(d.id);
      if (!p) return;
      c.pending.delete(d.id);
      if (d.error) p.rej(new Error(`${p.method}: ${d.error.message}`)); else p.res(d.result);
    };
    c.ws.onclose = () => { for (const p of c.pending.values()) p.rej(new Error('browser connection closed')); c.pending.clear(); };
    return c;
  }
  send(method, params = {}) {
    return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, { res, rej, method }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  call(fn, ...a) { return this.eval(`window.__bench.${fn}(${a.map(x => JSON.stringify(x)).join(',')})`); }
  async perf() {
    const { metrics } = await this.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  }
  async gc() { await this.send('HeapProfiler.collectGarbage'); await this.send('HeapProfiler.collectGarbage'); }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

async function waitFor(fn, what, ms = 60000, step = 200) {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* not up yet */ }
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

// ---------------------------------------------------------------- app + browser
const children = [];
let tmpDir = null, browserProc = null;
const oldTmp = [];
function findBrowser() {
  const c = [
    args.browser, process.env.TYCH_BENCH_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  ].filter(x => typeof x === 'string');
  const found = c.find(p => existsSync(p));
  if (!found) throw new Error('No Edge / Chrome found. Pass --browser <path to exe> or set TYCH_BENCH_BROWSER.');
  return found;
}

const freePort = () => new Promise((res, rej) => {
  const srv = createServer();
  srv.once('error', rej);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => res(port)); });
});

async function startApp() {
  if (args.url) return String(args.url);
  // --dist <folder>: serve an already built bundle (e.g. a snapshot of the previous state for a back-to-back A/B)
  const dist = args.dist ? resolve(String(args.dist)) : join(ROOT, 'dist');
  if (!args['skip-build'] && !args.dist) {
    log('Building the production bundle (npm run build)...');
    const r = spawnSync('npm run build', { cwd: ROOT, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) throw new Error('npm run build failed');
  }
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`${dist} has no index.html - run without --skip-build / --dist`);
  const port = await freePort(), url = `http://127.0.0.1:${port}/`;
  const p = spawn(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--outDir', dist, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  children.push(p);
  await waitFor(async () => p.exitCode === null && (await fetch(url)).ok, `the preview server on ${url}`, 30000);
  if (p.exitCode !== null) throw new Error('vite preview exited');
  return url;
}

async function startBrowser() {
  const exe = findBrowser();
  if (tmpDir) oldTmp.push(tmpDir);
  tmpDir = mkdtempSync(join(os.tmpdir(), 'tych-bench-'));
  const profile = join(tmpDir, 'profile');
  const flags = [
    `--remote-debugging-port=${args.port ? cdpPort : 0}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion,Translate',
    `--window-size=${VW + 80},${VH + 160}`, ...(args.headless ? ['--headless=new'] : []), 'about:blank',
  ];
  browserProc = spawn(exe, flags, { stdio: 'ignore' });
  children.push(browserProc);
  if (!args.port) {
    const f = join(profile, 'DevToolsActivePort');
    cdpPort = await waitFor(() => browserProc.exitCode === null && existsSync(f) && Number(readFileSync(f, 'utf8').split('\n')[0]), 'the browser to start', 30000, 100);
  }
  return exe;
}

async function connect() {
  const base = `http://127.0.0.1:${cdpPort}`;
  const targets = await waitFor(async () => (await fetch(`${base}/json`)).json(), tauri
    ? `the app's debugging port ${cdpPort} - start it with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=${cdpPort} (see dev/bench/README.md)`
    : `the browser's debugging port ${cdpPort}`, tauri ? 5000 : 30000);
  const page = targets.find(t => t.type === 'page' && (!tauri || !/^devtools:/.test(t.url)));
  if (!page) throw new Error('no page target found');
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);
  await cdp.send('Performance.enable');
  await cdp.send('Page.enable');
  return cdp;
}

/**
 * Tauri mode: the app was not started by this script, so its processes did not inherit our affinity; pin the webview's
 * processes (browser, GPU, renderer) directly. Browser mode needs nothing here - see pinSelf in lib.mjs.
 */
async function pinWebview() {
  if (!tauri || !pinned) return;
  let b = null;
  try {
    const v = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    b = await CDP.connect(v.webSocketDebuggerUrl);
    const { processInfo } = await b.send('SystemInfo.getProcessInfo');
    pinPids(processInfo.map(p => p.id), pinned.mask);
  } catch { /* endpoint not available: calibrationMs in the result will show it */ } finally { b?.close(); }
}

const PAGE_JS = readFileSync(join(ROOT, 'dev/bench/page.js'), 'utf8');
const READY_JS = `(() => { const t = () => { if (window.__tych || window.__tychDev) window.__benchAppReady = performance.now(); else requestAnimationFrame(t); }; t(); })()`;
const HOOK = `!!(window.__tych || window.__tychDev)`;

async function loadApp(cdp, url) {
  if (url) await cdp.send('Page.navigate', { url }); else await cdp.send('Page.reload');
  await sleep(100);
  await waitFor(() => cdp.eval(`document.readyState === 'complete' && ${HOOK}`), 'the app to load (window.__tych / __tychDev)', 60000, 50);
  await pinWebview();
  await cdp.eval(PAGE_JS);
}

// ---------------------------------------------------------------- Tauri fixtures: real files, a fresh path per run
const IMG = /\.(jpe?g|png|webp|tiff?|bmp|gif)$/i;
let photoSources = null, runDirs = [];
function tauriPaths(n, tag) {
  if (!photoSources) {
    const dir = String(args.photos ?? join(os.tmpdir(), 'tych-bench-photos'));
    photoSources = existsSync(dir) ? readdirSync(dir).filter(f => IMG.test(f)).map(f => join(dir, f)).filter(f => statSync(f).isFile()) : [];
    if (!photoSources.length) throw new Error(`No photos in ${dir}. Pass --photos <folder of real photos>, or run \`npm run bench:rust\` once (it generates camera-sized JPEGs there).`);
    log(`Photos: ${photoSources.length} source file(s) from ${dir}`);
  }
  const dir = mkdtempSync(join(os.tmpdir(), `tych-ui-bench-${tag}-`));
  runDirs.push(dir);
  return Array.from({ length: n }, (_, i) => {
    const src = photoSources[i % photoSources.length];
    const dst = join(dir, `bench_${String(i).padStart(4, '0')}${src.slice(src.lastIndexOf('.'))}`);
    try { linkSync(src, dst); } catch { copyFileSync(src, dst); }   // hard link: a new path (cold preview cache), no extra disk
    return dst;
  });
}

// ---------------------------------------------------------------- measuring
const raw = [];   // { id, value, unit } per run; aggregated at the end
const put = (id, value, unit) => { if (typeof value === 'number' && Number.isFinite(value)) raw.push({ id: `${prefix}/${id}`, value, unit }); };

async function scenario(cdp, fx, name, as, idleMs, withCounts) {
  await cdp.call('run', name, WARMUP);
  const a = await cdp.perf();
  const r = await cdp.call('run', name, FRAMES, false, idleMs);
  const b = await cdp.perf();
  const d = (k) => ((b[k] ?? 0) - (a[k] ?? 0)), id = (m) => `${fx}/${as}/${m}`;
  put(id('taskMsPerFrame'), d('TaskDuration') * 1000 / FRAMES, 'ms');
  put(id('scriptMsPerFrame'), d('ScriptDuration') * 1000 / FRAMES, 'ms');
  put(id('layoutMsPerFrame'), (d('LayoutDuration') + d('RecalcStyleDuration')) * 1000 / FRAMES, 'ms');
  put(id('layoutsPerFrame'), d('LayoutCount') / FRAMES, 'count');
  put(id('styleRecalcsPerFrame'), d('RecalcStyleCount') / FRAMES, 'count');
  put(id('handlerMsMean'), r.handler.mean, 'ms');
  put(id('handlerMsP95'), r.handler.p95, 'ms');
  put(id('frameMsMean'), r.frame.mean, 'ms');
  put(id('frameMsP95'), r.frame.p95, 'ms');
  put(id('frameMsMax'), r.frame.max, 'ms');
  put(id('droppedFramesPct'), r.droppedPct, '%');
  put(id('longTasks'), r.longTasks, 'count');
  if (withCounts) {
    const c = (await cdp.call('run', name, COUNT_FRAMES, true)).counts;
    for (const [k, v] of Object.entries(c)) if (typeof v === 'number') put(id(`${k}PerFrame`), v, 'count');
  }
  return r;
}

async function runFixture(cdp, url, fixture, runIndex, idleMs) {
  const fx = fixture.name;
  await loadApp(cdp, url);
  const cfg = { ...fixture.cfg };
  if (tauri) cfg.paths = tauriPaths(cfg.n, fx);
  const s = await cdp.call('setup', cfg);
  for (const [k, v] of Object.entries(s.open)) put(`${fx}/open/${k}`, v, 'ms');
  if (tauri) {
    // the same files again = reopening a project whose previews are already in the on-disk cache
    const w = await cdp.call('setup', cfg);
    for (const [k, v] of Object.entries(w.open)) put(`${fx}/openWarm/${k}`, v, 'ms');
  }
  const names = (await cdp.eval('window.__bench.scenarios')).filter(n => !only || only.includes(n));
  for (const name of names) {
    const r = await scenario(cdp, fx, name, name, idleMs, runIndex === 0);
    log(`  ${fx} run ${runIndex + 1}/${RUNS}  ${name.padEnd(9)} step ${fmtMs(r.handler.mean)} ms, frame p95 ${fmtMs(r.frame.p95)} ms, dropped ${r.droppedPct.toFixed(0)}%`);
  }
  if (fixture.cfg.kind === 'photos') {
    // (not on the fx fixture: applying the effects already filled the 200-entry undo stack, so it cannot grow)
    if (!fixture.cfg.fx && (!only || only.includes('undo'))) {
      await cdp.gc();
      const h0 = (await cdp.perf()).JSHeapUsedSize;
      put(`${fx}/undo200/commitMs`, await cdp.call('commits', 200), 'ms');
      await cdp.gc();
      put(`${fx}/undo200/heapMB`, ((await cdp.perf()).JSHeapUsedSize - h0) / 1048576, 'MB');
      put(`${fx}/undo200/undoMs`, await cdp.call('undoAll', 200), 'ms');
    }
    // after "Arrange" the photos form one layout group: hovering then shows that group's gutters
    if (!only || only.includes('hoverGrouped') || only.includes('hover')) {
      await cdp.call('group');
      await scenario(cdp, fx, 'hover', 'hoverGrouped', idleMs, runIndex === 0);
    }
  } else if (!only || only.includes('exportPrep')) {
    const e = await cdp.call('exportPrep');
    put(`${fx}/exportPrep/ms`, e.ms, 'ms');
    put(`${fx}/exportPrep/rasterMB`, e.rasterMB, 'MB');
  }
  return s;
}
const fmtMs = (v) => v.toFixed(2);

async function startup(cdp, url) {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: READY_JS });
  for (let i = 0; i < 5; i++) {
    await cdp.send('Page.navigate', { url: 'about:blank' });
    await sleep(150);
    await cdp.send('Page.navigate', { url });
    await waitFor(() => cdp.eval('typeof window.__benchAppReady === "number"'), 'the app to start', 60000, 50);
    await sleep(400);
    const m = await cdp.eval(`(() => { const n = performance.getEntriesByType('navigation')[0], p = performance.getEntriesByType('paint').find(x => x.name === 'first-contentful-paint');
      return { ready: window.__benchAppReady, dcl: n ? n.domContentLoadedEventEnd : null, fcp: p ? p.startTime : null }; })()`);
    put('startup/appReadyMs', m.ready, 'ms');
    put('startup/domContentLoadedMs', m.dcl, 'ms');
    put('startup/firstContentfulPaintMs', m.fcp, 'ms');
  }
  const assets = join(args.dist ? resolve(String(args.dist)) : join(ROOT, 'dist'), 'assets');
  if (!args.url && existsSync(assets)) {
    const size = (re) => readdirSync(assets).filter(f => re.test(f)).reduce((s, f) => s + statSync(join(assets, f)).size, 0) / 1024;
    put('startup/bundleJsKB', size(/\.js$/), 'KB');
    put('startup/bundleCssKB', size(/\.css$/), 'KB');
  }
}

// ---------------------------------------------------------------- main
let cdp = null;
/** Launch the browser (not in Tauri mode), attach, and apply the fixed viewport / CPU throttle. */
async function openSession() {
  const browser = tauri ? 'tauri webview' : await startBrowser();
  cdp = await connect();
  if (!tauri) await cdp.send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: Number(args.dpr ?? 1), mobile: false });
  if (args.cpu) await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(args.cpu) });
  return browser;
}
async function closeBrowser() {
  if (cdp) { try { await Promise.race([cdp.send('Browser.close'), sleep(2000)]); } catch { /* gone */ } cdp.close(); cdp = null; }
  if (browserProc) { try { browserProc.kill(); } catch { /* gone */ } browserProc = null; }
  await sleep(800);
}
let releaseLock = () => {};
let pinned = null;
try {
  releaseLock = acquireLock();
  pinned = pinSelf(args);   // before anything is started: the browser and the preview server inherit it
  log(pinned ? `Pinned to the performance cores (${pinned.logical ?? '?'} of ${pinned.total} logical CPUs, mask ${pinned.mask})` : 'Not pinned to performance cores (not a hybrid CPU, not Windows, or --no-pin)');
  const url = tauri ? null : await startApp();
  const browser = await openSession();
  if (!tauri && !only && !onlyFixtures) { log('Startup (5 loads)...'); await startup(cdp, url); }

  await loadApp(cdp, url);
  const info = await cdp.call('info');
  const idleMs = await cdp.call('idle');
  const calibration = [await cdp.call('calibrate')];
  log(`${info.mode}, window ${info.window.join('x')} @${info.dpr}x, stage ${info.stage.join('x')}, refresh ${(1000 / idleMs).toFixed(0)} Hz, ${info.visibility}`);
  if (info.visibility !== 'visible') log('WARNING: the window is not visible - frame timings will be throttled. Bring it to the front.');

  const max = Math.max(...NS);
  const fixtures = [
    ...NS.map(n => ({ name: `photos${n}`, cfg: { kind: 'photos', n } })),
    { name: `photos${max}fx`, cfg: { kind: 'photos', n: max, fx: true } },   // same, every photo with shadow + rounded corners
    { name: 'calendar', cfg: { kind: 'calendar', n: 12 } },                   // 12 sheets, 12 date grids, 12 photos
  ].filter(f => !onlyFixtures || onlyFixtures.includes(f.name));

  const sizes = {};
  let restarts = 0;
  for (const f of fixtures) {
    for (let r = 0; r < RUNS; r++) {
      // A run is all-or-nothing: if the browser goes away mid-run (crash, window closed), its numbers are dropped
      // and the run is repeated in a fresh browser, so a result file never mixes complete and partial runs.
      for (let attempt = 1; ; attempt++) {
        const mark = raw.length;
        try {
          const s = await runFixture(cdp, url, f, r, idleMs);
          sizes[f.name] = { items: s.items, assets: s.assets, sheets: s.sheets };
          break;
        } catch (e) {
          raw.length = mark;
          if (tauri || attempt >= 3 || !/connection closed|page crashed|cannot connect/.test(e.message)) throw e;
          log(`  ! ${f.name} run ${r + 1}: ${e.message} - restarting the browser and repeating this run (attempt ${attempt + 1}/3)`);
          restarts++;
          await closeBrowser();
          await openSession();
        }
      }
    }
  }
  calibration.push(await cdp.call('calibrate'));
  if (tauri) await cdp.eval('(window.__tych || window.__tychDev).actions.newProject()');

  const metrics = aggregate(raw);
  const meta = baseMeta(tauri ? 'ui-tauri' : 'ui', label, {
    mode: info.mode, browser, userAgent: info.userAgent, window: info.window, stage: info.stage, dpr: info.dpr,
    refreshHz: Math.round(1000 / idleMs), calibrationMs: calibration.map(v => Math.round(v * 10) / 10), frames: FRAMES, runs: RUNS, cpuThrottle: Number(args.cpu ?? 1), headless: !!args.headless, pinned, browserRestarts: restarts, fixtures: sizes,
  });
  const file = writeResult(meta.suite, label, meta, metrics);
  log('');
  printMetrics(metrics.filter(m => /(taskMsPerFrame|handlerMsMean|frameMsP95|droppedFramesPct|open\/|startup\/|undo200|exportPrep)/.test(m.id)));
  log(`\n${metrics.length} metrics written to ${file}`);
} catch (e) {
  console.error(`\nBENCHMARK FAILED: ${e.message}`);
  process.exitCode = 1;
} finally {
  if (!tauri) await closeBrowser();
  cdp?.close();
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
  await sleep(500);
  releaseLock();
  for (const d of [tmpDir, ...oldTmp, ...runDirs]) if (d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* locked profile: left in the temp folder */ } }
}
