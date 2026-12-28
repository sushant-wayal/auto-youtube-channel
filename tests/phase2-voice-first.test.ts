import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
    applyPronunciationDict,
    computeF5CacheHash,
    loadPronunciationDict,
} from '../workers/voice-over-generation/src/lib/f5/f5-tts-service';
import { computePipelineProgress } from '../website/lib/pipeline-progress';
import { saveSceneTimings, loadSceneTimings } from '../shared/services/scene-timings-store';

async function main() {
    // 1. Pronunciation dictionary replaces whole tech terms without touching substrings
    const dict = loadPronunciationDict();
    assert.ok(Object.keys(dict.entries).length >= 20);
    const spoken = applyPronunciationDict('SQL and PostgreSQL beat gRPC over HTTP/2 inside Kubernetes.', dict);
    assert.ok(spoken.includes('sequel'), `Expected SQL -> sequel, got: ${spoken}`);
    assert.ok(spoken.includes('Post-gres Q L'), `Expected PostgreSQL substitution, got: ${spoken}`);
    assert.ok(spoken.includes('Koo-ber-net-ees'), `Expected Kubernetes substitution, got: ${spoken}`);
    const kernelSpoken = applyPronunciationDict('SO_REUSEPORT uses sk_reuseport_md inside inet_csk_accept.', dict);
    assert.ok(kernelSpoken.includes('S O reuse port'), `Expected SO_REUSEPORT pronunciation, got: ${kernelSpoken}`);
    assert.ok(kernelSpoken.includes('sk reuseport md'), `Expected snake_case underscore fallback, got: ${kernelSpoken}`);
    assert.ok(kernelSpoken.includes('inet C S K accept'), `Expected inet_csk_accept pronunciation, got: ${kernelSpoken}`);

    // 2. Cache hash reacts to text, speed, checkpoint, model, refAudio, and dict version
    const base = computeF5CacheHash({
        text: 'Hello world',
        speed: 1.15,
        model: 'F5TTS_v1_Base',
        ckptFile: 'openf5/model.pt',
        vocabFile: 'openf5/vocab.txt',
        refAudioSha256: 'abc123',
        dictVersion: '1.0.0',
    });
    assert.notStrictEqual(base, computeF5CacheHash({ text: 'Hello world!', speed: 1.15, model: 'F5TTS_v1_Base', ckptFile: 'openf5/model.pt', vocabFile: 'openf5/vocab.txt', refAudioSha256: 'abc123', dictVersion: '1.0.0' }));
    assert.notStrictEqual(base, computeF5CacheHash({ text: 'Hello world', speed: 1.25, model: 'F5TTS_v1_Base', ckptFile: 'openf5/model.pt', vocabFile: 'openf5/vocab.txt', refAudioSha256: 'abc123', dictVersion: '1.0.0' }));
    assert.notStrictEqual(base, computeF5CacheHash({ text: 'Hello world', speed: 1.15, model: 'F5TTS_v1_Base', ckptFile: 'other/model.pt', vocabFile: 'openf5/vocab.txt', refAudioSha256: 'abc123', dictVersion: '1.0.0' }));
    assert.notStrictEqual(base, computeF5CacheHash({ text: 'Hello world', speed: 1.15, model: 'F5TTS_v1_Base', ckptFile: 'openf5/model.pt', vocabFile: 'openf5/vocab.txt', refAudioSha256: 'xyz789', dictVersion: '1.0.0' }));
    assert.notStrictEqual(base, computeF5CacheHash({ text: 'Hello world', speed: 1.15, model: 'F5TTS_v1_Base', ckptFile: 'openf5/model.pt', vocabFile: 'openf5/vocab.txt', refAudioSha256: 'abc123', dictVersion: '2.0.0' }));

    // 3. Dry-run scene timings store round-trip
    const tmpBase = path.resolve('out', 'phase2-timings-test');
    fs.rmSync(tmpBase, { recursive: true, force: true });
    process.env.PIPELINE_DRY_RUN = '1';
    process.env.PIPELINE_DRY_RUN_DIR = tmpBase;
    try {
        await saveSceneTimings('vid-t', 'scene-1', {
            durationSec: 4.25,
            wordTimings: [{ word: 'Cache', start: 0, end: 0.4 }],
        });
        const loaded = await loadSceneTimings('vid-t', 'scene-1');
        assert.strictEqual(loaded?.durationSec, 4.25);
        assert.strictEqual(loaded?.wordTimings[0].word, 'Cache');
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }

    // 4. Voice-first DAG: generateVoiceover failure blocks renderScenes, assembleLongForm, and uploadYoutube
    const now = Date.now();
    const beat = new Date(now).toISOString();
    const voFail = computePipelineProgress({
        runId: 'r-vo-fail',
        attempt: 1,
        videoId: 'v-vo-fail',
        videoTitle: 'VO Fail Test',
        overallStatusRaw: 'failure',
        expectedScenes: 6,
        expectedShorts: 0,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-vo-fail', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-vo-fail', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-vo-fail', attempt: 1, seq: 3, status: 'failure', measurability: 'partial', verifiedPct: 20, completedUnits: 1, totalUnits: 6, currentActivity: 'F5 failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(voFail.stages.renderScenes.status, 'blocked', 'Voiceover failure must block renderScenes in voice-first DAG');
    assert.strictEqual(voFail.stages.assembleLongForm.status, 'blocked');
    assert.strictEqual(voFail.stages.uploadYoutube.status, 'blocked');

    // 5. Assembler has no setpts stretching or tpad freezing in normalizeClipWithDuration / addAudioToVideo
    const assemblySrc = fs.readFileSync(path.resolve('workers/video-assembler/src/lib/video/video-assembly.ts'), 'utf8');
    assert.ok(!assemblySrc.includes('tpad=stop_mode=clone'), 'tpad freeze must be removed from video-assembly.ts');
    assert.ok(!assemblySrc.includes('setpts='), 'setpts stretch must be removed from video-assembly.ts');

    console.log('✅ phase2-voice-first.test.ts passed');
}

main().catch((err) => {
    console.error('❌ phase2-voice-first.test.ts failed:', err);
    process.exit(1);
});
