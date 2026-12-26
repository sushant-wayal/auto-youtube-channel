import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
    formatProofBlockForPrompt,
    validateBenchmarkProposal,
    validateBenchmarkResult,
} from '../shared/services/proof-engine';
import {
    buildRetentionFeedbackSummary,
    findLargestDrop,
} from '../workers/idea-selector/src/lib/retention-feedback';
import ScriptGenerationService from '../website/lib/pipeline/script-generation';

function main() {
    // 1. Proof Engine strict proposal + result validation
    const validProp = validateBenchmarkProposal({
        language: 'node',
        title: 'Map vs Object lookup',
        method: '1M lookups in V8',
        code: 'console.log(JSON.stringify([{name:"Map",value:12,unit:"ms"}]))',
    });
    assert.ok(validProp);
    assert.strictEqual(validateBenchmarkProposal({ language: 'python', title: 'x', method: 'y', code: 'z' }), null);

    const validRes = validateBenchmarkResult({
        title: 'Map vs Object lookup',
        method: '1M lookups in V8',
        environment: { runtime: 'Docker proof-sandbox:local', cpus: '1', memoryLimitMb: 512, ranAt: '2026-12-26T15:00:00Z' },
        metrics: [{ name: 'Map', value: 12.4, unit: 'ms' }],
    });
    assert.ok(validRes);
    assert.ok(formatProofBlockForPrompt(validRes).includes('12.4 ms'));

    // Reject bad schemas (extra keys, NaN, negative, empty metrics)
    assert.strictEqual(validateBenchmarkResult({ ...validRes, extra: true }), null);
    assert.strictEqual(validateBenchmarkResult({ ...validRes, metrics: [{ name: 'x', value: NaN, unit: 'ms' }] }), null);
    assert.strictEqual(validateBenchmarkResult({ ...validRes, metrics: [{ name: 'x', value: -1, unit: 'ms' }] }), null);
    assert.strictEqual(validateBenchmarkResult({ ...validRes, metrics: [] }), null);

    // 2. Retention feedback ignores low-view videos, maps drop zone & hook styles
    const drop = findLargestDrop([
        { elapsedRatio: 0.0, watchRatio: 1.0 },
        { elapsedRatio: 0.1, watchRatio: 0.55 },
        { elapsedRatio: 0.5, watchRatio: 0.45 },
    ]);
    assert.strictEqual(drop?.fromRatio, 0.0);

    const summary = buildRetentionFeedbackSummary([
        { videoId: 'low', title: 'Too few views', views: 12, isShort: false, averageViewPercentage: 10, curve: [{ elapsedRatio: 0, watchRatio: 1 }, { elapsedRatio: 0.9, watchRatio: 0.1 }] },
        { videoId: 'lf1', title: 'Cache hit math', views: 400, isShort: false, averageViewPercentage: 48, curve: [{ elapsedRatio: 0, watchRatio: 1 }, { elapsedRatio: 0.1, watchRatio: 0.6 }, { elapsedRatio: 0.8, watchRatio: 0.48 }] },
        { videoId: 'sh1', title: 'Bug short', views: 900, isShort: true, hookStyle: 'code_bug', averageViewPercentage: 76, curve: [] },
        { videoId: 'sh2', title: 'Question short', views: 600, isShort: true, hookStyle: 'question', averageViewPercentage: 42, curve: [] },
    ], 50);
    assert.strictEqual(summary.analyzedCount, 3);
    assert.strictEqual(summary.skippedLowViewsCount, 1);
    assert.strictEqual(summary.worstDropZone, 'opening (0-15%)');
    assert.strictEqual(summary.bestHookStyle, 'code_bug');
    assert.strictEqual(summary.worstHookStyle, 'question');
    assert.ok(!summary.text.includes('Too few views'), 'Low-view video must be ignored');

    // 3. Creator notes & retention feedback injected into AI-mode script prompt
    const svc = Object.create(ScriptGenerationService.prototype) as any;
    const prompt: string = svc.buildScriptPrompt(
        'Cache stampede',
        7,
        'ai',
        undefined,
        'tech',
        undefined,
        ['code_bug', 'mistake'],
        { creatorNotes: 'Saw this take down checkout in Black Friday 2024.', retentionFeedback: summary.text }
    );
    assert.ok(prompt.includes('Black Friday 2024'), 'creatorNotes must be injected');
    assert.ok(prompt.includes('opening (0-15%)'), 'retentionFeedback must be injected');

    // 4. Isolated CI job hardening checks
    const wf = fs.readFileSync(path.resolve('.github/workflows/main.yml'), 'utf8');
    const benchIdx = wf.indexOf('run-benchmark:');
    assert.ok(benchIdx !== -1, 'run-benchmark job missing');
    const benchBlock = wf.slice(benchIdx, benchIdx + 1200);
    assert.ok(benchBlock.includes('permissions: {}'));
    assert.ok(benchBlock.includes('persist-credentials: false'));
    assert.ok(!benchBlock.includes('secrets.'), 'run-benchmark must NOT receive secrets');

    const runnerSrc = fs.readFileSync(path.resolve('.github/scripts/run-proof-benchmark.ts'), 'utf8');
    assert.ok(runnerSrc.includes("'--network', 'none'"));
    assert.ok(runnerSrc.includes('--cpus='));
    assert.ok(runnerSrc.includes('--memory='));
    assert.ok(runnerSrc.includes("'--pids-limit=64'"));

    console.log('✅ phase6-originality-and-feedback.test.ts passed');
}

main();
