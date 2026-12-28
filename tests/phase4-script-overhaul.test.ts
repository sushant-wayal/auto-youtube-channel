import assert from 'assert';
import fs from 'fs';
import path from 'path';
import ScriptGenerationService, {
    SHORT_HOOK_STYLES,
    pickShortHookStyles,
} from '../website/lib/pipeline/script-generation';

async function main() {
    // 1. Hook style rotation covers all 5 styles with no duplicate pair in one video
    assert.strictEqual(SHORT_HOOK_STYLES.length, 5);
    const seen = new Set<string>();
    for (let cursor = 0; cursor < 10; cursor += 2) {
        const pair = pickShortHookStyles(cursor, 2);
        assert.strictEqual(pair.length, 2);
        assert.notStrictEqual(pair[0], pair[1], 'Duplicate hook style within one video');
        pair.forEach(s => seen.add(s));
    }
    assert.strictEqual(seen.size, 5, 'Rotation must cover all 5 hook styles');

    const svc = Object.create(ScriptGenerationService.prototype) as any;

    // 2. AI-mode prompt has retention rules and NO canvas action docs / old rules
    const prompt: string = svc.buildScriptPrompt(
        'Why 90% cache hit rates melt primary databases',
        7,
        'ai',
        undefined,
        'tech',
        undefined,
        ['code_bug', 'this_vs_that']
    );
    assert.ok(/0-5 s/i.test(prompt) && /cold open/i.test(prompt));
    assert.ok(/5-15 s/i.test(prompt) && /promise/i.test(prompt));
    assert.ok(/45 s/i.test(prompt) && /first real payoff/i.test(prompt));
    assert.ok(/3 or 4 "levels"/i.test(prompt));
    assert.ok(/6-9 total scenes/i.test(prompt) && /7-10 minutes/i.test(prompt));
    assert.ok(prompt.includes('1,100') && prompt.includes('65-80'));
    assert.ok(/loop/i.test(prompt) && /0\.0 s/.test(prompt));
    assert.ok(prompt.includes('code_bug') && prompt.includes('this_vs_that'));
    assert.ok(!/delay key reveals/i.test(prompt), 'Old delay-key-reveals rule must be gone');
    assert.ok(!/55-60s/i.test(prompt), 'Old 55-60s hook scene must be gone');
    assert.ok(!/ALLOWED ACTION OPS/i.test(prompt), 'Canvas actions docs must be gone in AI mode');
    assert.ok(!/codeBlock/.test(prompt), 'Canvas op docs must be gone in AI mode');
    assert.ok(!/start with "YOU" or "YOUR"/i.test(prompt), 'Old forced YOU/YOUR hook must be gone');

    // 3. Parser handles omitted actions, clamps to 2 Shorts, strips silent hook scene, keeps title & style
    const rawDraft = JSON.stringify({
        title: '90% Cache Hit Rate = 10x DB Load',
        description: 'Why small hit-rate drops explode primary DB queries.',
        tags: ['caching', 'databases'],
        scenes: [
            { id: 'scene-1', sceneTitle: 'Cold Open', sceneTheme: 'dark', baseDuration: 40, holdDuration: 0.5, narration: 'Dropping hit rate from 99 to 90 [PAUSE=8s] multiplies SO_REUSEPORT and inet_csk_accept _latency_ by ten.' },
        ],
        shorts: [
            {
                id: 'short-1',
                hook: 'Cache math breaks at 90%',
                instagramCaption: 'Math matters.\n\n#DB #Cache #Tech #Backend #Perf #Extra',
                scenes: [
                    { id: 'hook', baseDuration: 1.2, holdDuration: 0, narration: '' },
                    { id: 'content', baseDuration: 18, holdDuration: 0.3, narration: 'At 99 percent hit rate, one query escapes. At 90 percent, ten escape.' },
                ],
            },
            {
                id: 'short-2',
                hook: 'Redis vs Local Cache',
                instagramCaption: 'Compare latency.\n\n#Redis #Caching',
                scenes: [
                    { id: 'content', baseDuration: 20, holdDuration: 0.3, narration: 'Local RAM takes nanoseconds. Network cache takes milliseconds.' },
                ],
            },
            {
                id: 'short-3',
                hook: 'Should be trimmed',
                instagramCaption: '',
                scenes: [{ id: 'content', baseDuration: 15, holdDuration: 0.3, narration: 'Extra short.' }],
            },
        ],
    });

    const parsed = svc.parseScriptResponse(rawDraft, 'fallback', 'ai', ['code_bug', 'this_vs_that']);
    assert.ok(!/PAUSE/i.test(parsed.narration) && !/PAUSE/i.test(parsed.scenes[0].narration), '[PAUSE] tags must be stripped from narration');
    assert.ok(parsed.scenes[0].narration.includes('SO_REUSEPORT') && parsed.scenes[0].narration.includes('inet_csk_accept'), 'Technical identifiers with underscores must be preserved');
    assert.ok(parsed.scenes[0].narration.includes('latency') && !parsed.scenes[0].narration.includes('_latency_'), 'Markdown _emphasis_ must still be stripped');
    assert.deepStrictEqual(parsed.scenes[0].actions, [], 'Omitted actions must default to []');
    assert.strictEqual(parsed.shorts.length, 2, 'AI mode must clamp to 2 Shorts');
    assert.strictEqual(parsed.shorts[0].hook, 'Cache math breaks at 90%');
    assert.strictEqual(parsed.shorts[0].hookStyle, 'code_bug');
    assert.strictEqual(parsed.shorts[1].hookStyle, 'this_vs_that');
    assert.strictEqual(parsed.shorts[0].scenes.length, 1, 'Silent hook scene must be removed');
    assert.strictEqual(parsed.shorts[0].scenes[0].id, 'content');
    assert.ok(!parsed.shorts[0].instagramCaption.includes('#Extra'), 'Hashtag cap of 5 must still hold');

    // 4. Critique-and-rewrite call (mocked Gemini) attaches critiqueSummary & preserves constraints
    let calls = 0;
    svc.gemini = {
        generateText: async (_prompt: string, opts: { feature: string; allowedModels?: string[] }) => {
            calls++;
            assert.strictEqual(opts.feature, 'script_critique_rewrite');
            assert.ok(opts.allowedModels?.includes('gemini-3.6-flash') && !opts.allowedModels.some(m => /lite|preview/i.test(m)));
            return JSON.stringify({
                critiqueSummary: {
                    scores: { hook: 8, clarity: 9, pacing: 6, originality: 8, technicalAccuracy: 9 },
                    weakest: 'pacing',
                    note: 'Tightened opening to hit first payoff by 35s.',
                },
                script: JSON.parse(rawDraft),
            });
        },
    };
    const rewritten = await svc.critiqueAndRewriteScript(parsed, 'cache', ['code_bug', 'this_vs_that'], 'ai');
    assert.strictEqual(calls, 1);
    assert.strictEqual(rewritten.critiqueSummary?.weakest, 'pacing');
    assert.strictEqual(rewritten.shorts.length, 2);

    // Bad JSON falls back gracefully without losing draft
    svc.gemini = { generateText: async () => 'not valid json' };
    const fallback = await svc.critiqueAndRewriteScript(parsed, 'cache', ['code_bug', 'this_vs_that'], 'ai');
    assert.strictEqual(fallback.title, parsed.title);

    // 5. Shorts logo overlay is gated behind ENABLE_SHORTS_LOGO_OVERLAY (default off)
    const asmSrc = fs.readFileSync(path.resolve('workers/video-assembler/src/lib/video/video-assembly.ts'), 'utf8');
    assert.ok(asmSrc.includes("process.env.ENABLE_SHORTS_LOGO_OVERLAY === 'true'"));

    console.log('✅ phase4-script-overhaul.test.ts passed');
}

main().catch((err) => {
    console.error('❌ phase4-script-overhaul.test.ts failed:', err);
    process.exit(1);
});
