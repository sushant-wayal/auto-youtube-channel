import assert from "node:assert/strict";
import vm from "node:vm";
import { CANVAS_CORE_JS } from "../website/lib/scene-html/canvas-core";
import { CANVAS_FONTS_CSS } from "../website/lib/scene-html/fonts";
import SceneHtmlGenerationService, { formatTimedTranscript, parseCritiqueNeedsFix, sanitizeGeneratedHtml } from "../website/lib/scene-html/scene-html-generation";

// 1. Offline font CSS contains embedded Inter + JetBrains Mono (no external CDN URLs).
assert.ok(CANVAS_FONTS_CSS.includes('font-family:"Inter"'), "Inter font missing");
assert.ok(CANVAS_FONTS_CSS.includes('font-family:"JetBrains Mono"'), "JetBrains Mono font missing");
assert.ok(!/https?:\/\//i.test(CANVAS_FONTS_CSS), "Fonts CSS must be fully offline");

// 2. CANVAS_CORE_JS parses cleanly, locks fillText shadowBlur to 0, handles rgb() & caps spark/rimAccent.
const shadowBlurLog: number[] = [];
const fakeCtx = {
  shadowBlur: 40,
  canvas: { width: 1080, height: 1920 },
  fillStyle: "",
  strokeStyle: "",
  globalAlpha: 1,
  globalCompositeOperation: "source-over",
  filter: "none",
  lineWidth: 1,
  lineCap: "butt",
  font: "",
  textAlign: "left",
  textBaseline: "alphabetic",
  fillText() { shadowBlurLog.push(this.shadowBlur); },
  strokeText() { shadowBlurLog.push(this.shadowBlur); },
  save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
  fillRect() {}, clearRect() {}, beginPath() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
  arc(...args: any[]) { arcRadii.push(args[2]); },
  ellipse(...args: any[]) { ellipseRadii.push([args[2], args[3]]); },
  roundRect(...args: any[]) { roundRectRadii.push(args[4]); },
  createRadialGradient(...args: any[]) { radialRadii.push([args[2], args[5]]); return { addColorStop() {} }; },
  createLinearGradient() { return { addColorStop() {} }; },
  setLineDash() {},
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4) }; },
  putImageData() {}, drawImage() {}, createPattern() { return {}; },
  measureText(s: string) { return { width: s.length * 10 }; },
  setTransform(...args: number[]) { transforms.push(args); },
};
const transforms: number[][] = [];
const arcRadii: number[] = [];
const ellipseRadii: number[][] = [];
const roundRectRadii: any[] = [];
const radialRadii: number[][] = [];
function FakeCtor() {}
(FakeCtor as any).prototype = fakeCtx;
const sandbox: any = {
  window: {},
  CanvasRenderingContext2D: FakeCtor,
  document: { createElement: () => ({ width: 0, height: 0, getContext: () => fakeCtx }) },
};
sandbox.window = sandbox;
vm.runInNewContext(CANVAS_CORE_JS, sandbox);
const C = sandbox.makeCinema(fakeCtx, 1080, 1920);
assert.equal(C.W, 1080);
assert.equal(C.H, 1920);
assert.deepEqual(Array.from(C.hexToRgb("#ff00aa")), [255, 0, 170]);
assert.deepEqual(Array.from(C.hexToRgb("rgb(12, 34, 56)")), [12, 34, 56]);
fakeCtx.shadowBlur = 40;
fakeCtx.fillText();
assert.deepEqual(shadowBlurLog, [0], "fillText must force shadowBlur=0");
assert.equal(fakeCtx.shadowBlur, 40, "shadowBlur should restore after fillText");
assert.ok(!("prism" in C) && !("floorGrid" in C), "canvas-core must stay free of shape templates");
assert.equal(typeof sandbox.shadeHex, "function", "shadeHex must be exposed globally");
assert.equal(typeof sandbox.clamp, "function", "clamp must be exposed globally");
assert.equal(typeof sandbox.lerp, "function", "lerp must be exposed globally");
assert.equal(typeof sandbox.hexRgba, "function", "hexRgba must be exposed globally");

// Negative floating-point radii (e.g. -1.77e-15) must clamp to 0 instead of aborting long renders.
(fakeCtx as any).arc(10, 10, -1.77636e-15, 0, Math.PI * 2);
(fakeCtx as any).ellipse(10, 10, -0.5, 4, 0, 0, Math.PI * 2);
(fakeCtx as any).roundRect(0, 0, 100, 50, [-2, 6, -0.01, 4]);
assert.deepEqual(arcRadii, [0]);
assert.deepEqual(ellipseRadii, [[0, 4]]);
assert.deepEqual(roundRectRadii, [[0, 6, 0, 4]]);
(fakeCtx as any).createRadialGradient(0, 0, -2, 0, 0, 10);
const safeGrad = (fakeCtx as any).createRadialGradient(NaN, 0, 1, 0, 0, 10);
assert.deepEqual(radialRadii, [[0, 10]]);
assert.equal(typeof safeGrad.addColorStop, "function");

