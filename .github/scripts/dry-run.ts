/**
 * Local Offline Dry-Run & Baseline Reporter
 * Runs script fixture -> voice -> HTML -> render -> assemble into ./out/<runId>/
 * with ZERO YouTube uploads, ZERO production Redis writes, and ZERO Cloudinary uploads.
 *
 * Usage:
 *   PIPELINE_DRY_RUN=1 npx tsx .github/scripts/dry-run.ts --mode both --audio fixtures --clips fixtures
 *   PIPELINE_DRY_RUN=1 npx tsx .github/scripts/dry-run.ts --mode short --audio fixtures --clips html --fps 10
 */

import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import ffprobeInstaller from '@ffprobe-installer/ffprobe';
import { VideoAssemblyService } from '../../workers/video-assembler/src/lib/video/video-assembly';
import { pickBackgroundTrack, getBrandingAssets } from '../../workers/video-assembler/src/lib/assests/music-branding';
import { HtmlToVideoService } from '../../workers/video-scene-renderer/src/lib/scene-rendring/htmlToVideoService';
import { generateVoiceOvers } from '../../workers/voice-over-generation/src/index';

interface FixtureScene {
    id: string;
    sceneTitle?: string;
    baseDuration: number;
    holdDuration: number;
    narration: string;
    audioFixture?: string;
    htmlFixture?: string;
    clipFixture?: string;
}

interface FixtureFile {
    videoId: string;
    estimatedProdGeminiCalls?: Record<string, { model: string; calls: number }>;
    script: {
        title: string;
        description: string;
        tags: string[];
        scenes: FixtureScene[];
    };
}

interface SceneMetric {
    id: string;
    words: number;
    audioSec: number;
    clipSec: number;
    diffMs: number;
    wpm: number;
    sourceAudio: string;
    sourceClip: string;
}

interface LoudnessStats {
    integratedLufs: number | null;
    truePeakDbTp: number | null;
    lra: number | null;
}

function getArg(name: string, fallback: string): string {
    const idx = process.argv.indexOf(`--${name}`);
    if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
    return fallback;
}

function probeDuration(filePath: string): number {
    const out = execFileSync(ffprobeInstaller.path, [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        filePath,
    ], { encoding: 'utf8' });
    return Number(JSON.parse(out).format.duration) || 0;
}

function measureLoudness(filePath: string): LoudnessStats {
    const res = spawnSync(ffmpegInstaller.path, [
        '-i', filePath,
        '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
        '-f', 'null',
        '-',
    ], { encoding: 'utf8' });
    const stderr = res.stderr || '';
    const jsonMatch = stderr.match(/\{\s*"input_i"[\s\S]*?\}/);
    if (!jsonMatch) return { integratedLufs: null, truePeakDbTp: null, lra: null };
    try {
        const parsed = JSON.parse(jsonMatch[0]);
        return {
            integratedLufs: Number(parsed.input_i),
            truePeakDbTp: Number(parsed.input_tp),
            lra: Number(parsed.input_lra),
        };
    } catch {
        return { integratedLufs: null, truePeakDbTp: null, lra: null };
    }
}

