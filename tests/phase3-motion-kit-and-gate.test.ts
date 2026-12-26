import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { MOTION_KIT_API_DOC, resolveCaptionsEnabled } from '../website/lib/scene-html/motion-kit';
import { sanitizeGeneratedHtml } from '../website/lib/scene-html/scene-html-generation';
import { runHtmlQualityGate } from '../workers/video-scene-renderer/src/lib/scene-rendring/html-quality-gate';

const SAMPLE_TIMINGS = [
    { word: 'Dropping', start: 0.0, end: 0.4 },
    { word: 'your', start: 0.4, end: 0.6 },
    { word: 'cache', start: 0.6, end: 0.9 },
    { word: 'hit', start: 0.9, end: 1.1 },
    { word: 'rate', start: 1.1, end: 1.4 },
    { word: 'melts', start: 1.6, end: 2.0 },
    { word: 'your', start: 2.0, end: 2.2 },
    { word: 'database.', start: 2.2, end: 2.9 },
];

async function main() {
    // 1. API doc strictly under 2,000 tokens (~8,000 chars conservative, check <= 6,000 chars)
    assert.ok(MOTION_KIT_API_DOC.length < 6000, `MOTION_KIT_API_DOC too long: ${MOTION_KIT_API_DOC.length} chars`);

    // 2. Caption defaults: Shorts ON, long-form OFF unless flagged
    assert.strictEqual(resolveCaptionsEnabled(true), true);
    assert.strictEqual(resolveCaptionsEnabled(false), false);

    // 3. sanitizeGeneratedHtml embeds OFL fonts + Motion Kit and deduplicates on repair pass
    const rawGood = `<!DOCTYPE html><html><head></head><body><div id="app" style="position:relative;width:1080px;height:1920px;background:radial-gradient(circle at 50% 42%, #1E293B, #0B1220);">
      <div id="stage" style="position:absolute;inset:0;">
        <div id="title" style="position:absolute;left:90px;top:240px;width:820px;font-size:74px;font-weight:700;color:#F8FAFC;">Cache Miss <span id="num" style="color:#38BDF8;">10x</span></div>
        <div id="code" style="position:absolute;left:90px;top:520px;width:820px;"></div>
        <svg id="flow" viewBox="0 0 820 300" style="position:absolute;left:90px;top:980px;width:820px;height:300px;"></svg>
      </div>
    </div>
    <script>
      window.renderFrame = function(t) {
        var cHit = MK.cue("cache hit rate");
        var cMelt = MK.cue("melts your database");
        MK.camera(document.getElementById("stage"), t, [{t:0,x:0,y:0,scale:1},{t:6,x:0,y:-18,scale:1.03}]);
        MK.tween(document.getElementById("title"), { opacity:[0.7,1], y:[20,0] }, t, 0, 0.8);
        MK.numberCounter(document.getElementById("num"), 1, 10, t, cHit, 2.2, function(v){ return Math.round(v) + "x"; });
        MK.typedCode(document.getElementById("code"), ["hit = 0.90", "load = 10x primary"], t, 0.2, 24, [{t:cMelt, line:2}]);
        MK.packetPath(document.getElementById("flow"), [{x:40,y:150},{x:410,y:80},{x:780,y:150}], t, 0, 6, 4, "#38BDF8");
      };
    </script></body></html>`;

    const sanitized1 = sanitizeGeneratedHtml(rawGood, {
        isShort: true,
        duration: 6,
        wordTimings: SAMPLE_TIMINGS,
    });
    assert.ok(sanitized1.includes('data:font/woff2;base64,'), 'Embedded woff2 fonts missing');
    assert.ok(sanitized1.includes('Inter') && sanitized1.includes('JetBrains Mono'), 'Font families missing');
    assert.ok(sanitized1.includes('window.MK ='), 'Motion Kit runtime missing');
    assert.ok(!sanitized1.includes('console.error("AI renderFrame error:"'), 'Old error swallow must be gone');

    // Re-sanitize simulates repair pass echoing prior kit tags — must not duplicate
    const sanitized2 = sanitizeGeneratedHtml(sanitized1, {
        isShort: true,
        duration: 6,
        wordTimings: SAMPLE_TIMINGS,
    });
    assert.strictEqual((sanitized2.match(/id="mk-styles"/g) || []).length, 1, 'mk-styles duplicated');
    assert.strictEqual((sanitized2.match(/id="mk-runtime"/g) || []).length, 1, 'mk-runtime duplicated');
    assert.strictEqual((sanitized2.match(/id="mk-render-wrap"/g) || []).length, 1, 'mk-render-wrap duplicated');

    // 4. Quality gate PASS case + contact sheet PNG written
    const sheetPass = path.resolve('out', 'phase3-test', 'pass_sheet.png');
    fs.rmSync(path.dirname(sheetPass), { recursive: true, force: true });
    const passRes = await runHtmlQualityGate({
        html: sanitized1,
        width: 1080,
        height: 1920,
        duration: 6,
        isShort: true,
        contactSheetPath: sheetPass,
        sceneLabel: 'phase3-pass',
    });
    assert.strictEqual(passRes.ok, true, `Expected PASS, got errors: ${passRes.errors.join(' | ')}`);
    assert.strictEqual(passRes.missingCues.length, 0, 'Expected all cues resolved');
    assert.ok(fs.existsSync(sheetPass) && fs.statSync(sheetPass).size > 5000, 'Expected contact sheet PNG');

    // 5. Quality gate FAIL case catches unresolved cue, tiny font, offscreen, overlap, JS error, static stretch
    const rawBad = `<!DOCTYPE html><html><head></head><body><div id="app" style="position:relative;width:1920px;height:1080px;background:linear-gradient(135deg,#0B1220,#1E293B);">
      <div style="position:absolute;left:100px;top:100px;font-size:18px;color:#fff;">Too tiny text</div>
      <div style="position:absolute;left:1850px;top:200px;width:300px;font-size:40px;color:#fff;">Offscreen label text</div>
      <div style="position:absolute;left:300px;top:400px;font-size:44px;color:#fff;">Overlap A</div>
      <div style="position:absolute;left:305px;top:405px;font-size:44px;color:#38BDF8;">Overlap B</div>
    </div>
    <script>
      window.renderFrame = function(t) {
        MK.cue("phrase not in narration");
        if (t > 4) { throw new Error("boom at frame"); }
      };
    </script></body></html>`;

    const badHtml = sanitizeGeneratedHtml(rawBad, {
        isShort: false,
        duration: 7,
        wordTimings: SAMPLE_TIMINGS,
    });
    const sheetFail = path.resolve('out', 'phase3-test', 'fail_sheet.png');
    const failRes = await runHtmlQualityGate({
        html: badHtml,
        width: 1920,
        height: 1080,
        duration: 7,
        isShort: false,
        contactSheetPath: sheetFail,
        sceneLabel: 'phase3-fail',
    });
    assert.strictEqual(failRes.ok, false, 'Expected FAIL on broken scene');
    const joined = failRes.errors.join(' || ');
    assert.ok(joined.includes('Unresolved MK.cue'), `Missing unresolved cue check: ${joined}`);
    assert.ok(joined.includes('Small font'), `Missing small font check: ${joined}`);
    assert.ok(joined.includes('Off-screen'), `Missing off-screen check: ${joined}`);
    assert.ok(joined.includes('Overlapping'), `Missing overlap check: ${joined}`);
    assert.ok(joined.includes('boom at frame'), `Missing JS error check: ${joined}`);
    assert.ok(joined.includes('Static stretch'), `Missing static stretch check: ${joined}`);

    console.log('✅ phase3-motion-kit-and-gate.test.ts passed');
    console.log(`   API doc chars: ${MOTION_KIT_API_DOC.length} (~${Math.round(MOTION_KIT_API_DOC.length / 4)} tokens)`);
    console.log(`   Contact sheet: ${sheetPass} (${fs.statSync(sheetPass).size} bytes)`);
}

main().catch((err) => {
    console.error('❌ phase3-motion-kit-and-gate.test.ts failed:', err);
    process.exit(1);
});
