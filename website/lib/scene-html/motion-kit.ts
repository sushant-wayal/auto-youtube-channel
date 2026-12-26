import fs from "fs";
import path from "path";

export interface WordTiming {
  word: string;
  start: number;
  end: number;
}

export interface MotionKitOptions {
  width: number;
  height: number;
  isShort?: boolean;
  duration?: number;
  wordTimings?: WordTiming[];
  enableCaptions?: boolean;
  palette?: string[];
}

/** Concise API reference included in HTML prompts (kept strictly under 2,000 tokens). */
export const MOTION_KIT_API_DOC = `MOTION KIT RUNTIME (window.MK — already inlined; do NOT redefine or fetch fonts/CDNs):
CSS tokens: --mk-bg, --mk-surface, --mk-ink, --mk-muted, --mk-accent, --mk-ok, --mk-warn, --mk-bad, --mk-font-sans ("Inter"), --mk-font-mono ("JetBrains Mono"), --mk-h1, --mk-h2, --mk-body, --mk-code, --mk-min-font.
Safe-area constants: MK.SAFE = { left, right, top, bottom, width, height, centerStageTop, centerStageBottom, endScreenX }.
Min font sizes at output res: 32px (16:9 long-form), 48px (9:16 Shorts) — applies to EVERY badge, subtitle, SVG text, and telemetry label with zero exceptions. Never use 12–28px text. Keep all important text inside MK.SAFE.
Captions are rendered automatically by the kit from narration timings — do NOT draw subtitle/caption bars yourself.

Helpers (all deterministic, pure functions of t seconds):
- MK.cue(phrase, fallback?) -> number: exact spoken start time of "phrase" from injected narration timings. Anchor every beat and reveal with MK.cue("exact phrase") instead of guessed seconds. Missing cues are recorded for the quality gate.
- MK.clamp(v, min, max), MK.lerp(a, b, p), MK.prog(t, start, dur) -> 0..1 progress.
- MK.ease.{linear, outCubic, inOutCubic, outQuart, outBack, spring}(p) -> eased 0..1.
- MK.tween(el, { opacity:[0,1], x:[40,0], y:[20,0], scale:[0.92,1], rotate:[-4,0] }, t, start, dur, easeFn?) -> applies deterministic style transform/opacity.
- MK.camera(el, t, [{ t, x, y, scale }, ...]) -> smooth keyframed pan/zoom on a stage wrapper.
- MK.typedCode(el, lines, t, start, cps?, highlightLineAt?) -> renders line-numbered JetBrains Mono code typed at cps chars/sec (keep lines <=22 chars on Shorts, <=44 on long-form). highlightLineAt is optional array of { t, line } (1-indexed) to highlight active lines.
- MK.packetPath(svgEl, points, t, start, dur, count?, color?) -> draws a crisp SVG path from [{x,y},...] and animates count moving glowing packets along it between [start, start+dur].
- MK.numberCounter(el, from, to, t, start, dur, fmt?) -> writes formatted interpolated value (default Math.round).

Contract:
- Define window.renderFrame(t) calling MK helpers with t. Never use Math.random(), Date.now(), requestAnimationFrame, or wall-clock timers.
- Put your main visual world inside #app using MK.SAFE geometry. Leave captions untouched (kit renders .mk-captions above #app when enabled).`;

let cachedFontCss: string | null = null;

