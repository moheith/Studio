/**
 * In-browser TypeScript / JSX / TSX / React bundler powered by esbuild-wasm.
 * Lazy-loaded ONLY when a project contains .ts, .tsx, or .jsx files (zero cost for plain HTML/JS games).
 * Also injects the full Yulya Studio origin-pinned runtime bridge so screensharing, AI vision,
 * Cover Snapshots, Click-to-Edit, Perf HUD, REPL, and console logs work seamlessly on React/TS projects!
 */
import type * as EsbuildTypes from 'esbuild-wasm'

let esbuildInitPromise: Promise<typeof EsbuildTypes> | null = null

const FALLBACK_ESBUILD_VERSION = '0.28.2'

export function projectNeedsTranspile(files: Record<string, string>): boolean {
  const tsPaths = Object.keys(files).filter((name) => /\.(tsx|ts|jsx)$/i.test(name) && !/\.d\.ts$/i.test(name))
  if (tsPaths.length === 0) return false
  const indexHtml = files['index.html'] || ''
  if (/<script\b[^>]*\bsrc=["'][^"']+\.(?:tsx|ts|jsx)(?:\?[^"']*)?["']/i.test(indexHtml)) {
    return true
  }
  // If index.html already loads a local .js file (and no .ts/.tsx/.jsx script), keep plain JS runtime
  if (/<script\b[^>]*\bsrc=["'](?!https?:\/\/|\/\/)[^"']+\.m?js(?:\?[^"']*)?["']/i.test(indexHtml)) {
    return false
  }
  return true
}

async function getEsbuild(): Promise<typeof EsbuildTypes> {
  if (!esbuildInitPromise) {
    esbuildInitPromise = (async () => {
      const mod = await import('esbuild-wasm')
      const ver = mod.version || FALLBACK_ESBUILD_VERSION
      await mod.initialize({ wasmURL: `https://cdn.jsdelivr.net/npm/esbuild-wasm@${ver}/esbuild.wasm`, worker: true })
      return mod
    })().catch((err) => {
      esbuildInitPromise = null
      throw err
    })
  }
  return esbuildInitPromise
}

function resolveVirtualPath(fromFile: string, specifier: string, files: Record<string, string>): string | null {
  const isRootRel = specifier.startsWith('/')
  const baseDir = !isRootRel && fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : ''
  const rawParts = `${baseDir ? baseDir + '/' : ''}${specifier.replace(/^\//, '')}`.split('/')
  const resolved: string[] = []
  for (const part of rawParts) {
    if (!part || part === '.') continue
    if (part === '..') resolved.pop()
    else resolved.push(part)
  }
  const base = resolved.join('/')
  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}.jsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
    `${base}/index.jsx`,
    `${base}/index.js`,
  ]
  for (const cand of candidates) {
    if (cand in files) return cand
  }
  return null
}

function inferLoader(path: string): EsbuildTypes.Loader {
  const lp = path.toLowerCase()
  if (lp.endsWith('.tsx')) return 'tsx'
  if (lp.endsWith('.ts')) return 'ts'
  if (lp.endsWith('.jsx')) return 'jsx'
  if (lp.endsWith('.css')) return 'css'
  if (lp.endsWith('.json')) return 'json'
  if (/\.(glsl|vert|frag|txt|md|svg|csv|obj|mtl)$/.test(lp)) return 'text'
  return 'js'
}