// Inline AI hexToRgb(undefined) is null-guarded in sanitizeGeneratedHtml (and idempotent).
const guardedOnce = sanitizeGeneratedHtml(`<!DOCTYPE html><html><body><script>function hexToRgb(h) { return h.replace('#',''); }</script></body></html>`, { isShort: false, duration: 5 });
const guardedTwice = sanitizeGeneratedHtml(guardedOnce, { isShort: false, duration: 5 });
const guardMatches = guardedTwice.match(/if \(h == null\)/g)?.length ?? 0;
assert.equal(guardMatches, 1, "hexToRgb null-guard must be injected once (idempotent)");
const hexMatch = guardedTwice.match(/function hexToRgb\(h\) \{[^}]*\}/);
assert.ok(hexMatch);
const hexSandbox: any = {};
vm.runInNewContext(`${hexMatch[0]}; result = hexToRgb(undefined);`, hexSandbox);
assert.equal(hexSandbox.result, "38bdf8");

// Screen-space headline lock resets camera transform even inside C.withCamera.
transforms.length = 0;
C.withCamera({ x: 300, y: 120, zoom: 1.8 }, 1, () => {
  C.headline(["Very long headline that must never clip off screen"], 1, 0, 5, { size: 90 });
});
assert.deepEqual(transforms[0], [1, 0, 0, 1, 0, 0], "C.headline must reset to screen space");

// 3. sanitizeGeneratedHtml strips network vectors, embeds core + fonts once, and preserves hooks.
const raw = `<!DOCTYPE html><html><head>
<script src="https://evil.example/a.js"></script>
<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Inter">
</head><body><canvas id="scene" width="1920" height="1080"></canvas>
<script>fetch("https://x"); window.renderFrame = function(t){};</script></body></html>`;
const once = sanitizeGeneratedHtml(raw, { isShort: false, duration: 12 }, [{ t: 1.5, type: "pop", intensity: 0.5 }]);
assert.ok(!once.includes("evil.example"), "external script must be stripped");
assert.ok(!once.includes("fonts.googleapis.com"), "external font link must be stripped");
assert.ok(!once.includes("fetch("), "fetch( must be stripped");
assert.ok(once.includes('id="mk-fonts"'), "fonts must be inlined");
assert.ok(once.includes('id="mk-canvas-core"'), "canvas-core must be inlined");
assert.ok(once.includes("window.SOUND_EVENTS"), "sound events hook must exist");
assert.ok(once.includes("__RENDER_ERRORS"), "render error collection hook must exist");

const twice = sanitizeGeneratedHtml(once, { isShort: false, duration: 12 }, [{ t: 1.5, type: "pop", intensity: 0.5 }]);
assert.equal(twice.match(/id="mk-fonts"/g)?.length, 1, "fonts must not be duplicated on re-sanitize");
assert.equal(twice.match(/id="mk-canvas-core"/g)?.length, 1, "canvas-core must not be duplicated on re-sanitize");

// 4. Quota-preserving critique gate only triggers Flash rewrite when warranted.
assert.equal(parseCritiqueNeedsFix("MIN_SCORE: 8\nNEEDS_FIX: no", 0), false);
assert.equal(parseCritiqueNeedsFix("MIN_SCORE: 5\nNEEDS_FIX: yes", 0), true);
assert.equal(parseCritiqueNeedsFix("MIN_SCORE: 9\nNEEDS_FIX: no", 1), true, "runtime error must force fix");
assert.equal(parseCritiqueNeedsFix("MIN_SCORE: 4", 0), true);
assert.equal(parseCritiqueNeedsFix("unstructured ok text", 0), false);

// 5. Phrase-grouped voiceover timings format cleanly and enter storyboard/HTML/direct prompts.
assert.equal(formatTimedTranscript(undefined), "");
assert.equal(formatTimedTranscript([{ word: "bad", start: 2, end: 1 }]), "");
const timings = [
  { word: "Cache", start: 0.0, end: 0.3 },
  { word: "breaks.", start: 0.32, end: 0.7 },
  { word: "Queries", start: 0.85, end: 1.2 },
  { word: "spike", start: 1.8, end: 2.1 }, // >=0.35s pause splits phrase
  { word: "fast", start: 2.15, end: 2.5 },
];
assert.equal(
  formatTimedTranscript(timings),
  "[0.00–0.70s] Cache breaks.\n[0.85–1.20s] Queries\n[1.80–2.50s] spike fast",
);
const svc = Object.create(SceneHtmlGenerationService.prototype) as any;
const timedInput = { narration: "Cache breaks. Queries spike fast", duration: 3, wordTimings: timings };
assert.ok(svc.buildStoryboardPrompt(timedInput).includes("MEASURED VOICEOVER TIMELINE"));
assert.ok(svc.buildHtmlPrompt(timedInput, { visualPremise: "x", recurringSubject: "y", visualStyle: "z", palette: [], beats: [], soundEvents: [] }).includes("[0.00–0.70s] Cache breaks."));
assert.ok(svc.buildDirectHtmlPrompt(timedInput).includes("[1.80–2.50s] spike fast"));
assert.ok(!svc.buildStoryboardPrompt({ narration: "No timings", duration: 3 }).includes("MEASURED VOICEOVER TIMELINE"));

console.log("OK: canvas-motion-scenes tests passed");
