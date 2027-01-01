// Topic-agnostic matte Canvas 2D runtime for AI-generated motion scenes.
// Intentionally provides zero shape/domain templates (no boxes, grids, or prisms).

export const CANVAS_CORE_API_DOC = `Pre-existing globals in this blank Canvas 2D scene runner (ZERO pre-baked shapes — total creative freedom!):
- C: window.makeCinema(ctx, width, height) — pure math, camera, matte typography, and hard-capped optical FX:
  - C.W (canvas width), C.H (canvas height), C.ctx
  - Math/easing: clamp(v,a,b), lerp(a,b,t), invLerp(a,b,v), seg(t,a,b), easeOutCubic, easeInCubic, easeInOutCubic, easeOutQuart, easeOutExpo, easeOutBack(t,s), easeSpring, hash(n), noise1(x), hexToRgb, hexRgba, mixHex, shadeHex
  - C.backdrop(base='#06080d', tint='#38bdf8', intensity=0.13, {cx,cy,radius}) — clean matte backdrop (use any palette, dark or light!)
  - C.withCamera({x,y,zoom,rot,shake}, t, () => { ... }) — world coords are 0..C.W x 0..C.H (top-left origin); x,y are pan OFFSETS from center (0,0 = centered at C.W/2, C.H/2)!
  - C.rimAccent((g) => { ... }, strength=0.18) — rare subtle edge accent (hard-capped <=0.26, tight 3px blur only; NEVER on text)
  - C.spark(x, y, radius, color, alpha=0.55) — rare tiny spark (hard-capped r<=34, alpha<=0.6)
  - C.trail(points, color, width=2.8, alpha=0.85) — tapered motion trail ([{x,y},...])
  - C.headline(tokens, t, start, end, {size,y,x,color,weight,tracking}) — razor-sharp matte headline, always screen-space & auto-fitted inside safe margins (draw outside C.withCamera), e.g. ["It ", ["never", "#f43f5e"], " lands."]
  - C.caption(text, t, start, end, {size,y,x,mono,color,alpha}) — short matte subtitle (<=5 words; default top slot is screen-space)
  - C.stamp(text, x, y, color, t, hitT, {rot=-7,size=42,end}) — crisp flat matte stamp badge
  - C.strike(x1, y1, x2, y2, color, t, start, dur=0.28, width=11) — crisp animated strike line
  - C.sliceGlitch(strength01, t) — horizontal scan-slice rewind/glitch over live frame
  - C.finish(t, {vignette=0.38,grain=0.020}) — call LAST on every frame.
Fonts embedded offline: "Inter" (400, 700) and "JetBrains Mono" (500).
Typography is hard-locked matte (zero shadowBlur allowed on fillText/strokeText).
Unit safety: never multiply pixel radii by a px/unit perspective scale factor. Do NOT redefine hexToRgb, hexRgba, mixHex, shadeHex, clamp, lerp, or seg — use C.* directly.`;

