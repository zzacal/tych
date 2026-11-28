// In-page half of the UI benchmark. dev/bench/run.mjs evaluates this file in the app window over CDP (the production
// bundle in a browser, or the real Tauri window) and then calls window.__bench.* per fixture / scenario.
// It drives the REAL app through its test hook (window.__tych in the browser, window.__tychDev in `tauri dev`) with
// synthetic pointer / wheel events on the canvas, one step per animation frame, so every store listener (canvas,
// tray, layers, inspector, status bar, window title) does its normal work. Nothing in src/ is changed for this.
(() => {
  const T = window.__tych || window.__tychDev;
  if (!T) throw new Error('tych test hook not found (window.__tych / window.__tychDev) - is this the app window?');
  const { actions, store } = T;
  const stageEl = document.getElementById('stage');
  const raf = () => new Promise(r => requestAnimationFrame(r));
  // A macrotask after the frame: steps then run where real input events do (before the next frame's rAF callbacks).
  const tick = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
  const frames = async (n) => { for (let i = 0; i < n; i++) await raf(); };
  const q = (s, p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  function stats(xs) {
    if (!xs.length) return { mean: 0, p50: 0, p95: 0, max: 0 };
    const s = [...xs].sort((a, b) => a - b);
    return { mean: s.reduce((a, b) => a + b, 0) / s.length, p50: q(s, 0.5), p95: q(s, 0.95), max: s[s.length - 1] };
  }

  // ------------------------------------------------------------------ fixtures
  function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
  /** 8 distinct preview-sized JPEGs (2048 px long edge, busy enough not to compress to nothing), reused for n files. */
  async function makeFiles(n) {
    const blobs = [];
    for (let k = 0; k < 8; k++) {
      const [w, h] = k % 3 === 2 ? [1365, 2048] : [2048, 1365];
      const c = new OffscreenCanvas(w, h), g = c.getContext('2d'), r = rng(k + 1);
      const grad = g.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, `hsl(${k * 45}, 70%, 55%)`); grad.addColorStop(1, `hsl(${k * 45 + 80}, 60%, 30%)`);
      g.fillStyle = grad; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 600; i++) {
        g.fillStyle = `hsla(${Math.floor(r() * 360)}, 60%, ${30 + Math.floor(r() * 50)}%, 0.5)`;
        g.fillRect(r() * w, r() * h, 20 + r() * 160, 20 + r() * 160);
      }
      g.fillStyle = '#fff'; g.font = `bold ${Math.round(h / 3)}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(String(k + 1), w / 2, h / 2);
      blobs.push(await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 }));
    }
    return Array.from({ length: n }, (_, i) => new File([blobs[i % 8]], `bench_${String(i).padStart(4, '0')}.jpg`, { type: 'image/jpeg' }));
  }

  const photoItems = () => store.getProject().items.filter(it => it.kind === 'photo');
  const readyPreviews = () => store.getProject().assets.filter(a => T.renderCtx.getImage(a.id)).length;
  const readyThumbs = () => [...document.querySelectorAll('#tray .thumb img')].filter(i => i.complete && i.naturalWidth > 0).length;

  /**
   * Build a project and time how it fills in. cfg: { kind: 'photos' | 'calendar', n, fx, paths? }.
   * `paths` (Tauri) are real files imported through the backend; without them (browser) files are generated here.
   * Returns the "open" proxies (ms from the import call):
   *   itemsMs          placeholders are in the project and one frame has been drawn
   *   firstPreviewMs / allPreviewsMs   first / last canvas preview decoded and ready
   *   meanPreviewMs    average time a photo spent as a grey placeholder (the perceived-speed proxy)
   *   firstThumbMs / allThumbsMs       tray thumbnails
   */
  async function setup(cfg) {
    actions.newProject();
    await frames(3);
    if (cfg.kind === 'calendar') actions.applyStationery('calendar-monthwise');
    const n = cfg.paths ? cfg.paths.length : cfg.n;
    const files = cfg.paths ? null : await makeFiles(n);
    await frames(2);
    const t0 = performance.now();
    const open = { itemsMs: null, firstPreviewMs: null, allPreviewsMs: null, meanPreviewMs: null, firstThumbMs: null, allThumbsMs: null };
    let failed = null;
    const imp = (cfg.paths ? T.importPaths(cfg.paths) : T.addFiles(files)).catch(e => { failed = e; });
    let prev = 0, sum = 0;
    for (;;) {
      await raf();
      const t = performance.now() - t0;
      if (failed) throw failed;
      if (open.itemsMs === null && photoItems().length >= n) open.itemsMs = t;
      const rp = readyPreviews(), rt = readyThumbs();
      if (rp > prev) { sum += (rp - prev) * t; prev = rp; if (open.firstPreviewMs === null) open.firstPreviewMs = t; }
      if (rp >= n && open.allPreviewsMs === null) { open.allPreviewsMs = t; open.meanPreviewMs = sum / n; }
      if (rt > 0 && open.firstThumbMs === null) open.firstThumbMs = t;
      if (rt >= n && open.allThumbsMs === null) open.allThumbsMs = t;
      if (open.allPreviewsMs !== null && open.allThumbsMs !== null) break;
      if (t > 300000) throw new Error(`previews did not finish in 300 s (${rp}/${n} previews, ${rt}/${n} thumbnails, ${photoItems().length} items)`);
    }
    await imp;
    if (cfg.kind === 'calendar') {
      // one photo in the free area of each sheet, as a user would fill a calendar
      const p = store.getProject(), photos = photoItems();
      const ups = [];
      p.sheets.forEach((s, i) => {
        const a = (s.areas && s.areas[0]) || s, it = photos[i];
        if (it) ups.push({ id: it.id, frame: { x: a.x, y: a.y, w: a.w, h: a.h, rotation: 0 } });
      });
      if (ups.length) actions.setFrames(ups);
    }
    if (cfg.fx) for (const it of photoItems()) actions.updateItem(it.id, { style: { radius: 40, shadow: { enabled: true } } });
    actions.select([]);
    T.canvas.fitView();
    await frames(5);
    const p = store.getProject();
    return { open, items: p.items.length, assets: p.assets.length, sheets: p.sheets.length, groups: p.groups.length };
  }

  /** Arrange every photo into one layout group (the state most real collages are in after "Arrange"). */
  async function group() {
    actions.arrange(null);
    actions.select([]);
    T.canvas.fitView();
    await frames(5);
    return store.getProject().groups.length;
  }

  // ------------------------------------------------------------------ synthetic input
  const target = () => stageEl.querySelector('.konvajs-content canvas:last-of-type') || stageEl.querySelector('.konvajs-content') || stageEl;
  function pe(type, x, y, o = {}) {
    target().dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      clientX: x, clientY: y, button: o.button ?? 0, buttons: o.buttons ?? 0, ctrlKey: !!o.ctrl, altKey: !!o.alt, shiftKey: !!o.shift,
    }));
  }
  const rect = () => stageEl.getBoundingClientRect();
  const centre = () => { const r = rect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  /** A selectable photo near the middle of the stage: { id, x, y } in client px. */
  function pick() {
    const r = rect(), c = centre();
    for (let ring = 0; ring < 12; ring++) {
      for (let k = 0; k < Math.max(1, ring * 6); k++) {
        const a = (k / Math.max(1, ring * 6)) * Math.PI * 2;
        const x = c.x + Math.cos(a) * ring * r.width / 28, y = c.y + Math.sin(a) * ring * r.height / 28;
        const id = T.canvas.hitTest(x, y);
        if (id && store.getItem(id)?.kind === 'photo') return { id, x, y };
      }
    }
    throw new Error('no photo under the stage centre to drag');
  }

  /** Each scenario: begin() once, step(i, n) once per frame, end() once. They leave the project as they found it. */
  const scenarios = {
    // Drag one photo around (snapping against everything else): store commit + every panel + canvas per frame.
    drag() {
      let p, before;
      return {
        begin() { T.canvas.fitView(); actions.select([]); before = store.getProject(); p = pick(); pe('pointerdown', p.x, p.y, { buttons: 1 }); },
        step(i, n) { const a = (i / n) * Math.PI * 2; pe('pointermove', p.x + 160 * Math.sin(a) + 8, p.y + 90 * Math.sin(2 * a) + 8, { buttons: 1 }); },
        end() { pe('pointerup', p.x, p.y); if (store.getProject() !== before && store.canUndo()) store.undo(); actions.select([]); },
      };
    },
    // Middle-button pan: nothing in the project changes, only the view.
    pan() {
      let c;
      return {
        begin() { T.canvas.fitView(); actions.select([]); c = centre(); pe('pointerdown', c.x, c.y, { button: 1, buttons: 4 }); },
        step(i, n) { const a = (i / n) * Math.PI * 2; pe('pointermove', c.x + 220 * Math.sin(a), c.y + 130 * Math.sin(2 * a), { button: 1, buttons: 4 }); },
        end() { pe('pointerup', c.x, c.y, { button: 1 }); T.canvas.fitView(); },
      };
    },
    // Ctrl+wheel zoom in, then back out.
    zoom() {
      let c;
      return {
        begin() { T.canvas.fitView(); actions.select([]); c = centre(); },
        step(i, n) {
          target().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y, deltaY: i < n / 2 ? -40 : 40, ctrlKey: true }));
        },
        end() { T.canvas.fitView(); },
      };
    },
    // Mouse moving over the canvas with nothing pressed and nothing selected.
    hover() {
      let r;
      return {
        begin() { T.canvas.fitView(); actions.select([]); r = rect(); },
        step(i, n) {
          const a = (i / n) * Math.PI * 2;
          pe('pointermove', r.left + r.width * (0.5 + 0.35 * Math.sin(a)), r.top + r.height * (0.5 + 0.35 * Math.sin(3 * a)));
        },
        end() { stageEl.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1 })); },
      };
    },
    // Clicking through items (selection change only: no project change).
    select() {
      let ids;
      return {
        begin() { T.canvas.fitView(); ids = photoItems().map(it => it.id); },
        step(i) { actions.select([ids[(i * 7) % ids.length]]); },
        end() { actions.select([]); },
      };
    },
    // Dragging an inspector slider: one coalesced style edit per frame on the selected photo.
    liveEdit() {
      let id, before;
      return {
        begin() { T.canvas.fitView(); id = pick().id; actions.select([id]); before = store.getProject(); },
        step(i, n) { actions.updateItem(id, { style: { opacity: 0.6 + 0.4 * Math.abs(Math.sin((i / n) * Math.PI * 2)) } }, 'bench-live'); },
        end() { if (store.getProject() !== before && store.canUndo()) store.undo(); actions.select([]); },
      };
    },
    // Rubber-band selection growing across the whole canvas.
    marquee() {
      let r;
      return {
        begin() { T.canvas.fitView(); actions.select([]); r = rect(); pe('pointerdown', r.left + 6, r.top + 6, { buttons: 1 }); },
        step(i, n) {
          const t = 0.5 - 0.5 * Math.cos((i / n) * Math.PI * 2);
          pe('pointermove', r.left + 6 + (r.width - 12) * t + 4, r.top + 6 + (r.height - 12) * t + 4, { buttons: 1 });
        },
        end() { pe('pointerup', r.left + 6, r.top + 6); actions.select([]); },
      };
    },
  };

  // ------------------------------------------------------------------ work counters (separate pass; they add overhead)
  const counters = (() => {
    let c = null, restore = [];
    const patch = (obj, name, wrap) => {
      const orig = obj[name];
      if (typeof orig !== 'function') return;
      obj[name] = wrap(orig);
      restore.push(() => { obj[name] = orig; });
    };
    return {
      start() {
        c = { drawImage: 0, fillText: 0, shadowDraws: 0, docLayerDraws: 0, uiLayerDraws: 0, jsonStringify: 0, getBoundingClientRect: 0, panelMutations: 0, titleSets: 0, ipcCalls: 0, ipc: {} };
        restore = [];
        const dom = [...stageEl.querySelectorAll('.konvajs-content canvas')];
        const C = CanvasRenderingContext2D.prototype;
        const shadowed = (ctx) => ctx.shadowBlur > 0 || ctx.shadowOffsetX !== 0 || ctx.shadowOffsetY !== 0;
        patch(C, 'drawImage', o => function (...a) { c.drawImage++; if (shadowed(this)) c.shadowDraws++; return o.apply(this, a); });
        patch(C, 'fillText', o => function (...a) { c.fillText++; if (shadowed(this)) c.shadowDraws++; return o.apply(this, a); });
        patch(C, 'fill', o => function (...a) { if (shadowed(this)) c.shadowDraws++; return o.apply(this, a); });
        patch(C, 'clearRect', o => function (...a) {
          if (this.canvas === dom[0]) c.docLayerDraws++; else if (this.canvas === dom[1]) c.uiLayerDraws++;
          return o.apply(this, a);
        });
        patch(JSON, 'stringify', o => function (...a) { c.jsonStringify++; return o.apply(this, a); });
        patch(Element.prototype, 'getBoundingClientRect', o => function (...a) { c.getBoundingClientRect++; return o.apply(this, a); });
        const td = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
        if (td && td.set) {
          Object.defineProperty(document, 'title', { configurable: true, get() { return td.get.call(document); }, set(v) { c.titleSets++; td.set.call(document, v); } });
          restore.push(() => { delete document.title; });
        }
        const ti = window.__TAURI_INTERNALS__;
        if (ti) patch(ti, 'invoke', o => function (cmd, ...a) { c.ipcCalls++; c.ipc[cmd] = (c.ipc[cmd] || 0) + 1; return o.call(this, cmd, ...a); });
        const mo = new MutationObserver(rs => { c.panelMutations += rs.length; });
        for (const id of ['left', 'inspector', 'toolbar', 'status']) {
          const el = document.getElementById(id);
          if (el) mo.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
        }
        restore.push(() => { c.panelMutations += mo.takeRecords().length; mo.disconnect(); });
      },
      stop(n) {
        for (const r of restore.reverse()) { try { r(); } catch { /* property not configurable */ } }
        const out = {};
        for (const [k, v] of Object.entries(c)) if (typeof v === 'number') out[k] = v / n;
        out.ipc = c.ipc;
        c = null;
        return out;
      },
    };
  })();

  /**
   * Run a scenario for `n` frames. Timing pass (counting = false): frame intervals (rAF to rAF) and the synchronous
   * cost of each step (event handler + store commit + every listener; the Konva draw happens later in the frame and
   * is covered by the main-thread task time the runner reads over CDP). Counting pass: work per frame instead.
   */
  async function run(name, n, counting = false, idleMs = 0) {
    const make = scenarios[name];
    if (!make) throw new Error(`unknown scenario ${name}`);
    const sc = make();
    sc.begin();
    await frames(2);
    let long = 0;
    let po = null;
    try { po = new PerformanceObserver(l => { long += l.getEntries().length; }); po.observe({ entryTypes: ['longtask'] }); } catch { po = null; }
    if (counting) counters.start();
    const ts = [], hs = [];
    let last = await raf();
    for (let i = 0; i < n; i++) {
      await tick();
      const t = performance.now();
      sc.step(i, n);
      hs.push(performance.now() - t);
      const now = await raf();
      ts.push(now - last);
      last = now;
    }
    const counts = counting ? counters.stop(n) : null;
    if (po) { long += po.takeRecords().length; po.disconnect(); }
    sc.end();
    await frames(2);
    // a frame that took more than 1.5 refresh periods missed at least one vsync
    const droppedPct = idleMs > 0 ? (ts.filter(t => t > idleMs * 1.5).length / n) * 100 : 0;
    return { frames: n, frame: stats(ts), handler: stats(hs), droppedPct, longTasks: long, counts };
  }

  /** Frame interval with nothing happening (the display's refresh period as this window sees it). */
  async function idle(n = 60) {
    const ts = [];
    let last = await raf();
    for (let i = 0; i < n; i++) { const now = await raf(); ts.push(now - last); last = now; }
    return stats(ts).p50;
  }

  /** k separate undo steps on one photo (each a full project snapshot on the undo stack). Returns ms per commit. */
  function commits(k) {
    const id = pick().id;
    const t = performance.now();
    for (let i = 0; i < k; i++) { const f = store.getItem(id).frame; actions.setFrames([{ id, frame: { x: f.x + (i % 2 ? -3 : 3) } }]); }
    return (performance.now() - t) / k;
  }
  function undoAll(k) {
    const t = performance.now();
    let n = 0;
    for (; n < k && store.canUndo(); n++) store.undo();
    return n ? (performance.now() - t) / n : 0;
  }

  /** Frontend half of an export: build the request (text / calendar items are rasterised here, at output scale). */
  async function exportPrep() {
    const t = performance.now();
    const { req } = await T.buildExportRequest(store.getProject(), T.renderCtx, 'bench.jpg');
    const ms = performance.now() - t;
    const rasters = req.layers.filter(l => l.kind === 'raster');
    return { ms, layers: req.layers.length, rasters: rasters.length, rasterMB: rasters.reduce((s, l) => s + l.pngBase64.length, 0) / 1e6, longEdge: req.longEdge };
  }

  /**
   * A fixed, app-independent CPU workload (best of 5). Stored with the results: if it differs between two result
   * sets, the machine was in a different state (load, power mode, core type) and timings are not comparable.
   */
  function calibrate() {
    const data = Array.from({ length: 2000 }, (_, i) => ({ id: `i${i}`, frame: { x: i, y: i * 2, w: 300, h: 200, rotation: 0 }, name: `item ${i}` }));
    let best = Infinity, n = 0;
    for (let r = 0; r < 5; r++) {
      const t = performance.now();
      for (let k = 0; k < 20; k++) n += JSON.parse(JSON.stringify(data)).length + structuredClone(data).length;
      best = Math.min(best, performance.now() - t);
    }
    return n > 0 ? best : 0;
  }

  const info = () => ({
    mode: window.__TAURI_INTERNALS__ ? 'tauri' : 'browser', userAgent: navigator.userAgent, dpr: window.devicePixelRatio,
    window: [window.innerWidth, window.innerHeight], stage: [Math.round(rect().width), Math.round(rect().height)],
    visibility: document.visibilityState,
  });

  window.__bench = { setup, group, run, idle, calibrate, commits, undoAll, exportPrep, info, scenarios: Object.keys(scenarios) };
  return 'ok';
})()