function normalizeAssetBase(assetBaseUrl?: string): string {
  const cleanBase = (assetBaseUrl || '').trim()
  if (!cleanBase || !/^https?:\/\//i.test(cleanBase)) return ''
  return cleanBase.endsWith('/') ? cleanBase : `${cleanBase}/`
}

function rewriteRelativeAssetsInCss(css: string, assetBaseUrl?: string): string {
  const baseHref = normalizeAssetBase(assetBaseUrl)
  if (!baseHref || !css) return css
  const resolveRel = (raw: string): string => {
    const t = raw.trim()
    if (!t || /^(?:https?:|\/\/|data:|blob:|mailto:|javascript:|#)/i.test(t)) return raw
    return `${baseHref}${t.replace(/^\.?\//, '')}`
  }
  return css.replace(/(?<![A-Za-z0-9_$-])url\(\s*(["']?)([^)"']+)\1\s*\)/gi, (full, quote, val) => {
    const resolved = resolveRel(val)
    return resolved === val ? full : `url(${quote}${resolved}${quote})`
  })
}

function rewriteRelativeAssetsInHtml(html: string, assetBaseUrl?: string): string {
  const baseHref = normalizeAssetBase(assetBaseUrl)
  if (!baseHref) return html
  const resolveRel = (raw: string): string => {
    const t = raw.trim()
    if (!t || /^(?:https?:|\/\/|data:|blob:|mailto:|javascript:|#)/i.test(t)) return raw
    return `${baseHref}${t.replace(/^\.?\//, '')}`
  }
  // Split around <script>...</script> blocks so JavaScript (e.g. canvas.toDataURL / URL.revokeObjectURL) is NEVER touched!
  return html
    .split(/(<script\b[^<>]*>[\s\S]*?<\/script>)/gi)
    .map((chunk, idx) => {
      if (idx % 2 === 1) return chunk
      let seg = chunk.replace(
        /(<(?:img|audio|video|source|link|track)\b[^<>]*\b(?:src|href)=)(["'])([^"'<>]+)\2/gi,
        (_full, prefix, quote, val) => `${prefix}${quote}${resolveRel(val)}${quote}`,
      )
      seg = seg.replace(/(<style\b[^<>]*>)([\s\S]*?)(<\/style>)/gi, (_full, open, cssBody, close) => {
        return `${open}${rewriteRelativeAssetsInCss(cssBody, baseHref)}${close}`
      })
      return seg
    })
    .join('')
}

function buildSrcdocBridgeScript(parentOrigin: string, assetBaseUrl?: string): string {
  const safeOrigin = JSON.stringify(parentOrigin || '*')
  const safeAssetBase = JSON.stringify(normalizeAssetBase(assetBaseUrl))
  return `
<script src="https://cdn.jsdelivr.net/npm/modern-screenshot@4.7.0/dist/index.js" defer></script>
<script>
(function() {
  // Resolve relative fetch/Image/Audio URLs against isolated play origin without violating Studio CSP base-uri 'self'
  var ASSET_BASE = ${safeAssetBase};
  function resolveAssetUrl(raw) {
    if (!ASSET_BASE || typeof raw !== 'string') return raw;
    var s = raw.trim();
    if (!s || s.indexOf('//') === 0 || /^(?:https?:|data:|blob:|about:|javascript:|mailto:|#)/i.test(s)) return raw;
    if (s.indexOf('./') === 0) s = s.slice(2);
    while (s.charAt(0) === '/') s = s.slice(1);
    return ASSET_BASE + s;
  }
  if (ASSET_BASE) {
    try {
      var _origFetch = window.fetch;
      if (typeof _origFetch === 'function') {
        window.fetch = function(input, init) {
          if (typeof input === 'string') return _origFetch.call(window, resolveAssetUrl(input), init);
          return _origFetch.call(window, input, init);
        };
      }
      var _origAudio = window.Audio;
      if (typeof _origAudio === 'function') {
        window.Audio = function(src) { return new _origAudio(typeof src === 'string' ? resolveAssetUrl(src) : src); };
        window.Audio.prototype = _origAudio.prototype;
      }
      [HTMLImageElement, HTMLAudioElement, HTMLVideoElement, HTMLSourceElement].forEach(function(Ctor) {
        if (!Ctor || !Ctor.prototype) return;
        var desc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'src');
        if (desc && desc.set && desc.configurable) {
          Object.defineProperty(Ctor.prototype, 'src', {
            get: desc.get,
            set: function(v) { desc.set.call(this, typeof v === 'string' ? resolveAssetUrl(v) : v); },
            configurable: true
          });
        }
      });
    } catch (_assetErr) {}
  }
  // Opaque-origin srcDoc polyfill for localStorage & sessionStorage so games never crash with SecurityError
  try {
    var _lsProbe = window.localStorage;
    _lsProbe.getItem('__yulya_probe');
  } catch (_storageErr) {
    var _mkMemStore = function() {
      var _m = Object.create(null);
      return {
        get length() { return Object.keys(_m).length; },
        key: function(i) { return Object.keys(_m)[i] || null; },
        getItem: function(k) { return Object.prototype.hasOwnProperty.call(_m, String(k)) ? _m[String(k)] : null; },
        setItem: function(k, v) { _m[String(k)] = String(v); },
        removeItem: function(k) { delete _m[String(k)]; },
        clear: function() { _m = Object.create(null); }
      };
    };
    try { Object.defineProperty(window, 'localStorage', { value: _mkMemStore(), configurable: true }); } catch(_) {}
    try { Object.defineProperty(window, 'sessionStorage', { value: _mkMemStore(), configurable: true }); } catch(_) {}
  }
  var TARGET_ORIGIN = ${safeOrigin};
  function postToHost(payload) {
    if (!TARGET_ORIGIN || window.parent === window) return;
    try { window.parent.postMessage(payload, TARGET_ORIGIN); } catch (e) {}
  }
  window.YulyaSDK = {
    submitScore: function(score, meta) {
      var n = Number(score);
      if (!isFinite(n)) return;
      var normMeta = typeof meta === 'string' ? { player_name: meta.slice(0, 24) } : (meta && typeof meta === 'object' ? meta : {});
      postToHost({ type: 'yulya:submit-score', score: n, meta: normMeta });
    }
  };
  try {
    var _origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, attribs) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        attribs = Object.assign({}, attribs, { preserveDrawingBuffer: true });
      }
      return _origGetContext.call(this, type, attribs);
    };
  } catch (e) {}
  var recentLogs = [];
  function pushLog(level, msg) {
    recentLogs.push({ level: level, message: String(msg).slice(0, 600), ts: Date.now() });
    if (recentLogs.length > 40) recentLogs.shift();
  }
  window.addEventListener('error', function(e) {
    var msg = (e.message || 'Script error') + (e.lineno ? ' (line ' + e.lineno + ')' : '');
    pushLog('error', msg);
    postToHost({ type: 'yulya:game-error', message: msg, filename: e.filename || '', lineno: e.lineno || 0, colno: e.colno || 0 });
  });
  window.addEventListener('unhandledrejection', function(e) {
    var reason = e.reason && (e.reason.message || e.reason.stack || e.reason) || 'unknown error';
    var msg = 'Unhandled Promise Rejection: ' + reason;
    pushLog('error', msg);
    postToHost({ type: 'yulya:game-error', message: msg, filename: '', lineno: 0 });
  });
  try {
    var _fmt = function(args) {
      return Array.prototype.slice.call(args).map(function(a) {
        if (typeof a === 'object' && a !== null) { try { return JSON.stringify(a); } catch(_) { return String(a); } }
        return String(a);
      }).join(' ');
    };
    var _ol = console.log; console.log = function() { _ol.apply(console, arguments); var m = _fmt(arguments); pushLog('log', m); postToHost({ type: 'yulya:game-log', level: 'log', message: m }); };
    var _ow = console.warn; console.warn = function() { _ow.apply(console, arguments); var m = _fmt(arguments); pushLog('warn', m); postToHost({ type: 'yulya:game-log', level: 'warn', message: m }); };
    var _oe = console.error; console.error = function() { _oe.apply(console, arguments); var m = _fmt(arguments); pushLog('error', m); postToHost({ type: 'yulya:game-log', level: 'error', message: m }); };
  } catch (e) {}
  function collectInteractiveDom() {
    var items = [];
    try {
      var nodes = document.querySelectorAll('button, a, input, select, canvas, [role="button"]');
      for (var i = 0; i < nodes.length && items.length < 30; i++) {
        var el = nodes[i]; var r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        var sel = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0,2).join('.') : '');
        items.push({ tag: el.tagName.toLowerCase(), selector: sel, text: (el.innerText || el.value || '').trim().slice(0, 60), x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), w: Math.round(r.width), h: Math.round(r.height) });
      }
    } catch (e) {}
    return items;
  }
  var pickerActive = false; var pickerBox = null;
  function ensurePickerBox() {
    if (pickerBox) return pickerBox;
    pickerBox = document.createElement('div');
    pickerBox.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #8b5cf6;background:rgba(139,92,246,0.16);border-radius:4px;display:none;transition:all 60ms ease;';
    document.documentElement.appendChild(pickerBox);
    return pickerBox;
  }
  document.addEventListener('mousemove', function(ev) {
    if (!pickerActive) return;
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || el === pickerBox) return;
    var r = el.getBoundingClientRect(); var box = ensurePickerBox();
    box.style.display = 'block'; box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
  }, true);
  document.addEventListener('click', function(ev) {
    if (!pickerActive) return;
    ev.preventDefault(); ev.stopPropagation();
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    pickerActive = false;
    if (pickerBox) pickerBox.style.display = 'none';
    if (el) {
      var cs = window.getComputedStyle(el);
      var sel = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0,3).join('.') : '');
      postToHost({ type: 'yulya:element-picked', element: { selector: sel, tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 120), styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize } } });
    }
  }, true);
  var perfRunning = false; var perfFrames = 0; var perfLast = performance.now();
  function perfTick(now) {
    if (!perfRunning) return;
    perfFrames++;
    if (now - perfLast >= 1000) {
      var fps = Math.round((perfFrames * 1000) / (now - perfLast));
      var memMb = (performance.memory && performance.memory.usedJSHeapSize) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
      postToHost({ type: 'yulya:perf-stats', fps: fps, memMb: memMb, domNodes: document.getElementsByTagName('*').length });
      perfFrames = 0; perfLast = now;
    }
    requestAnimationFrame(perfTick);
  }
  var activeKeys = {}; var activeTimers = [];
  function releaseAllKeys() {
    var relTarget = (document.activeElement && document.activeElement.isConnected && document.activeElement !== document.body) ? document.activeElement : (document.querySelector('canvas') || document.body || window);
    for (var k in activeKeys) {
      if (activeKeys[k]) {
        try {
          var ev = new KeyboardEvent('keyup', { key: k, code: activeKeys[k], bubbles: true, cancelable: true, composed: true });
          relTarget.dispatchEvent(ev);
        } catch(_) {}
      }
    }
    activeKeys = {}; activeTimers.forEach(clearTimeout); activeTimers = [];
  }
  window.addEventListener('blur', releaseAllKeys);
  document.addEventListener('visibilitychange', function() { if (document.hidden) releaseAllKeys(); });
  function resolveKeyCode(key) {
    if (!key) return { key: ' ', code: 'Space', keyCode: 32 };
    var k = String(key); var lk = k.toLowerCase();
    if (lk === ' ' || lk === 'space') return { key: ' ', code: 'Space', keyCode: 32 };
    if (lk === 'enter') return { key: 'Enter', code: 'Enter', keyCode: 13 };
    if (lk === 'escape' || lk === 'esc') return { key: 'Escape', code: 'Escape', keyCode: 27 };
    if (lk === 'shift') return { key: 'Shift', code: 'ShiftLeft', keyCode: 16 };
    if (lk === 'control' || lk === 'ctrl') return { key: 'Control', code: 'ControlLeft', keyCode: 17 };
    if (lk === 'arrowup' || lk === 'up') return { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 };
    if (lk === 'arrowdown' || lk === 'down') return { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 };
    if (lk === 'arrowleft' || lk === 'left') return { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 };
    if (lk === 'arrowright' || lk === 'right') return { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 };
    if (k.length === 1 && /[a-zA-Z]/.test(k)) return { key: k, code: 'Key' + k.toUpperCase(), keyCode: k.toUpperCase().charCodeAt(0) };
    if (k.length === 1 && /[0-9]/.test(k)) return { key: k, code: 'Digit' + k, keyCode: k.charCodeAt(0) };
    return { key: k, code: k, keyCode: 0 };
  }
  function notifyReady() {
    try {
      postToHost({ type: 'yulya:bridge-ready', title: document.title || '', width: window.innerWidth, height: window.innerHeight, hasCanvas: document.querySelectorAll('canvas').length > 0, domNodes: document.getElementsByTagName('*').length });
    } catch(_) {}
  }
  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', notifyReady); }
  else { setTimeout(notifyReady, 0); }
  window.addEventListener('load', notifyReady);
  window.addEventListener('message', function(e) {
    if (TARGET_ORIGIN !== '*' && e.origin !== TARGET_ORIGIN) return;
    if (!e.data || typeof e.data !== 'object') return;
    if (e.data.type === 'yulya:release-all-keys') { releaseAllKeys(); return; }
    if (e.data.type === 'yulya:set-picker') { pickerActive = !!e.data.active; if (!pickerActive && pickerBox) pickerBox.style.display = 'none'; return; }
    if (e.data.type === 'yulya:set-perf') {
      var want = !!e.data.active;
      if (want && !perfRunning) { perfRunning = true; perfFrames = 0; perfLast = performance.now(); requestAnimationFrame(perfTick); }
      else if (!want) { perfRunning = false; }
      return;
    }
    if (e.data.type === 'yulya:get-state') {
      var canvases = Array.prototype.slice.call(document.querySelectorAll('canvas')).map(function(c) { return { id: c.id || '', width: c.width, height: c.height, clientW: c.clientWidth, clientH: c.clientHeight }; });
      postToHost({ type: 'yulya:state-snapshot', reqId: e.data.reqId, title: document.title || '', width: window.innerWidth, height: window.innerHeight, canvases: canvases, domElements: collectInteractiveDom(), consoleLogs: recentLogs.slice(-30), consoleErrors: recentLogs.filter(function(l) { return l.level === 'error' || l.level === 'warn'; }).slice(-15), textSnippet: (document.body && document.body.innerText ? document.body.innerText.trim().slice(0, 1200) : '') });
      return;
    }
    if (e.data.type === 'yulya:eval-code') {
      var evalId = e.data.evalId;
      function fmtVal(v) { if (v === undefined) return 'undefined'; try { return typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v); } catch(_) { return String(v); } }
      try {
        var rawCode = String(e.data.code || '');
        var res;
        if (/\\bawait\\b/.test(rawCode)) {
          var asyncFn;
          try { asyncFn = new Function('return (async function(){ return (' + rawCode + '); })()'); }
          catch (_) { asyncFn = new Function('return (async function(){ ' + rawCode + ' })()'); }
          res = asyncFn();
        } else {
          res = (0, eval)(rawCode);
        }
        if (res && typeof res.then === 'function') {
          res.then(function(val) { postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: true, output: fmtVal(val) }); })
             .catch(function(err) { postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: false, output: String(err && err.message || err) }); });
        } else {
          postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: true, output: fmtVal(res) });
        }
      } catch (err) {
        postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: false, output: String(err && err.message || err) });
      }
      return;
    }
    if (e.data.type === 'yulya:simulate-input') {
      var d = e.data; var kind = d.inputKind || 'click';
      if (kind === 'keydown' || kind === 'keyup' || kind === 'keypress') {
        var mapped = resolveKeyCode(d.key);
        var kev = new KeyboardEvent(kind, { key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, which: mapped.keyCode, bubbles: true, cancelable: true, composed: true });
        var kt = (document.activeElement && document.activeElement.isConnected && document.activeElement !== document.body) ? document.activeElement : (document.querySelector('canvas') || document.body || window);
        try { kt.dispatchEvent(kev); } catch(_) { try { window.dispatchEvent(kev); } catch(_2) {} }
        if (kind === 'keydown') {
          activeKeys[mapped.key] = mapped.code;
          if (d.duration_ms && d.duration_ms > 0) {
            var tid = setTimeout(function() {
              delete activeKeys[mapped.key];
              var upEv = new KeyboardEvent('keyup', { key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, which: mapped.keyCode, bubbles: true, cancelable: true, composed: true });
              var upTarget = (kt && kt.isConnected) ? kt : (document.body || window);
              try { upTarget.dispatchEvent(upEv); } catch(_) {}
              postToHost({ type: 'yulya:input-held-released', key: mapped.key });
            }, d.duration_ms);
            activeTimers.push(tid);
          }
        } else if (kind === 'keyup') { delete activeKeys[mapped.key]; }
        return;
      }
      if (kind === 'type') {
        var inp = null;
        if (d.selector) { try { inp = document.querySelector(d.selector); } catch (_) {} }
        if (!inp) inp = document.activeElement;
        if (inp && (inp.tagName === 'INPUT' || inp.tagName === 'TEXTAREA' || inp.isContentEditable)) {
          try {
            inp.focus();
            var valStr = String(d.text || '');
            if (inp.isContentEditable) { inp.textContent = valStr; }
            else {
              var proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              var setter = Object.getOwnPropertyDescriptor(proto, 'value');
              if (setter && setter.set) setter.set.call(inp, valStr); else inp.value = valStr;
            }
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
          } catch(_) {}
        }
        return;
      }
      if (kind === 'scroll') {
        var sx = Number(d.deltaX || 0), sy = Number(d.deltaY || 240);
        var scEl = null;
        if (d.selector) { try { scEl = document.querySelector(d.selector); } catch (_) {} }
        scEl = scEl || document.elementFromPoint(d.x || window.innerWidth/2, d.y || window.innerHeight/2) || document.body;
        try { scEl.dispatchEvent(new WheelEvent('wheel', { deltaX: sx, deltaY: sy, clientX: d.x || window.innerWidth/2, clientY: d.y || window.innerHeight/2, bubbles: true, cancelable: true })); } catch(_) {}
        try { window.scrollBy(sx, sy); } catch(_) {}
        return;
      }
      if (kind === 'touchstart' || kind === 'touchmove' || kind === 'touchend') {
        var tx = typeof d.x === 'number' ? d.x : (window.innerWidth / 2);
        var ty = typeof d.y === 'number' ? d.y : (window.innerHeight / 2);
        var tTarget = document.elementFromPoint(tx, ty) || document.body;
        try {
          var touch = new Touch({ identifier: Date.now(), target: tTarget, clientX: tx, clientY: ty, pageX: tx, pageY: ty, screenX: tx, screenY: ty });
          tTarget.dispatchEvent(new TouchEvent(kind, { touches: kind === 'touchend' ? [] : [touch], targetTouches: kind === 'touchend' ? [] : [touch], changedTouches: [touch], bubbles: true, cancelable: true }));
        } catch(_) {
          var fbKind = kind === 'touchstart' ? 'mousedown' : (kind === 'touchend' ? 'mouseup' : 'mousemove');
          try { tTarget.dispatchEvent(new MouseEvent(fbKind, { clientX: tx, clientY: ty, bubbles: true, cancelable: true })); } catch(_2) {}
        }
        return;
      }
      if (kind === 'drag') {
        var x1 = Number(d.x || 100), y1 = Number(d.y || 100), x2 = Number(d.toX || 300), y2 = Number(d.toY || 100);
        var steps = Math.max(4, Math.min(20, Number(d.steps || 10)));
        var dt = null;
        if (d.selector) { try { dt = document.querySelector(d.selector); } catch (_) {} }
        dt = dt || document.elementFromPoint(x1, y1) || document.querySelector('canvas') || document.body;
        try { dt.dispatchEvent(new PointerEvent('pointerdown', { clientX: x1, clientY: y1, button: 0, buttons: 1, bubbles: true })); } catch(_) {}
        try { dt.dispatchEvent(new MouseEvent('mousedown', { clientX: x1, clientY: y1, button: 0, buttons: 1, bubbles: true })); } catch(_) {}
        for (var si = 1; si <= steps; si++) {
          (function(idx) {
            var mx = x1 + ((x2 - x1) * idx) / steps, my = y1 + ((y2 - y1) * idx) / steps;
            var dragTid = setTimeout(function() {
              try { dt.dispatchEvent(new PointerEvent('pointermove', { clientX: mx, clientY: my, buttons: 1, bubbles: true })); } catch(_) {}
              try { dt.dispatchEvent(new MouseEvent('mousemove', { clientX: mx, clientY: my, buttons: 1, bubbles: true })); } catch(_) {}
              if (idx === steps) {
                try { dt.dispatchEvent(new PointerEvent('pointerup', { clientX: x2, clientY: y2, button: 0, bubbles: true })); } catch(_) {}
                try { dt.dispatchEvent(new MouseEvent('mouseup', { clientX: x2, clientY: y2, button: 0, bubbles: true })); } catch(_) {}
              }
            }, idx * 18);
            activeTimers.push(dragTid);
          })(si);
        }
        return;
      }
      var x = typeof d.x === 'number' ? d.x : (window.innerWidth / 2);
      var y = typeof d.y === 'number' ? d.y : (window.innerHeight / 2);
      var target = null;
      if (d.selector) { try { target = document.querySelector(d.selector); } catch (_) {} }
      if (!target && d.text) {
        var needle = String(d.text).toLowerCase().trim();
        function findBestTextNode(selectorList, pickDeepest) {
          var els = document.querySelectorAll(selectorList);
          var exactBest = null, subBest = null, bestArea = Infinity;
          for (var i = 0; i < els.length; i++) {
            var elC = els[i];
            var rc = elC.getBoundingClientRect();
            if (rc.width < 2 || rc.height < 2) continue;
            var t = (elC.innerText || elC.value || elC.textContent || '').toLowerCase().trim();
            var area = rc.width * rc.height;
            if (t === needle) {
              if (!pickDeepest) return elC;
              if (!exactBest || area <= bestArea) { exactBest = elC; bestArea = area; }
            } else if (needle.length >= 2 && t.indexOf(needle) !== -1) {
              if (!pickDeepest && !subBest) subBest = elC;
              else if (pickDeepest && (!subBest || area <= bestArea)) { subBest = elC; bestArea = area; }
            }
          }
          return exactBest || subBest;
        }
        target = findBestTextNode('button, a, input, select, [role="button"]', false) || findBestTextNode('h1, h2, h3, h4, span, p, div', true);
      }
      if (target && typeof target.closest === 'function') { var btn = target.closest('button, a, input, [role="button"]'); if (btn) target = btn; }
      if (target) { var r = target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.top + r.height / 2; postToHost({ type: 'yulya:target-located', x: x, y: y, label: d.label || d.text || d.selector || 'Element' }); }
      else { target = document.elementFromPoint(x, y) || document.body; }
      var button = d.button || 0;
      if (kind === 'mousedown' || kind === 'mouseup' || kind === 'mousemove') {
        try { target.dispatchEvent(new PointerEvent(kind === 'mousedown' ? 'pointerdown' : (kind === 'mouseup' ? 'pointerup' : 'pointermove'), { clientX: x, clientY: y, button: button, buttons: kind === 'mousedown' ? 1 : 0, bubbles: true, cancelable: true })); } catch(_) {}
        try { target.dispatchEvent(new MouseEvent(kind, { clientX: x, clientY: y, button: button, buttons: kind === 'mousedown' ? 1 : 0, bubbles: true, cancelable: true })); } catch(_) {}
      } else if (kind === 'click') {
        try { target.focus && target.focus(); } catch (_) {}
        if (target.tagName && target.tagName !== 'CANVAS' && typeof target.click === 'function') {
          try { target.click(); } catch (_) { try { target.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true })); } catch(_2) {} }
        } else {
          try { target.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true })); } catch(_) {}
        }
      } else {
        try { target.dispatchEvent(new MouseEvent(kind, { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true })); } catch(_) {}
      }
      return;
    }
    if (e.data.type === 'yulya:capture-screen') {
      var reqId = e.data.reqId;
      var domItems = collectInteractiveDom();
      var errors = recentLogs.filter(function(l) { return l.level === 'error' || l.level === 'warn'; }).slice(-15);
      var bg = '#0f172a';
      try { var comp = window.getComputedStyle(document.body).backgroundColor; if (comp && comp !== 'transparent' && comp !== 'rgba(0, 0, 0, 0)') bg = comp; } catch (_) {}
      var settled = false;
      function sendCap(du, w, h) {
        if (settled) return;
        settled = true;
        postToHost({ type: 'yulya:screen-captured', reqId: reqId, dataUrl: du || '', hasCanvas: !!(du && du.length > 500), width: w || window.innerWidth, height: h || window.innerHeight, domElements: domItems, consoleErrors: errors });
      }
      function tryCanvasCap() {
        var canvases = Array.prototype.slice.call(document.querySelectorAll('canvas'));
        var ranked = [];
        for (var ci = 0; ci < canvases.length; ci++) {
          var c = canvases[ci];
          try {
            var cs = window.getComputedStyle(c);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
            var r = c.getBoundingClientRect();
            var visW = r.width || c.clientWidth || c.width || 0;
            var visH = r.height || c.clientHeight || c.height || 0;
            if (visW > 20 && visH > 20) ranked.push({ el: c, area: visW * visH });
          } catch(_c0) {}
        }
        ranked.sort(function(a, b) { return b.area - a.area; });
        for (var ri = 0; ri < ranked.length; ri++) {
          var elC = ranked[ri].el;
          try {
            var off = document.createElement('canvas'); off.width = 960; off.height = 540;
            var octx = off.getContext('2d');
            if (octx) {
              octx.fillStyle = bg; octx.fillRect(0, 0, 960, 540);
              var srcW = elC.width || elC.clientWidth || 960; var srcH = elC.height || elC.clientHeight || 540;
              var sc = Math.max(960 / srcW, 540 / srcH);
              var dw = srcW * sc, dh = srcH * sc;
              octx.drawImage(elC, (960 - dw) / 2, (540 - dh) / 2, dw, dh);
              var du = off.toDataURL('image/jpeg', 0.84);
              if (du && du.length > 500) return du;
            }
          } catch(_) {}
        }
        return '';
      }
      function fallbackCap() {
        var cUrl = tryCanvasCap();
        sendCap(cUrl, cUrl ? 960 : window.innerWidth, cUrl ? 540 : window.innerHeight);
      }
      requestAnimationFrame(function() {
        var ms = window.modernScreenshot;
        if (!ms) { fallbackCap(); return; }
        var capTimer = setTimeout(fallbackCap, 1800);
        if (typeof ms.createContext === 'function' && typeof ms.domToDataUrl === 'function') {
          ms.createContext(document.body, { type: 'image/jpeg', quality: 0.82, scale: 0.75, backgroundColor: bg, width: window.innerWidth, height: window.innerHeight, autoDestruct: true })
            .then(function(ctx) {
              ctx.sandbox = { contentWindow: null, remove: function() {} };
              return ms.domToDataUrl(ctx);
            })
            .then(function(du) { clearTimeout(capTimer); if (du && du.length > 500) sendCap(du); else fallbackCap(); })
            .catch(function() { clearTimeout(capTimer); fallbackCap(); });
        } else if (typeof ms.domToJpeg === 'function') {
          ms.domToJpeg(document.body, { quality: 0.82, scale: 0.75, backgroundColor: bg, width: window.innerWidth, height: window.innerHeight })
            .then(function(du) { clearTimeout(capTimer); if (du && du.length > 500) sendCap(du); else fallbackCap(); })
            .catch(function() { clearTimeout(capTimer); fallbackCap(); });
        } else { clearTimeout(capTimer); fallbackCap(); }
      });
    }
  });
})();
</script>`
}

export type BundleResult = {
  ok: true
  html: string
  buildMs: number
} | {
  ok: false
  error: string
}

/**
 * Compile a project containing .ts/.tsx/.jsx entrypoints into a self-contained HTML preview document
 * with bare npm imports resolved via esm.sh and the Yulya Studio runtime bridge injected.
 */
export async function bundleProjectToHtml(files: Record<string, string>, parentOrigin?: string, assetBaseUrl?: string): Promise<BundleResult> {
  const start = performance.now()
  const indexHtml = files['index.html'] || '<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="root"></div></body></html>'

  const scriptTagMatch = indexHtml.match(/<script\b[^>]*src=["']([^"']+\.(?:tsx|ts|jsx))(?:\?[^"']*)?["'][^>]*>\s*<\/script>/i)
  const tsCandidates = Object.keys(files).filter((k) => /\.(tsx|ts|jsx)$/i.test(k) && !/\.d\.ts$/i.test(k)).sort()
  const entryPath =
    (scriptTagMatch && scriptTagMatch[1].replace(/^\.?\//, '')) ||
    ['main.tsx', 'src/main.tsx', 'index.tsx', 'src/index.tsx', 'App.tsx', 'src/App.tsx', 'app.ts', 'main.ts', 'src/main.ts', 'index.ts'].find((k) => k in files) ||
    tsCandidates[0]

  if (!entryPath || !(entryPath in files)) {
    return { ok: true, html: buildLocalPreviewFallbackHtml(files, parentOrigin, assetBaseUrl), buildMs: 0 }
  }

  const usesReact = Object.keys(files).some(
    (k) => /\.(tsx|jsx)$/i.test(k) || /\bfrom\s+['"]react(?:-dom)?(?:\/|['"])/.test(files[k] || ''),
  )

  try {
    const esbuild = await getEsbuild()
    const virtualPlugin: EsbuildTypes.Plugin = {
      name: 'yulya-virtual-fs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === 'entry-point') {
            return { path: args.path, namespace: 'yulya-vfs' }
          }
          if (args.path.startsWith('http://') || args.path.startsWith('https://')) {
            return { path: args.path, external: true }
          }
          if (args.path.startsWith('./') || args.path.startsWith('../') || args.path.startsWith('/')) {
            const found = resolveVirtualPath(args.importer, args.path, files)
            if (found) return { path: found, namespace: 'yulya-vfs' }
            return { errors: [{ text: `Cannot resolve relative import '${args.path}' from '${args.importer}'` }] }
          }
          const isReactPkg = args.path === 'react' || args.path.startsWith('react/') || args.path === 'react-dom' || args.path.startsWith('react-dom/')
          let mapped: string
          if (isReactPkg) {
            mapped = `https://esm.sh/${args.path.replace(/^react(?=\/|$)/, 'react@18.3.1').replace(/^react-dom(?=\/|$)/, 'react-dom@18.3.1')}`
          } else {
            const sep = args.path.includes('?') ? '&' : '?'
            mapped = `https://esm.sh/${args.path}${usesReact ? `${sep}deps=react@18.3.1,react-dom@18.3.1` : ''}`
          }
          return { path: mapped, external: true }
        })

        build.onLoad({ filter: /.*/, namespace: 'yulya-vfs' }, (args) => {
          if (/\.(png|jpe?g|webp|gif|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf|glb|gltf)$/i.test(args.path)) {
            const base = normalizeAssetBase(assetBaseUrl)
            const assetUrl = base ? `${base}${args.path.replace(/^\.?\//, '')}` : args.path
            return { contents: `export default ${JSON.stringify(assetUrl)};`, loader: 'js' }
          }
          const contents = files[args.path] ?? ''
          return { contents, loader: inferLoader(args.path) }
        })
      },
    }

    const result = await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      target: ['es2020'],
      write: false,
      plugins: [virtualPlugin],
    })

    const jsOut = result.outputFiles.find((f) => f.path.endsWith('.js') || !f.path.endsWith('.css'))?.text || ''
    const cssOut = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text || ''
    const safeJs = jsOut.replace(/<\/script>/gi, '<\\/script>')
    const safeCss = rewriteRelativeAssetsInCss(cssOut.replace(/<\/style>/gi, '<\\/style>'), assetBaseUrl)
    const normAsset = (p: string) => p.split('?')[0].split('#')[0].replace(/^\.?\//, '')

    // Match <link> stylesheets regardless of whether rel or href comes first
    let outHtml = indexHtml.replace(/<link\b[^>]*>/gi, (full) => {
      if (!/\brel=["']stylesheet["']/i.test(full)) return full
      const hrefM = full.match(/\bhref=["']([^"']+)["']/i)
      if (!hrefM) return full
      const cleanHref = normAsset(hrefM[1])
      if (cleanHref in files) {
        const inlineCss = rewriteRelativeAssetsInCss(files[cleanHref].replace(/<\/style>/gi, '<\\/style>'), assetBaseUrl)
        return `<style>\n${inlineCss}\n</style>`
      }
      return full
    })

    const bridgeTag = buildSrcdocBridgeScript(parentOrigin || (typeof window !== 'undefined' ? window.location.origin : '*'), assetBaseUrl)
    outHtml = rewriteRelativeAssetsInHtml(outHtml, assetBaseUrl)
    const headPayload = `${bridgeTag}\n${safeCss ? `<style>\n${safeCss}\n</style>\n` : ''}`
    if (/<head(?:\s[^<>]*)?>/i.test(outHtml)) {
      outHtml = outHtml.replace(/<head(?:\s[^<>]*)?>/i, (m) => `${m}\n${headPayload}`)
    } else if (/<\/head>/i.test(outHtml)) {
      outHtml = outHtml.replace(/<\/head>/i, (m) => `${headPayload}${m}`)
    } else if (/^\s*<!doctype\b[^<>]*>/i.test(outHtml)) {
      outHtml = outHtml.replace(/^\s*<!doctype\b[^<>]*>/i, (m) => `${m}\n${headPayload}`)
    } else {
      outHtml = `${headPayload}${outHtml}`
    }

    const moduleTag = `<script type="module">\n${safeJs}\n</script>`
    if (scriptTagMatch) {
      // Use replacer function so $&, $', $$ inside compiled JS/CSS never trigger String.replace expansion!
      outHtml = outHtml.replace(scriptTagMatch[0], () => moduleTag)
    } else if (/<\/body>/i.test(outHtml)) {
      outHtml = outHtml.replace(/<\/body>/i, (m) => `${moduleTag}\n${m}`)
    } else {
      outHtml += `\n${moduleTag}`
    }

    return { ok: true, html: outHtml, buildMs: Math.round(performance.now() - start) }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: msg }
  }
}

/**
 * Self-contained local sandboxed srcDoc fallback for plain HTML/CSS/JS projects.
 * Used when the remote isolated play origin hasn't responded yet or when editing unsaved local drafts,
 * preventing blank/black preview screens while keeping full Studio bridge capabilities.
 */
export function buildLocalPreviewFallbackHtml(files: Record<string, string>, parentOrigin?: string, assetBaseUrl?: string): string {
  let html = files['index.html'] || '<!doctype html><html><head><meta charset="UTF-8"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101218;color:#e5e7eb;font-family:system-ui,sans-serif}</style></head><body><div>Add content to index.html to preview your project.</div></body></html>'
  const norm = (p: string) => p.split('?')[0].split('#')[0].replace(/^\.?\//, '')
  html = html.replace(/<link\b[^>]*>/gi, (full) => {
    if (!/\brel=["']stylesheet["']/i.test(full)) return full
    const hrefM = full.match(/\bhref=["']([^"']+)["']/i)
    if (!hrefM) return full
    const key = norm(hrefM[1])
    if (key in files) {
      const safeStyle = rewriteRelativeAssetsInCss(files[key].replace(/<\/style>/gi, '<\\/style>'), assetBaseUrl)
      return `<style>\n${safeStyle}\n</style>`
    }
    return full
  })
  html = rewriteRelativeAssetsInHtml(html, assetBaseUrl)
  html = html.replace(/<script\b([^<>]*)src=["']([^"'<>]+)["']([^<>]*)>\s*<\/script>/gi, (full, before, src, after) => {
    if (/^https?:\/\//i.test(src)) return full
    const key = norm(src)
    if (key in files) {
      const safe = files[key].replace(/<\/script>/gi, '<\\/script>')
      const isMod = /type=["']module["']/i.test(before + after)
      return `<script${isMod ? ' type="module"' : ''}>\n${safe}\n</script>`
    }
    return full
  })
  const bridgeTag = buildSrcdocBridgeScript(parentOrigin || (typeof window !== 'undefined' ? window.location.origin : '*'), assetBaseUrl)
  if (/<head(?:\s[^<>]*)?>/i.test(html)) {
    html = html.replace(/<head(?:\s[^<>]*)?>/i, (m) => `${m}\n${bridgeTag}`)
  } else if (/^\s*<!doctype\b[^<>]*>/i.test(html)) {
    html = html.replace(/^\s*<!doctype\b[^<>]*>/i, (m) => `${m}\n${bridgeTag}`)
  } else {
    html = `${bridgeTag}\n${html}`
  }
  return html
}

/**
 * Render an error-overlay srcDoc WITH the Studio runtime bridge attached so both the user AND AI
 * vision/state tools see esbuild TypeScript/JSX compile failures instead of a stale working build.
 */
export function buildCompileErrorHtml(errorMessage: string, parentOrigin?: string): string {
  const safeOrigin = parentOrigin || (typeof window !== 'undefined' ? window.location.origin : '*')
  const bridgeTag = buildSrcdocBridgeScript(safeOrigin)
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const errJson = JSON.stringify(errorMessage || 'TypeScript / JSX compile failed').replace(/<\//g, '<\\/')
  return `<!doctype html><html><head><meta charset="UTF-8">${bridgeTag}<style>body{margin:0;min-height:100vh;background:#0e1017;color:#fda4af;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;padding:20px;box-sizing:border-box}h2{margin:0 0 10px;font-size:15px;color:#fb7185}pre{margin:0;white-space:pre-wrap;word-break:break-word;background:#161925;border:1px solid rgba(244,63,94,.4);border-radius:10px;padding:14px}</style></head><body><h2>TypeScript / JSX Compile Error</h2><pre>${esc(errorMessage)}</pre><script>console.error('[esbuild] ' + ${errJson});</script></body></html>`
}
