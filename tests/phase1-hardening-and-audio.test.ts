import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { generateTimestamps } from '../workers/youtube-upload/src/utils/timestamp-generator';
import { pickBackgroundTrack } from '../workers/video-assembler/src/lib/assests/music-branding';
import { rankIdeas } from '../workers/idea-selector/src/lib/ranker';
import { buildMinimalChromeEnv } from '../workers/video-scene-renderer/src/lib/scene-rendring/htmlToVideoService';
import type { Idea, UploadRecord } from '../workers/idea-selector/src/types';

function testChapterTimestamps() {
    // No intro/outro: first chapter strictly 0:00, short (<10s) scene merges cleanly
    const out = generateTimestamps(
        ['Hook', 'Tiny', 'Mechanism', 'Fix'],
        [45, 6, 60, 50],
    );
    assert.strictEqual(out, '0:00 - Hook\n0:51 - Mechanism\n1:51 - Fix');

    // Short first chapter merges into second and keeps 0:00
    const firstShort = generateTimestamps(
        ['Flash', 'Real Hook', 'Deep Dive', 'Takeaway'],
        [5, 40, 60, 55],
    );
    assert.strictEqual(firstShort, '0:00 - Real Hook\n0:45 - Deep Dive\n1:45 - Takeaway');

    // Fewer than 3 chapters after merging => empty string
    const tooFew = generateTimestamps(['A', 'B', 'C'], [20, 5, 25]);
    assert.strictEqual(tooFew, '');

    // With introDuration=0, no intro chapter is emitted
    const noIntro = generateTimestamps(['A', 'B', 'C'], [20, 25, 30], { introTitle: 'Intro', introDuration: 0 });
    assert.strictEqual(noIntro, '0:00 - A\n0:20 - B\n0:45 - C');
}

function testBackgroundTrackRotation() {
    const a1 = pickBackgroundTrack('video-alpha');
    const a2 = pickBackgroundTrack('video-alpha');
    assert.strictEqual(a1, a2, 'Selection must be deterministic per videoId');

    const picked = new Set<string>();
    for (let i = 0; i < 30; i++) {
        picked.add(path.basename(pickBackgroundTrack(`video-${i}`)));
    }
    assert.ok(picked.size >= 3, `Expected rotation across all 3 tracks, got: ${Array.from(picked).join(', ')}`);
}

function testRankerIgnoresFakeCtr() {
    const ideas: Idea[] = [
        { topic: 'cache', subtopic: 'ttl', angle: 'a1' },
        { topic: 'queue', subtopic: 'backpressure', angle: 'a2' },
    ];
    const historyLow: UploadRecord[] = [
        { topic: 'cache', subtopic: 'ttl', angle: 'h1', format: 'long', uploadTimestamp: 1, impressions: 1000, ctr: 0.99, retention: 0.2, comments: 0 },
        { topic: 'queue', subtopic: 'backpressure', angle: 'h2', format: 'long', uploadTimestamp: 1, impressions: 1000, ctr: 0.01, retention: 0.8, comments: 0 },
    ];
    const ranked = rankIdeas(ideas, historyLow);
    assert.strictEqual(ranked[0].topic, 'queue', 'High retention must beat fake CTR');
}

function testChromeEnvStripsSecrets() {
    const env = buildMinimalChromeEnv({
        PATH: '/usr/bin',
        HOME: '/home/runner',
        GEMINI_API_KEY: 'secret-g',
        GEMINI_API_KEY_1: 'secret-g1',
        REDIS_URL: 'redis://secret',
        YT_REFRESH_TOKEN: 'secret-yt',
        CLOUDINARY_API_SECRET: 'secret-c',
    });
    assert.strictEqual(env.PATH, '/usr/bin');
    assert.strictEqual(env.HOME, '/home/runner');
    for (const bad of ['GEMINI_API_KEY', 'GEMINI_API_KEY_1', 'REDIS_URL', 'YT_REFRESH_TOKEN', 'CLOUDINARY_API_SECRET']) {
        assert.strictEqual(env[bad], undefined, `${bad} must not leak into Chrome env`);
    }
}

function testSceneHtmlPromptRulesUpdated() {
    const src = fs.readFileSync(path.resolve('website/lib/scene-html/scene-html-generation.ts'), 'utf8');
    assert.ok(!/slow, majestic/i.test(src), 'Old slow/majestic rule must be removed');
    assert.ok(!/slow, calm, and deliberate/i.test(src), 'Old slow/calm rule must be removed');
    assert.ok(!/at most one short label at once/i.test(src), 'Old max-1-label rule must be removed');
    assert.ok(/4–5 seconds/.test(src), 'New 4-5s visual change rule must be present');
    assert.ok(/end screen/i.test(src), 'Final scene end-screen safe zone rule must be present');
}

testChapterTimestamps();
testBackgroundTrackRotation();
testRankerIgnoresFakeCtr();
testChromeEnvStripsSecrets();
testSceneHtmlPromptRulesUpdated();
console.log('✅ phase1-hardening-and-audio.test.ts passed');