export const CANVAS_CORE_JS = `(function (global) {
  'use strict';
  if (typeof global.makeCinema === 'function') return;

  // Hard constraint: keep ALL typography 100% razor-sharp matte (zero fuzzy glow/shadow haze).
  var proto = global.CanvasRenderingContext2D && global.CanvasRenderingContext2D.prototype;
  if (proto && !proto.__mkMatteLocked) {
    proto.__mkMatteLocked = true;
    var origFillText = proto.fillText;
    var origStrokeText = proto.strokeText;
    proto.fillText = function () {
      var sb = this.shadowBlur;
      this.shadowBlur = 0;
      var r = origFillText.apply(this, arguments);
      this.shadowBlur = sb;
      return r;
    };
    proto.strokeText = function () {
      var sb = this.shadowBlur;
      this.shadowBlur = 0;
      var r = origStrokeText.apply(this, arguments);
      this.shadowBlur = sb;
      return r;
    };
    // Guard floating-point negative radii (e.g. -1.77e-15) from aborting long renders.
    if (typeof proto.arc === 'function') {
      var origArc = proto.arc;
      proto.arc = function (x, y, radius, startAngle, endAngle, ccw) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        return origArc.call(this, x, y, Math.max(0, Number(radius) || 0), startAngle, endAngle, ccw);
      };
    }
    if (typeof proto.ellipse === 'function') {
      var origEllipse = proto.ellipse;
      proto.ellipse = function (x, y, rx, ry, rot, startAngle, endAngle, ccw) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        return origEllipse.call(this, x, y, Math.max(0, Number(rx) || 0), Math.max(0, Number(ry) || 0), rot, startAngle, endAngle, ccw);
      };
    }
    if (typeof proto.roundRect === 'function') {
      var origRoundRect = proto.roundRect;
      proto.roundRect = function (x, y, w, h, radii) {
        var safeRadii = Array.isArray(radii)
          ? radii.map(function (v) { return typeof v === 'number' ? Math.max(0, v) : v; })
          : typeof radii === 'number' ? Math.max(0, radii) : radii;
        return origRoundRect.call(this, x, y, w, h, safeRadii);
      };
    }
    if (typeof proto.createRadialGradient === 'function') {
      var origRadial = proto.createRadialGradient;
      proto.createRadialGradient = function (x0, y0, r0, x1, y1, r1) {
        if (![x0, y0, r0, x1, y1, r1].every(Number.isFinite)) {
          return { addColorStop: function () {} };
        }
        return origRadial.call(this, x0, y0, Math.max(0, r0), x1, y1, Math.max(0, r1));
      };
    }
    if (typeof proto.createLinearGradient === 'function') {
      var origLinear = proto.createLinearGradient;
      proto.createLinearGradient = function (x0, y0, x1, y1) {
        if (![x0, y0, x1, y1].every(Number.isFinite)) {
          return { addColorStop: function () {} };
        }
        return origLinear.call(this, x0, y0, x1, y1);
      };
    }
    if (typeof proto.setLineDash === 'function') {
      var origSetLineDash = proto.setLineDash;
      proto.setLineDash = function (segments) {
        try {
          var safe = Array.isArray(segments) ? segments.map(function (v) { return Math.max(0, Number(v) || 0); }) : segments;
          return origSetLineDash.call(this, safe);
        } catch (_) {}
      };
    }
  }

  var clamp = function (v, a, b) {
    if (a === undefined) a = 0;
    if (b === undefined) b = 1;
    return Math.max(a, Math.min(b, v));
  };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  var invLerp = function (a, b, v) { return clamp((v - a) / (b - a || 1e-6), 0, 1); };
  var seg = function (t, a, b) { return clamp((t - a) / (b - a || 1e-6), 0, 1); };
  var easeOutCubic = function (t) { return 1 - Math.pow(1 - clamp(t), 3); };
  var easeInCubic = function (t) { return Math.pow(clamp(t), 3); };
  var easeInOutCubic = function (t) {
    t = clamp(t);
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  };
  var easeOutQuart = function (t) { return 1 - Math.pow(1 - clamp(t), 4); };
  var easeOutExpo = function (t) { t = clamp(t); return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t); };
  var easeOutBack = function (t, s) {
    if (s === undefined) s = 1.70158;
    t = clamp(t);
    return 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);
  };
  var easeSpring = function (t) {
    t = clamp(t);
    return t === 0 || t === 1 ? t : 1 - Math.exp(-7 * t) * Math.cos(10 * t);
  };
  function hash(n) {
    var s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }
  function noise1(x) {
    var i = Math.floor(x);
    var f = x - i;
    var u = f * f * (3 - 2 * f);
    return lerp(hash(i), hash(i + 1), u);
  }
  function hexToRgb(c) {
    var s = String(c || '#38bdf8').trim();
    var rgb = s.match(/^rgb\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*\\)$/i);
    if (rgb) return [+rgb[1], +rgb[2], +rgb[3]];
    var h = s.replace('#', '');
    var full = h.length === 3 ? h.split('').map(function (ch) { return ch + ch; }).join('') : h;
    var num = parseInt(full, 16) || 0x38bdf8;
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }
  function hexRgba(c, a) {
    if (a === undefined) a = 1;
    var rgb = hexToRgb(c);
    return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + clamp(a, 0, 1).toFixed(4) + ')';
  }
  function mixHex(c1, c2, t) {
    var p = clamp(t);
    var a = hexToRgb(c1), b = hexToRgb(c2);
    return 'rgb(' + Math.round(lerp(a[0], b[0], p)) + ',' + Math.round(lerp(a[1], b[1], p)) + ',' + Math.round(lerp(a[2], b[2], p)) + ')';
  }
  function shadeHex(c, factor) {
    var rgb = hexToRgb(c);
    var f = clamp(factor, 0, 2);
    return 'rgb(' + clamp(Math.round(rgb[0] * f), 0, 255) + ',' + clamp(Math.round(rgb[1] * f), 0, 255) + ',' + clamp(Math.round(rgb[2] * f), 0, 255) + ')';
  }

  function makeCinema(ctx, width, height) {
    var W = width || (ctx && ctx.canvas && ctx.canvas.width) || 1920;
    var H = height || (ctx && ctx.canvas && ctx.canvas.height) || 1080;
    var isShort = H > W;

    var rimSrc = document.createElement('canvas');
    rimSrc.width = Math.max(1, Math.round(W / 2));
    rimSrc.height = Math.max(1, Math.round(H / 2));
    var rimCtx = rimSrc.getContext('2d');

    var snap = document.createElement('canvas');
    snap.width = W;
    snap.height = H;
    var snapCtx = snap.getContext('2d');

    var grainCanvas = document.createElement('canvas');
    grainCanvas.width = 160;
    grainCanvas.height = 160;
    var gc = grainCanvas.getContext('2d');
    var img = gc.createImageData(160, 160);
    for (var gi = 0; gi < img.data.length; gi += 4) {
      var gv = Math.floor(hash(gi * 0.37) * 255);
      img.data[gi] = img.data[gi + 1] = img.data[gi + 2] = gv;
      img.data[gi + 3] = 255;
    }
    gc.putImageData(img, 0, 0);

    return {
      W: W, H: H, ctx: ctx,
      clamp: clamp, lerp: lerp, invLerp: invLerp, seg: seg,
      easeOutCubic: easeOutCubic, easeInCubic: easeInCubic, easeInOutCubic: easeInOutCubic,
      easeOutQuart: easeOutQuart, easeOutExpo: easeOutExpo, easeOutBack: easeOutBack, easeSpring: easeSpring,
      hash: hash, noise1: noise1, hexToRgb: hexToRgb, hexRgba: hexRgba, mixHex: mixHex, shadeHex: shadeHex,

      backdrop: function (base, tint, intensity, opts) {
        opts = opts || {};
        ctx.fillStyle = base || '#06080d';
        ctx.fillRect(0, 0, W, H);
        var cap = clamp(intensity === undefined ? 0.13 : intensity, 0, 0.22);
        if (cap > 0.005) {
          var cx = opts.cx !== undefined ? opts.cx : W * 0.5;
          var cy = opts.cy !== undefined ? opts.cy : H * 0.52;
          var r = opts.radius !== undefined ? opts.radius : Math.max(W, H) * 0.58;
          var g = ctx.createRadialGradient(cx, cy, 40, cx, cy, r);
          g.addColorStop(0, hexRgba(tint || '#38bdf8', cap));
          g.addColorStop(0.55, hexRgba(tint || '#38bdf8', cap * 0.25));
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, W, H);
        }
      },

      withCamera: function (cam, t, fn) {
        cam = cam || {};
        var zoom = cam.zoom !== undefined ? cam.zoom : 1;
        var cx = cam.x || 0;
        var cy = cam.y || 0;
        var rot = ((cam.rot || 0) * Math.PI) / 180;
        var shake = cam.shake || 0;
        var sx = shake ? (noise1(t * 61.3) - 0.5) * 2 * shake : 0;
        var sy = shake ? (noise1(t * 53.7 + 91.2) - 0.5) * 2 * shake : 0;
        ctx.save();
        ctx.translate(W / 2 + sx, H / 2 + sy);
        ctx.rotate(rot);
        ctx.scale(zoom, zoom);
        ctx.translate(-W / 2 - cx, -H / 2 - cy);
        fn();
        ctx.restore();
      },

      rimAccent: function (drawFn, strength) {
        var cap = clamp(strength === undefined ? 0.18 : strength, 0, 0.26);
        if (cap > 0.01 && rimCtx) {
          rimCtx.clearRect(0, 0, rimSrc.width, rimSrc.height);
          rimCtx.save();
          rimCtx.scale(0.5, 0.5);
          drawFn(rimCtx);
          rimCtx.restore();
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = cap;
          ctx.filter = 'blur(3px)';
          ctx.drawImage(rimSrc, 0, 0, W, H);
          ctx.restore();
        }
        drawFn(ctx);
      },

      spark: function (x, y, radius, color, alpha) {
        var r = clamp(radius, 2, 34);
        var a = clamp(alpha === undefined ? 0.55 : alpha, 0, 0.6);
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        var g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, hexRgba('#ffffff', a * 0.9));
        g.addColorStop(0.3, hexRgba(color || '#38bdf8', a * 0.7));
        g.addColorStop(1, hexRgba(color || '#38bdf8', 0));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      },

      trail: function (points, color, width, alpha) {
        if (!points || points.length < 2) return;
        width = width === undefined ? 2.8 : width;
        alpha = alpha === undefined ? 0.85 : alpha;
        ctx.save();
        ctx.lineCap = 'round';
        for (var i = 1; i < points.length; i++) {
          var p = i / (points.length - 1);
          ctx.strokeStyle = hexRgba(color, alpha * p * p);
          ctx.lineWidth = Math.max(0.8, width * p);
          ctx.beginPath();
          ctx.moveTo(points[i - 1].x, points[i - 1].y);
          ctx.lineTo(points[i].x, points[i].y);
          ctx.stroke();
        }
        var head = points[points.length - 1];
        this.spark(head.x, head.y, Math.min(22, width * 5), color, 0.5);
        ctx.restore();
      },

      headline: function (tokens, t, start, end, opts) {
        opts = opts || {};
        var enter = easeOutCubic(seg(t, start, start + 0.34));
        var exit = end != null ? 1 - easeInCubic(seg(t, end - 0.24, end)) : 1;
        var alpha = enter * exit;
        if (alpha <= 0.01) return;
        var size = opts.size !== undefined ? opts.size : (isShort ? 68 : 82);
        var y = opts.y !== undefined ? opts.y : (isShort ? 210 : 102);
        var x = opts.x !== undefined ? opts.x : W / 2;
        var safePad = isShort ? 72 : 90;
        var maxW = Math.max(200, W - safePad * 2);
        var weight = opts.weight || 700;
        ctx.save();
        // Always lock headlines to screen space so camera zoom/pan never clips them.
        if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.font = weight + ' ' + size + 'px "Inter", "Segoe UI", system-ui, sans-serif';
        if ('letterSpacing' in ctx) ctx.letterSpacing = opts.tracking || '-2px';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        var parts = tokens.map(function (tok) {
          return Array.isArray(tok)
            ? { text: String(tok[0]), color: tok[1] }
            : { text: String(tok), color: opts.color || '#f8fafc' };
        });
        var totalW = parts.reduce(function (acc, p) { return acc + ctx.measureText(p.text).width; }, 0);
        if (totalW > maxW) {
          size = Math.max(isShort ? 38 : 42, Math.floor(size * (maxW / totalW)));
          ctx.font = weight + ' ' + size + 'px "Inter", "Segoe UI", system-ui, sans-serif';
          totalW = parts.reduce(function (acc, p) { return acc + ctx.measureText(p.text).width; }, 0);
        }
        var curX = clamp(x - totalW / 2, safePad, Math.max(safePad, W - safePad - totalW));
        ctx.globalAlpha = alpha;
        for (var i = 0; i < parts.length; i++) {
          ctx.fillStyle = parts[i].color;
          ctx.fillText(parts[i].text, curX, y + (1 - enter) * 18);
          curX += ctx.measureText(parts[i].text).width;
        }
        ctx.restore();
      },

      caption: function (text, t, start, end, opts) {
        opts = opts || {};
        var enter = easeOutCubic(seg(t, start, start + 0.30));
        var exit = end != null ? 1 - easeInCubic(seg(t, end - 0.22, end)) : 1;
        var alpha = enter * exit * (opts.alpha !== undefined ? opts.alpha : 0.80);
        if (alpha <= 0.01) return;
        var size = opts.size !== undefined ? opts.size : (isShort ? 36 : 32);
        ctx.save();
        if ((opts.y === undefined || opts.screenSpace === true) && typeof ctx.setTransform === 'function') {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        ctx.globalAlpha = alpha;
        ctx.font = opts.mono
          ? '500 ' + size + 'px "JetBrains Mono", Consolas, monospace'
          : '400 ' + size + 'px "Inter", "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = opts.color || '#cbd5e1';
        ctx.fillText(String(text || ''), opts.x !== undefined ? opts.x : W / 2, (opts.y !== undefined ? opts.y : (isShort ? 286 : 172)) + (1 - enter) * 10);
        ctx.restore();
      },

      stamp: function (text, x, y, color, t, hitT, opts) {
        opts = opts || {};
        var p = seg(t, hitT, hitT + 0.20);
        if (p <= 0) return;
        var fade = opts.end != null ? 1 - seg(t, opts.end - 0.18, opts.end) : 1;
        var sc = lerp(1.85, 1, easeOutBack(p, 1.3));
        var rot = ((opts.rot !== undefined ? opts.rot : -7) * Math.PI) / 180;
        var size = opts.size || 42;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(rot);
        ctx.scale(sc, sc);
        ctx.globalAlpha = clamp(p * 1.6) * fade;
        ctx.font = '700 ' + size + 'px "Inter", "Segoe UI", sans-serif';
        var tw = ctx.measureText(text).width;
        var pw = tw + 52, ph = size + 30;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(-pw / 2, -ph / 2, pw, ph, 10);
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = opts.textColor || '#090b10';
        ctx.fillText(text, 0, 2);
        ctx.restore();
      },

      strike: function (x1, y1, x2, y2, color, t, start, dur, width) {
        dur = dur === undefined ? 0.28 : dur;
        width = width === undefined ? 11 : width;
        var p = easeOutQuart(seg(t, start, start + dur));
        if (p <= 0) return;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(lerp(x1, x2, p), lerp(y1, y2, p));
        ctx.stroke();
        ctx.restore();
      },

      sliceGlitch: function (strength, t) {
        var s = clamp(strength, 0, 1);
        if (s <= 0.01 || !snapCtx) return;
        snapCtx.clearRect(0, 0, W, H);
        snapCtx.drawImage(ctx.canvas, 0, 0);
        ctx.save();
        ctx.fillStyle = '#06080d';
        ctx.fillRect(0, 0, W, H);
        ctx.filter = 'saturate(' + (1 - 0.85 * s).toFixed(2) + ') brightness(' + (1 - 0.14 * s).toFixed(2) + ')';
        ctx.drawImage(snap, 0, 0);
        ctx.restore();
        var step = 18;
        var seed = Math.floor(t * 24);
        for (var y = 0; y < H; y += step) {
          var r = hash(y * 0.13 + seed * 7.7);
          if (r > 0.72) {
            var dx = (r - 0.86) * 240 * s;
            var sh = Math.min(H - y, step + Math.floor(hash(y + seed) * 16));
            ctx.drawImage(snap, 0, y, W, sh, dx, y, W, sh);
          }
        }
        ctx.save();
        ctx.fillStyle = 'rgba(255,255,255,' + (0.03 * s).toFixed(4) + ')';
        for (var sy = 0; sy < H; sy += 6) ctx.fillRect(0, sy, W, 1);
        ctx.restore();
      },

      finish: function (t, opts) {
        opts = opts || {};
        var vig = clamp(opts.vignette === undefined ? 0.38 : opts.vignette, 0, 0.65);
        var g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.36, W / 2, H / 2, Math.max(W, H) * 0.68);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, 'rgba(2,3,7,' + vig + ')');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
        var grain = clamp(opts.grain === undefined ? 0.020 : opts.grain, 0, 0.04);
        if (grain > 0) {
          var ox = Math.floor(hash(Math.floor(t * 24) * 3.1) * 160);
          var oy = Math.floor(hash(Math.floor(t * 24) * 7.9) * 160);
          ctx.save();
          ctx.globalAlpha = grain;
          ctx.globalCompositeOperation = 'overlay';
          var pat = ctx.createPattern(grainCanvas, 'repeat');
          ctx.translate(-ox, -oy);
          ctx.fillStyle = pat;
          ctx.fillRect(ox, oy, W, H);
          ctx.restore();
        }
      }
    };
  }

  global.makeCinema = makeCinema;
  // Also expose pure math/color helpers on window so AI code omitting the "C." prefix never crashes.
  var _helpers = {
    clamp: clamp, lerp: lerp, invLerp: invLerp, seg: seg,
    easeOutCubic: easeOutCubic, easeInCubic: easeInCubic, easeInOutCubic: easeInOutCubic,
    easeOutQuart: easeOutQuart, easeOutExpo: easeOutExpo, easeOutBack: easeOutBack, easeSpring: easeSpring,
    hash: hash, noise1: noise1, hexToRgb: hexToRgb, hexRgba: hexRgba, mixHex: mixHex, shadeHex: shadeHex
  };
  Object.keys(_helpers).forEach(function (k) {
    if (global[k] === undefined) global[k] = _helpers[k];
  });
})(window);`;