function resolveFontPath(filename: string): string | null {
  const candidates = [
    path.join(process.cwd(), "website", "lib", "scene-html", "fonts", filename),
    path.join(process.cwd(), "lib", "scene-html", "fonts", filename),
    path.join(__dirname, "fonts", filename),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getEmbeddedFontCss(): string {
  if (cachedFontCss !== null) return cachedFontCss;
  const specs = [
    { file: "inter-400.woff2", family: "Inter", weight: 400 },
    { file: "inter-700.woff2", family: "Inter", weight: 700 },
    { file: "jetbrains-mono-500.woff2", family: "JetBrains Mono", weight: 500 },
  ];
  const rules: string[] = [];
  for (const spec of specs) {
    const fp = resolveFontPath(spec.file);
    if (!fp) continue;
    const b64 = fs.readFileSync(fp).toString("base64");
    rules.push(
      `@font-face{font-family:"${spec.family}";font-style:normal;font-weight:${spec.weight};font-display:block;src:url(data:font/woff2;base64,${b64}) format("woff2");}`
    );
  }
  cachedFontCss = rules.join("");
  return cachedFontCss;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function resolveCaptionsEnabled(isShort?: boolean, explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  if (isShort) return true;
  return process.env.ENABLE_LONGFORM_CAPTIONS === "true";
}

export function buildMotionKitHeadHtml(opts: MotionKitOptions): string {
  const isShort = Boolean(opts.isShort || opts.height > opts.width);
  const width = opts.width;
  const height = opts.height;
  const palette = Array.isArray(opts.palette) && opts.palette.length >= 2
    ? opts.palette
    : ["#0B1220", "#162033", "#38BDF8", "#F59E0B", "#22C55E", "#F8FAFC"];

  const bg = palette[0] || "#0B1220";
  const surface = palette[1] || "#162033";
  const accent = palette[2] || "#38BDF8";
  const warn = palette[3] || "#F59E0B";
  const ok = palette[4] || "#22C55E";
  const ink = palette[palette.length - 1] || "#F8FAFC";
  const minFont = isShort ? 48 : 32;
  const enableCaptions = resolveCaptionsEnabled(isShort, opts.enableCaptions);
  const timings = Array.isArray(opts.wordTimings) ? opts.wordTimings : [];

  const safe = isShort
    ? {
        left: 76,
        right: 960, // clear of YouTube Shorts right-side action rail
        top: 160,
        bottom: 1460, // clear of YouTube Shorts bottom title/CTA chrome
        width,
        height,
        centerStageTop: 350,
        centerStageBottom: 1450,
        endScreenX: 960,
      }
    : {
        left: 96,
        right: 1824,
        top: 64,
        bottom: 1004,
        width,
        height,
        centerStageTop: 140,
        centerStageBottom: 940,
        endScreenX: 1280, // right third kept clear in final 8-10s of last long-form scene
      };

  const fontCss = getEmbeddedFontCss();
  const css = `<style id="mk-styles">${fontCss}` +
    `:root{--mk-bg:${bg};--mk-surface:${surface};--mk-ink:${ink};--mk-muted:rgba(248,250,252,0.72);` +
    `--mk-accent:${accent};--mk-ok:${ok};--mk-warn:${warn};--mk-bad:#EF4444;` +
    `--mk-font-sans:"Inter",system-ui,-apple-system,sans-serif;` +
    `--mk-font-mono:"JetBrains Mono",ui-monospace,Consolas,monospace;` +
    `--mk-min-font:${minFont}px;` +
    `--mk-h1:${isShort ? 78 : 72}px;--mk-h2:${isShort ? 58 : 48}px;--mk-body:${isShort ? 48 : 34}px;--mk-code:${isShort ? 48 : 32}px;}` +
    `body{font-family:var(--mk-font-sans);color:var(--mk-ink);background:var(--mk-bg);}` +
    `.mk-code{font-family:var(--mk-font-mono);font-size:var(--mk-code);line-height:1.42;background:rgba(9,13,22,0.88);border:2px solid rgba(148,163,184,0.28);border-radius:18px;padding:24px 28px;white-space:pre;overflow:hidden;box-sizing:border-box;}` +
    `.mk-code-line{display:flex;gap:18px;padding:2px 10px;border-radius:8px;}` +
    `.mk-code-line.active{background:rgba(56,189,248,0.22);box-shadow:inset 4px 0 0 var(--mk-accent);}` +
    `.mk-code-ln{color:rgba(148,163,184,0.62);min-width:2ch;text-align:right;user-select:none;}` +
    `.mk-captions{position:fixed;left:50%;transform:translateX(-50%);bottom:${isShort ? 340 : 84}px;max-width:${isShort ? 880 : 1280}px;z-index:2147483000;pointer-events:none;text-align:center;font-family:var(--mk-font-sans);font-weight:700;font-size:${isShort ? 56 : 40}px;line-height:1.22;letter-spacing:-0.01em;display:none;}` +
    `.mk-captions-inner{display:inline-flex;flex-wrap:wrap;justify-content:center;gap:0.22em 0.3em;padding:${isShort ? "14px 26px" : "10px 22px"};border-radius:18px;background:rgba(9,13,22,0.82);box-shadow:0 10px 32px rgba(0,0,0,0.45);}` +
    `.mk-cap-word{color:#F8FAFC;opacity:0.78;transition:none;}.mk-cap-word.active{color:var(--mk-accent);opacity:1;transform:scale(1.06);display:inline-block;}` +
    `</style>`;

  const js = `<script id="mk-runtime">
(function(){
  window.WORD_TIMINGS = ${safeJsonForScript(timings)};
  window.MK_CONFIG = ${safeJsonForScript({ width, height, isShort, duration: opts.duration ?? 30, enableCaptions })};
  window.__MOTION_KIT_MISSING_CUES = [];
  window.__MOTION_KIT_USED_CUES = [];

  function norm(s) {
    return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function lerp(a, b, p) { return a + (b - a) * p; }
  function prog(t, start, dur) { return dur <= 0 ? (t >= start ? 1 : 0) : clamp((t - start) / dur, 0, 1); }

  var ease = {
    linear: function(p) { return p; },
    outCubic: function(p) { return 1 - Math.pow(1 - p, 3); },
    inOutCubic: function(p) { return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2; },
    outQuart: function(p) { return 1 - Math.pow(1 - p, 4); },
    outBack: function(p) { var c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2); },
    spring: function(p) {
      if (p <= 0) return 0; if (p >= 1) return 1;
      return 1 - Math.cos(p * Math.PI * 2.5) * Math.exp(-p * 5.2);
    }
  };

  function cue(phrase, fallback) {
    var target = norm(phrase);
    window.__MOTION_KIT_USED_CUES.push(phrase);
    var words = window.WORD_TIMINGS || [];
    if (!target || !words.length) {
      if (window.__MOTION_KIT_MISSING_CUES.indexOf(phrase) === -1) window.__MOTION_KIT_MISSING_CUES.push(phrase);
      return typeof fallback === "number" ? fallback : 0;
    }
    var targetParts = target.split(" ").filter(Boolean);
    var expandedWords = [];
    words.forEach(function(w) {
      var parts = norm(w.word).split(" ").filter(Boolean);
      parts.forEach(function(pt) { expandedWords.push({ tok: pt, start: w.start }); });
    });
    for (var i = 0; i <= expandedWords.length - targetParts.length; i++) {
      var okMatch = true;
      for (var j = 0; j < targetParts.length; j++) {
        if (expandedWords[i + j].tok !== targetParts[j]) { okMatch = false; break; }
      }
      if (okMatch) return Number(expandedWords[i].start) || 0;
    }
    var joined = expandedWords.map(function(e) { return e.tok; }).join(" ");
    var pos = joined.indexOf(target);
    if (pos !== -1) {
      var wordIdx = joined.slice(0, pos).trim() ? joined.slice(0, pos).trim().split(" ").length : 0;
      if (expandedWords[wordIdx]) return Number(expandedWords[wordIdx].start) || 0;
    }
    if (window.__MOTION_KIT_MISSING_CUES.indexOf(phrase) === -1) window.__MOTION_KIT_MISSING_CUES.push(phrase);
    return typeof fallback === "number" ? fallback : 0;
  }

  function tween(el, props, t, start, dur, easeFn) {
    if (!el || !props) return;
    var p = (easeFn || ease.outCubic)(prog(t, start, dur));
    if (props.opacity) el.style.opacity = String(lerp(props.opacity[0], props.opacity[1], p));
    var tx = props.x ? lerp(props.x[0], props.x[1], p) : 0;
    var ty = props.y ? lerp(props.y[0], props.y[1], p) : 0;
    var sc = props.scale ? lerp(props.scale[0], props.scale[1], p) : 1;
    var rot = props.rotate ? lerp(props.rotate[0], props.rotate[1], p) : 0;
    if (props.x || props.y || props.scale || props.rotate) {
      el.style.transform = "translate3d(" + tx.toFixed(2) + "px," + ty.toFixed(2) + "px,0) scale(" + sc.toFixed(4) + ") rotate(" + rot.toFixed(2) + "deg)";
    }
  }

  function camera(el, t, keyframes) {
    if (!el || !Array.isArray(keyframes) || !keyframes.length) return;
    var sorted = keyframes.slice().sort(function(a, b) { return a.t - b.t; });
    var prev = sorted[0], next = sorted[sorted.length - 1];
    for (var i = 0; i < sorted.length - 1; i++) {
      if (t >= sorted[i].t && t <= sorted[i + 1].t) { prev = sorted[i]; next = sorted[i + 1]; break; }
    }
    if (t <= sorted[0].t) { prev = next = sorted[0]; }
    else if (t >= sorted[sorted.length - 1].t) { prev = next = sorted[sorted.length - 1]; }
    var p = prev.t === next.t ? 1 : ease.inOutCubic(prog(t, prev.t, next.t - prev.t));
    var x = lerp(prev.x || 0, next.x || 0, p);
    var y = lerp(prev.y || 0, next.y || 0, p);
    var sc = lerp(prev.scale || 1, next.scale || 1, p);
    el.style.transformOrigin = "center center";
    el.style.transform = "translate3d(" + x.toFixed(2) + "px," + y.toFixed(2) + "px,0) scale(" + sc.toFixed(4) + ")";
  }

  function typedCode(el, lines, t, start, cps, highlightLineAt) {
    if (!el || !Array.isArray(lines)) return;
    el.classList.add("mk-code");
    var speed = Math.max(1, cps || 36);
    var budget = Math.max(0, Math.floor((t - start) * speed));
    var activeLine = -1;
    if (Array.isArray(highlightLineAt)) {
      highlightLineAt.forEach(function(h) { if (t >= h.t) activeLine = h.line; });
    }
    var remaining = budget;
    var html = lines.map(function(line, idx) {
      var text = String(line || "");
      var shown = remaining >= text.length ? text : text.slice(0, Math.max(0, remaining));
      remaining -= text.length;
      var esc = shown.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      var cls = (idx + 1) === activeLine ? "mk-code-line active" : "mk-code-line";
      return '<div class="' + cls + '"><span class="mk-code-ln">' + (idx + 1) + '</span><span>' + (esc || " ") + '</span></div>';
    }).join("");
    el.innerHTML = html;
  }

  function packetPath(svgEl, points, t, start, dur, count, color) {
    if (!svgEl || !Array.isArray(points) || points.length < 2) return;
    var ns = "http://www.w3.org/2000/svg";
    var d = points.map(function(pt, i) { return (i === 0 ? "M" : "L") + pt.x + " " + pt.y; }).join(" ");
    var key = "mk-path-" + points.map(function(p) { return p.x + "_" + p.y; }).join("-");
    var group = svgEl.querySelector('[data-mk-id="' + key + '"]');
    if (!group) {
      group = document.createElementNS(ns, "g");
      group.setAttribute("data-mk-id", key);
      var line = document.createElementNS(ns, "path");
      line.setAttribute("d", d);
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", color || "#38BDF8");
      line.setAttribute("stroke-opacity", "0.35");
      line.setAttribute("stroke-width", "6");
      line.setAttribute("stroke-linecap", "round");
      line.setAttribute("stroke-linejoin", "round");
      group.appendChild(line);
      var n = Math.max(1, count || 3);
      for (var k = 0; k < n; k++) {
        var dot = document.createElementNS(ns, "circle");
        dot.setAttribute("r", "11");
        dot.setAttribute("fill", color || "#38BDF8");
        dot.setAttribute("data-mk-pkt", String(k));
        group.appendChild(dot);
      }
      svgEl.appendChild(group);
    }
    var segLens = []; var totalLen = 0;
    for (var s = 0; s < points.length - 1; s++) {
      var l = Math.hypot(points[s + 1].x - points[s].x, points[s + 1].y - points[s].y);
      segLens.push(l); totalLen += l;
    }
    var dots = group.querySelectorAll("circle[data-mk-pkt]");
    var baseP = prog(t, start, dur);
    dots.forEach(function(dot, idx) {
      var offset = idx / Math.max(1, dots.length);
      var p = t < start ? -1 : ((baseP + offset) % 1);
      if (p < 0 || totalLen <= 0) { dot.setAttribute("opacity", "0"); return; }
      var dist = p * totalLen;
      for (var i = 0; i < segLens.length; i++) {
        if (dist <= segLens[i] || i === segLens.length - 1) {
          var f = segLens[i] > 0 ? dist / segLens[i] : 0;
          dot.setAttribute("cx", String(lerp(points[i].x, points[i + 1].x, f)));
          dot.setAttribute("cy", String(lerp(points[i].y, points[i + 1].y, f)));
          dot.setAttribute("opacity", "1");
          break;
        }
        dist -= segLens[i];
      }
    });
  }

  function numberCounter(el, from, to, t, start, dur, fmt) {
    if (!el) return;
    var p = ease.outCubic(prog(t, start, dur));
    var val = lerp(from, to, p);
    el.textContent = typeof fmt === "function" ? fmt(val) : String(Math.round(val));
  }

  function buildCaptionChunks(words, maxWords, maxChars) {
    var chunks = []; var cur = []; var len = 0;
    words.forEach(function(w) {
      var wl = String(w.word || "").length;
      if (cur.length >= maxWords || (cur.length > 0 && len + 1 + wl > maxChars)) {
        chunks.push(cur); cur = []; len = 0;
      }
      cur.push(w); len += (cur.length > 1 ? 1 : 0) + wl;
    });
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  var _capChunks = null;
  function updateCaptions(t) {
    if (!window.MK_CONFIG.enableCaptions) return;
    var words = window.WORD_TIMINGS || [];
    if (!words.length) return;
    var host = document.getElementById("mk-captions");
    if (!host) {
      host = document.createElement("div");
      host.id = "mk-captions";
      host.className = "mk-captions";
      document.body.appendChild(host);
    }
    if (!_capChunks) {
      _capChunks = buildCaptionChunks(words, window.MK_CONFIG.isShort ? 4 : 7, window.MK_CONFIG.isShort ? 24 : 48);
    }
    var activeChunk = null;
    for (var i = 0; i < _capChunks.length; i++) {
      var ch = _capChunks[i];
      var st = Number(ch[0].start) || 0;
      var en = Number(ch[ch.length - 1].end) || st;
      var nextStart = i + 1 < _capChunks.length ? (Number(_capChunks[i + 1][0].start) || en) : en + 0.35;
      if (t >= st - 0.05 && t < Math.min(nextStart, en + 0.35)) { activeChunk = ch; break; }
    }
    if (!activeChunk) { host.style.display = "none"; return; }
    host.style.display = "block";
    host.innerHTML = '<div class="mk-captions-inner">' + activeChunk.map(function(w) {
      var isAct = t >= (Number(w.start) || 0) && t <= (Number(w.end) || 0) + 0.06;
      var esc = String(w.word || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return '<span class="mk-cap-word' + (isAct ? " active" : "") + '">' + esc + '</span>';
    }).join("") + '</div>';
  }

  window.MK = {
    SAFE: ${safeJsonForScript(safe)},
    ease: ease,
    clamp: clamp,
    lerp: lerp,
    prog: prog,
    cue: cue,
    tween: tween,
    camera: camera,
    typedCode: typedCode,
    packetPath: packetPath,
    numberCounter: numberCounter,
    updateCaptions: updateCaptions
  };
})();
</script>`;

  return `${css}${js}`;
}

export function buildMotionKitRenderWrapper(duration?: number): string {
  const sceneDuration = duration ?? 30;
  return `<script id="mk-render-wrap">
(function(){
  const originalRenderFrame = typeof window.renderFrame === "function" ? window.renderFrame.bind(window) : null;
  const totalDuration = ${sceneDuration};
  window.renderFrame = function(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const ms = s * 1000;
    if (typeof originalRenderFrame === "function") {
      originalRenderFrame(s);
    }
    if (window.MK && typeof window.MK.updateCaptions === "function") {
      window.MK.updateCaptions(s);
    }
    if (document.getAnimations) {
      document.getAnimations().forEach(function(animation) {
        try {
          animation.pause();
          animation.currentTime = ms;
        } catch (_) {}
      });
    }
    document.documentElement.style.setProperty("--scene-time", String(s));
    document.documentElement.style.setProperty("--scene-progress", String(totalDuration > 0 ? Math.min(1, s / totalDuration) : 0));
  };
})();
</script>`;
}