function countWords(text: string): number {
    return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Hard-strip production credentials in-process so a dry run can never hit prod services. */
function enforceDryRunEnv(outDir: string): void {
    process.env.PIPELINE_DRY_RUN = '1';
    process.env.PIPELINE_DRY_RUN_DIR = outDir;
    process.env.VOICEOVER_PROVIDER = 'f5';
    process.env.SCENE_RENDER_METHOD = 'ai';
    for (const key of [
        'REDIS_URL',
        'YT_CLIENT_ID',
        'YT_CLIENT_SECRET',
        'YT_REFRESH_TOKEN',
        'CLOUDINARY_CLOUD_NAME',
        'CLOUDINARY_API_KEY',
        'CLOUDINARY_API_SECRET',
        'YOUTUBE_STUDIO_COOKIES',
    ]) {
        delete process.env[key];
    }
}

async function runFixture(params: {
    fixturePath: string;
    isShort: boolean;
    audioMode: 'fixtures' | 'f5';
    clipMode: 'fixtures' | 'html';
    fps: number;
    maxRenderSec?: number;
    outRoot: string;
}) {
    const fixture: FixtureFile = JSON.parse(fs.readFileSync(params.fixturePath, 'utf8'));
    const runDir = path.join(params.outRoot, fixture.videoId);
    fs.mkdirSync(runDir, { recursive: true });

    const timingsMs: Record<string, number> = {};
    const scenes = fixture.script.scenes;

    // 1. Voiceover
    const voStart = Date.now();
    let audioPaths: string[] = [];
    if (params.audioMode === 'f5') {
        const res = await generateVoiceOvers({
            perSceneNarration: scenes.map(s => s.narration),
            sceneIds: scenes.map(s => s.id),
            videoId: fixture.videoId,
            isShort: params.isShort,
            onProgress: async () => {},
        });
        audioPaths = res.urls.map(u => u.replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1'));
    } else {
        audioPaths = scenes.map(s => {
            if (!s.audioFixture) throw new Error(`Scene ${s.id} missing audioFixture for --audio fixtures`);
            const resolved = path.resolve(s.audioFixture);
            if (!fs.existsSync(resolved)) throw new Error(`Audio fixture not found: ${resolved}`);
            return resolved;
        });
    }
    timingsMs.voiceover = Date.now() - voStart;

    // 2. Clips (existing rendered clips OR live Puppeteer HTML render)
    const renderStart = Date.now();
    const width = params.isShort ? 1080 : 1920;
    const height = params.isShort ? 1920 : 1080;
    const clipPaths: string[] = [];
    const clipSources: string[] = [];
    const htmlRenderer = new HtmlToVideoService();

    for (let i = 0; i < scenes.length; i++) {
        const s = scenes[i];
        if (params.clipMode === 'fixtures' && s.clipFixture && fs.existsSync(path.resolve(s.clipFixture))) {
            clipPaths.push(path.resolve(s.clipFixture));
            clipSources.push(s.clipFixture);
            continue;
        }
        if (!s.htmlFixture) throw new Error(`Scene ${s.id} missing htmlFixture`);
        const htmlPath = path.resolve(s.htmlFixture);
        const html = fs.readFileSync(htmlPath, 'utf8');
        const audioDur = probeDuration(audioPaths[i]);
        const renderDur = params.maxRenderSec ? Math.min(audioDur, params.maxRenderSec) : Math.max(1, audioDur);
        const outClip = path.join(runDir, `scene_${i}.mp4`);
        await htmlRenderer.render({
            html,
            width,
            height,
            fps: params.fps,
            duration: renderDur,
            output: outClip,
        });
        clipPaths.push(outClip);
        clipSources.push(`${s.htmlFixture} (rendered ${params.fps}fps)`);
    }
    timingsMs.render = Date.now() - renderStart;

    // 3. Measure pre-assembly scene metrics
    const sceneMetrics: SceneMetric[] = scenes.map((s, i) => {
        const words = countWords(s.narration);
        const audioSec = probeDuration(audioPaths[i]);
        const clipSec = probeDuration(clipPaths[i]);
        return {
            id: s.id,
            words,
            audioSec: Number(audioSec.toFixed(2)),
            clipSec: Number(clipSec.toFixed(2)),
            diffMs: Math.round((clipSec - audioSec) * 1000),
            wpm: audioSec > 0 ? Math.round((words / audioSec) * 60) : 0,
            sourceAudio: params.audioMode === 'f5' ? 'f5' : (s.audioFixture || 'fixture'),
            sourceClip: clipSources[i],
        };
    });

    // 4. Assemble via real VideoAssemblyService
    const assembleStart = Date.now();
    const assembler = new VideoAssemblyService(runDir);
    const assembled = await assembler.assembleVideo({
        jobId: fixture.videoId,
        videoId: fixture.videoId,
        clips: clipPaths,
        animationStopTimes: scenes.map(() => -1),
        perSceneNarration: scenes.map(s => s.narration),
        narrationAudios: audioPaths,
        music: pickBackgroundTrack(fixture.videoId),
        branding: getBrandingAssets(),
        isShort: params.isShort,
        voiceoverProvider: 'f5',
    });
    timingsMs.assemble = Date.now() - assembleStart;

    const loudness = measureLoudness(assembled.outputPath);
    const totalWords = sceneMetrics.reduce((a, s) => a + s.words, 0);
    const totalAudioSec = sceneMetrics.reduce((a, s) => a + s.audioSec, 0);

    return {
        videoId: fixture.videoId,
        isShort: params.isShort,
        outputPath: assembled.outputPath,
        outputDurationSec: Number(assembled.duration.toFixed(2)),
        totalWords,
        totalAudioSec: Number(totalAudioSec.toFixed(2)),
        avgWpm: totalAudioSec > 0 ? Math.round((totalWords / totalAudioSec) * 60) : 0,
        loudness,
        timingsMs,
        totalRuntimeMs: timingsMs.voiceover + timingsMs.render + timingsMs.assemble,
        geminiCallsActual: {},
        estimatedProdGeminiCalls: fixture.estimatedProdGeminiCalls ?? null,
        scenes: sceneMetrics,
    };
}

async function main() {
    const mode = getArg('mode', 'both');
    const audioMode = getArg('audio', 'fixtures') as 'fixtures' | 'f5';
    const clipMode = getArg('clips', 'fixtures') as 'fixtures' | 'html';
    const fps = Math.max(1, Number(getArg('fps', '30')) || 30);
    const maxSecRaw = getArg('max-seconds', '');
    const maxRenderSec = maxSecRaw ? Math.max(1, Number(maxSecRaw)) : undefined;

    const outRoot = path.resolve('out');
    fs.mkdirSync(outRoot, { recursive: true });
    enforceDryRunEnv(path.join(outRoot, 'dry-run-assets'));

    const targets: Array<{ fixturePath: string; isShort: boolean }> = [];
    if (mode === 'long' || mode === 'both') {
        targets.push({ fixturePath: path.resolve('tests/fixtures/dry-run/long-form-script.json'), isShort: false });
    }
    if (mode === 'short' || mode === 'both') {
        targets.push({ fixturePath: path.resolve('tests/fixtures/dry-run/short-script.json'), isShort: true });
    }
    if (targets.length === 0) {
        throw new Error(`Invalid --mode "${mode}". Use long, short, or both.`);
    }

    const reports = [];
    for (const target of targets) {
        console.error(`\n🧪 [DRY RUN] Running ${target.isShort ? 'Short' : 'Long-form'} fixture (audio=${audioMode}, clips=${clipMode}, fps=${fps})`);
        reports.push(await runFixture({ ...target, audioMode, clipMode, fps, maxRenderSec, outRoot }));
    }

    const baseline = {
        generatedAt: new Date().toISOString(),
        mode,
        audioMode,
        clipMode,
        fps,
        geminiCallsActualTotal: 0,
        reports,
    };

    const baselinePath = path.join(outRoot, 'baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), 'utf8');
    console.log(JSON.stringify(baseline, null, 2));
    console.error(`\n✅ Baseline written to ${baselinePath}`);
}

main().catch((err) => {
    console.error('❌ Dry-run failed:', err);
    process.exit(1);
});
