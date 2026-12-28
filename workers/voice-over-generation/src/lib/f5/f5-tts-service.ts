import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import Redis from 'ioredis';
import CloudinaryService from '../../../../../shared/services/cloudinary-service';
import type { VoiceoverCheckpointMap, VoiceoverProgressEvent } from '../gemini/gemini-tts-service';

import { saveSceneTimings, SceneTimingRecord } from '../../../../../shared/services/scene-timings-store';

export interface PronunciationDict {
    version: string;
    entries: Record<string, string>;
}

const DEFAULT_DICT_PATH = path.resolve(__dirname, '..', '..', 'assests', 'pronunciation-dict.json');

export function loadPronunciationDict(dictPath: string = DEFAULT_DICT_PATH): PronunciationDict {
    try {
        const parsed = JSON.parse(fs.readFileSync(dictPath, 'utf8'));
        return {
            version: String(parsed.version || '1.0.0'),
            entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
        };
    } catch {
        return { version: '0', entries: {} };
    }
}

/** Replace tech acronyms/terms using whole-word boundaries (longest keys first). */
export function applyPronunciationDict(text: string, dict: PronunciationDict): string {
    const keys = Object.keys(dict.entries).sort((a, b) => b.length - a.length);
    let out = text;
    for (const key of keys) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi');
        out = out.replace(re, dict.entries[key]);
    }
    // Split any remaining snake_case/UPPER_SNAKE identifier underscores for natural speech.
    return out.replace(/(?<=[A-Za-z0-9])_(?=[A-Za-z0-9])/g, ' ');
}

/** Cache hash covering text, speed, model/checkpoint/vocab, reference audio content, and dict version. */
export function computeF5CacheHash(params: {
    text: string;
    speed: number;
    nfeStep?: number;
    model?: string;
    ckptFile?: string;
    vocabFile?: string;
    refAudioSha256: string;
    dictVersion: string;
}): string {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify({
            text: params.text || '',
            speed: Number(params.speed.toFixed(3)),
            nfeStep: params.nfeStep ?? 32,
            model: params.model || '',
            ckptFile: params.ckptFile || '',
            vocabFile: params.vocabFile || '',
            refAudioSha256: params.refAudioSha256,
            dictVersion: params.dictVersion,
        }))
        .digest('hex')
        .slice(0, 16);
}

export interface F5TTSConfig {
    referenceAudioPath?: string;
    referenceText?: string;
    pythonBin?: string;
    model?: string;
    ckptFile?: string;
    vocabFile?: string;
    speed?: number;
    nfeStep?: number;
    whisperModel?: string;
    verifyWhisper?: boolean;
    pronunciationDictPath?: string;
}

export interface F5InitKwargs {
    model?: string;
    ckpt_file?: string;
    vocab_file?: string;
}

function resolveOptionalPath(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    return path.isAbsolute(trimmed) ? trimmed : path.resolve(process.cwd(), trimmed);
}

/** Build constructor kwargs for F5TTS(**kwargs), omitting unset options. */
export function buildF5InitKwargs(cfg: Pick<F5TTSConfig, 'model' | 'ckptFile' | 'vocabFile'>): F5InitKwargs {
    const kwargs: F5InitKwargs = {};
    const model = cfg.model?.trim();
    const ckpt = resolveOptionalPath(cfg.ckptFile);
    const vocab = resolveOptionalPath(cfg.vocabFile);
    if (model) kwargs.model = model;
    if (ckpt) kwargs.ckpt_file = ckpt;
    if (vocab) kwargs.vocab_file = vocab;
    return kwargs;
}

/** Report resolved checkpoint and licence note so monetisation status is explicit. */
export function describeF5CheckpointLicense(cfg: Pick<F5TTSConfig, 'model' | 'ckptFile' | 'vocabFile'>): {
    checkpoint: string;
    licenseNote: string;
    isDefaultNonCommercial: boolean;
} {
    const kwargs = buildF5InitKwargs(cfg);
    if (!kwargs.ckpt_file) {
        const lowerModel = (kwargs.model || '').toLowerCase();
        if (!lowerModel || lowerModel === 'openf5' || lowerModel === 'openf5-tts-base' || lowerModel === 'mrfakename/openf5-tts-base') {
            return {
                checkpoint: 'mrfakename/OpenF5-TTS-Base (default Apache-2.0 HF checkpoint)',
                licenseNote: 'Apache-2.0 (English-only; commercial/monetised use permitted).',
                isDefaultNonCommercial: false,
            };
        }
        return {
            checkpoint: `${kwargs.model} (default HF checkpoint)`,
            licenseNote: 'WARNING: official SWivid F5-TTS checkpoints are CC-BY-NC-4.0 (non-commercial) — conflicts with a monetised channel. Unset F5_MODEL or set F5_CKPT_FILE/F5_VOCAB_FILE to a permissively licensed checkpoint.',
            isDefaultNonCommercial: true,
        };
    }
    const lower = kwargs.ckpt_file.toLowerCase();
    return {
        checkpoint: kwargs.ckpt_file,
        licenseNote: lower.includes('openf5')
            ? 'Custom OpenF5 checkpoint configured (verify model card licence, e.g. Apache-2.0 for mrfakename/OpenF5-TTS-Base).'
            : 'Custom F5 checkpoint configured (verify checkpoint licence permits commercial/monetised use).',
        isDefaultNonCommercial: false,
    };
}

class F5TTSService {
    private cloudinaryService: CloudinaryService;
    private referenceAudioPath: string;
    private referenceText: string;
    private pythonBin: string;
    private modelConfig: Pick<F5TTSConfig, 'model' | 'ckptFile' | 'vocabFile'>;
    private speedLong: number;
    private speedShort: number;
    private explicitSpeed?: number;
    private nfeStep: number;
    private whisperModel: string;
    private verifyWhisper: boolean;
    private pronunciationDict: PronunciationDict;
    private refAudioSha256: string;

    constructor(config?: F5TTSConfig) {
        this.cloudinaryService = CloudinaryService.getInstance();
        this.referenceAudioPath = this.resolveReferenceAudioPath(
            config?.referenceAudioPath || process.env.F5_REFERENCE_AUDIO_PATH
        );
        this.referenceText =
            config?.referenceText ||
            process.env.F5_REFERENCE_TEXT ||
            `Sounds simple, right? Not quite. There's one detail most people miss, and that's where things start to get interesting.`;
        this.pythonBin =
            config?.pythonBin ||
            process.env.F5_PYTHON_BIN ||
            process.env.PYTHON_BIN ||
            'python3';
        this.modelConfig = {
            model: config?.model ?? process.env.F5_MODEL,
            ckptFile: config?.ckptFile ?? process.env.F5_CKPT_FILE,
            vocabFile: config?.vocabFile ?? process.env.F5_VOCAB_FILE,
        };
        this.explicitSpeed = config?.speed;
        this.speedLong = Number(process.env.F5_SPEED_LONGFORM || 1.15) || 1.15;
        this.speedShort = Number(process.env.F5_SPEED_SHORT || 1.25) || 1.25;
        this.nfeStep = Math.max(4, Math.min(64, Math.round(config?.nfeStep ?? (Number(process.env.F5_NFE_STEP || 32) || 32))));
        this.whisperModel = config?.whisperModel || process.env.F5_WHISPER_MODEL || 'base.en';
        this.verifyWhisper = config?.verifyWhisper ?? process.env.F5_VERIFY_WHISPER !== '0';
        this.pronunciationDict = loadPronunciationDict(config?.pronunciationDictPath || DEFAULT_DICT_PATH);
        try {
            this.refAudioSha256 = crypto
                .createHash('sha256')
                .update(fs.readFileSync(this.referenceAudioPath))
                .digest('hex')
                .slice(0, 16);
        } catch {
            this.refAudioSha256 = 'missing';
        }
        const info = describeF5CheckpointLicense(this.modelConfig);
        console.error(`[F5] Checkpoint: ${info.checkpoint} | ${info.licenseNote}`);
    }

    private resolveReferenceAudioPath(envPath?: string): string {
        if (envPath) {
            return path.isAbsolute(envPath)
                ? envPath
                : path.resolve(process.cwd(), envPath);
        }

        return path.resolve(
            __dirname,
            '..',
            '..',
            'assests',
            'shorter-better-reference-audio.wav'
        );
    }

    private async runPythonTts(text: string, outputPath: string): Promise<void> {
        const outputDir = path.dirname(outputPath);
        await fs.promises.mkdir(outputDir, { recursive: true });

        const scriptPath = path.join(
            outputDir,
            `f5_tts_${Date.now()}_${Math.random().toString(36).slice(2)}.py`
        );

        const initKwargs = buildF5InitKwargs(this.modelConfig);
        const pythonCode = `import soundfile as sf\n` +
            `from f5_tts.api import F5TTS\n\n` +
            `REFERENCE_AUDIO = ${JSON.stringify(this.referenceAudioPath)}\n` +
            `REFERENCE_TEXT = ${JSON.stringify(this.referenceText)}\n` +
            `GENERATE_TEXT = ${JSON.stringify(text)}\n` +
            `OUTPUT_FILE = ${JSON.stringify(outputPath)}\n` +
            `INIT_KWARGS = ${JSON.stringify(initKwargs)}\n\n` +
            `tts = F5TTS(**INIT_KWARGS)\n` +
            `print(f"[F5] Resolved ckpt_file={getattr(tts, 'ckpt_file', 'default')} model={INIT_KWARGS.get('model', 'default')}", flush=True)\n` +
            `wav, sr, _ = tts.infer(\n` +
            `    ref_file=REFERENCE_AUDIO,\n` +
            `    ref_text=REFERENCE_TEXT,\n` +
            `    gen_text=GENERATE_TEXT,\n` +
            `)\n` +
            `sf.write(OUTPUT_FILE, wav, sr)\n`;

        await fs.promises.writeFile(scriptPath, pythonCode, 'utf8');

        try {
            await this.runPythonScript(scriptPath);
        } finally {
            await fs.promises.rm(scriptPath, { force: true });
        }

        if (!fs.existsSync(outputPath)) {
            throw new Error(`F5 TTS did not produce output file: ${outputPath}`);
        }
    }

    private async runPythonBatch(
        tasks: Array<{
            spokenText: string;
            canonicalText: string;
            outputPath: string;
            timingsPath: string;
            originalIndex: number;
            isShort: boolean;
        }>,
        outputDir: string,
        totalScenes: number,
        speed: number,
        onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>
    ): Promise<void> {
        if (tasks.length === 0) return;

        await fs.promises.mkdir(outputDir, { recursive: true });
        const workerScript = path.resolve(__dirname, 'f5_batch_worker.py');
        const configPath = path.join(
            outputDir,
            `f5_batch_cfg_${Date.now()}_${Math.random().toString(36).slice(2)}.json`
        );
        const initKwargs = buildF5InitKwargs(this.modelConfig);

        await fs.promises.writeFile(
            configPath,
            JSON.stringify({
                referenceAudioPath: this.referenceAudioPath,
                referenceText: this.referenceText,
                initKwargs,
                speed,
                nfeStep: this.nfeStep,
                verifyWhisper: this.verifyWhisper,
                whisperModel: this.whisperModel,
                tasks: tasks.map((t, idx) => ({
                    spokenText: t.spokenText,
                    canonicalText: t.canonicalText,
                    outputPath: t.outputPath,
                    timingsPath: t.timingsPath,
                    isShort: t.isShort,
                    seedBase: 1337 + idx * 101,
                })),
            }),
            'utf8'
        );

        try {
            await this.runPythonScriptWithArgs([workerScript, configPath], (line) => {
                if (line.includes('[F5] Starting model load')) {
                    void onProgress?.({ type: 'model_loading', index: tasks[0]?.originalIndex ?? 0, total: totalScenes, provider: 'f5' });
                } else if (line.includes('[F5] Model loaded')) {
                    void onProgress?.({ type: 'model_loaded', index: tasks[0]?.originalIndex ?? 0, total: totalScenes, provider: 'f5' });
                } else {
                    const startMatch = line.match(/\[F5\] Starting inference (\d+)\/(\d+)/);
                    if (startMatch) {
                        const batchPos = parseInt(startMatch[1], 10) - 1;
                        void onProgress?.({ type: 'scene_start', index: tasks[batchPos]?.originalIndex ?? batchPos, total: totalScenes, provider: 'f5' });
                    }
                    const wroteMatch = line.match(/\[F5\] Wrote (\d+)\/(\d+):/);
                    if (wroteMatch) {
                        const batchPos = parseInt(wroteMatch[1], 10) - 1;
                        void onProgress?.({ type: 'scene_inferred', index: tasks[batchPos]?.originalIndex ?? batchPos, total: totalScenes, provider: 'f5' });
                    }
                }
            });
        } finally {
            await fs.promises.rm(configPath, { force: true });
        }

        for (const task of tasks) {
            if (!fs.existsSync(task.outputPath)) {
                throw new Error(`F5 TTS did not produce output file: ${task.outputPath}`);
            }
        }
    }

    private runPythonScript(scriptPath: string, onLine?: (line: string) => void): Promise<void> {
        return this.runPythonScriptWithArgs([scriptPath], onLine);
    }

    private runPythonScriptWithArgs(scriptArgs: string[], onLine?: (line: string) => void): Promise<void> {
        return new Promise((resolve, reject) => {
            const proc = spawn(this.pythonBin, scriptArgs, {
                stdio: ['ignore', 'pipe', 'pipe'],
            });

            let stderr = '';
            let stdout = '';
            let stdoutLineBuffer = '';

            proc.stdout.on('data', (data) => {
                const chunk = data.toString();
                stdout += chunk;
                if (onLine) {
                    stdoutLineBuffer += chunk;
                    const lines = stdoutLineBuffer.split(/\r?\n/);
                    stdoutLineBuffer = lines.pop() || '';
                    for (const line of lines) {
                        if (line.trim()) onLine(line);
                    }
                }
            });

            proc.stderr.on('data', (data) => {
                stderr += data.toString();
            });

            proc.on('error', (error) => {
                reject(error);
            });

            proc.on('close', (code) => {
                if (onLine && stdoutLineBuffer.trim()) {
                    onLine(stdoutLineBuffer);
                }
                if (code === 0) {
                    if (stdout.trim()) {
                        console.error(stdout.trim());
                    }
                    resolve();
                } else {
                    reject(
                        new Error(
                            `F5 TTS python process failed (code ${code}). ${stderr.trim()}`
                        )
                    );
                }
            });
        });
    }

    private sanitizeNarrationForF5(text: string): string {
    return text
        // remove instruction tags
        .replace(/\[PAUSE[^\]]*\]/gi, ' ')
        .replace(/\[.*?\]/g, ' ')
        .replace(/\[[^\]]+\]/g, ' ')

        // remove SSML-like tags
        .replace(/<[^>]+>/g, ' ')

        // hyphenated words => normal words
        .replace(/(\w)-(\w)/g, '$1 $2')

        // normalize punctuation that causes odd pauses
        .replace(/[–—]/g, ' ')
        .replace(/[_*~`]/g, ' ')

        // collapse repeated punctuation
        .replace(/([.!?,;:]){2,}/g, '$1')

        // normalize whitespace
        .replace(/\s+/g, ' ')
        .trim();
    }

    private addWavHeader(audioData: Buffer, sampleRate: number = 24000): Buffer {
        const numChannels = 1;
        const bitsPerSample = 16;
        const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
        const blockAlign = numChannels * (bitsPerSample / 8);
        const dataSize = audioData.length;

        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + dataSize, 4);
        header.write('WAVE', 8);
        header.write('fmt ', 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(numChannels, 22);
        header.writeUInt32LE(sampleRate, 24);
        header.writeUInt32LE(byteRate, 28);
        header.writeUInt16LE(blockAlign, 32);
        header.writeUInt16LE(bitsPerSample, 34);
        header.write('data', 36);
        header.writeUInt32LE(dataSize, 40);

        return Buffer.concat([header, audioData]);
    }

    private async createSilenceAudio(outputPath: string, durationSeconds: number): Promise<string> {
        const sampleRate = 24000;
        const numChannels = 1;
        const bitsPerSample = 16;
        const bytesPerSample = bitsPerSample / 8;
        const numSamples = Math.floor(sampleRate * durationSeconds);
        const dataSize = numSamples * numChannels * bytesPerSample;
        const silentData = Buffer.alloc(dataSize, 0);

        const wavBuffer = this.addWavHeader(silentData, sampleRate);
        const dir = path.dirname(outputPath);
        await fs.promises.mkdir(dir, { recursive: true });
        const wavPath = outputPath.replace(/\.\w+$/, '.wav');
        await fs.promises.writeFile(wavPath, wavBuffer);

        console.error(`💾 Silent audio created: ${wavPath} (${durationSeconds}s)`);
        return wavPath;
    }

    async generateNarrationAudios(
        jobId: string,
        narrations: string[],
        outputDir: string,
        options?: {
            isShort?: boolean;
            sceneIds?: string[];
            checkpoints?: VoiceoverCheckpointMap;
            onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>;
        }
    ): Promise<string[]> {
        const audioUrls: string[] = new Array(narrations.length);
        const isShort = options?.isShort === true;
        const speed = this.explicitSpeed ?? (isShort ? this.speedShort : this.speedLong);

        const batchTasks: Array<{
            spokenText: string;
            canonicalText: string;
            outputPath: string;
            timingsPath: string;
            sceneId: string;
            index: number;
            textHash: string;
        }> = [];

        for (let i = 0; i < narrations.length; i++) {
            const narration = narrations[i];
            const sceneId = options?.sceneIds?.[i] || `scene-${i + 1}`;
            const textHash = computeF5CacheHash({
                text: narration || '',
                speed,
                nfeStep: this.nfeStep,
                model: this.modelConfig.model || 'mrfakename/OpenF5-TTS-Base',
                ckptFile: this.modelConfig.ckptFile,
                vocabFile: this.modelConfig.vocabFile,
                refAudioSha256: this.refAudioSha256,
                dictVersion: this.pronunciationDict.version,
            });
            const cached = options?.checkpoints?.[i];

            if (cached && cached.url && cached.textHash === textHash) {
                console.error(`♻️ Skipping F5 narration part ${i + 1} of ${narrations.length} (checkpoint hit).`);
                audioUrls[i] = cached.url;
                await options?.onProgress?.({
                    type: 'scene_cached',
                    index: i,
                    total: narrations.length,
                    provider: 'f5',
                    url: cached.url,
                    textHash,
                });
                continue;
            }

            const outputPath = path.join(outputDir, `narration-part-${i + 1}.wav`);
            const timingsPath = path.join(outputDir, `narration-part-${i + 1}.timings.json`);

            if (!narration || narration.trim() === '') {
                console.error(`🔇 Empty narration detected - creating 1 second silence`);
                const silentPath = await this.createSilenceAudio(outputPath, 1.0);
                await saveSceneTimings(jobId, sceneId, { durationSec: 1.0, wordTimings: [] }).catch(() => {});
                batchTasks.push({ spokenText: '', canonicalText: '', outputPath: silentPath, timingsPath, sceneId, index: i, textHash });
            } else {
                const canonicalText = this.sanitizeNarrationForF5(narration);
                const spokenText = applyPronunciationDict(canonicalText, this.pronunciationDict);

                batchTasks.push({
                    spokenText,
                    canonicalText,
                    outputPath,
                    timingsPath,
                    sceneId,
                    index: i,
                    textHash,
                });
            }
        }

        const nonEmptyTasks = batchTasks.filter((task) => task.spokenText.trim() !== '');
        if (nonEmptyTasks.length > 0) {
            console.error(`Generating ${nonEmptyTasks.length} narration parts in a single F5 batch (speed=${speed})...`);
            await this.runPythonBatch(
                nonEmptyTasks.map(({ spokenText, canonicalText, outputPath, timingsPath, index }) => ({
                    spokenText,
                    canonicalText,
                    outputPath,
                    timingsPath,
                    originalIndex: index,
                    isShort,
                })),
                outputDir,
                narrations.length,
                speed,
                options?.onProgress
            );
        }

        for (let i = 0; i < batchTasks.length; i++) {
            const task = batchTasks[i];
            const audioPath = task.outputPath;
            try {
                if (task.spokenText.trim() !== '' && fs.existsSync(task.timingsPath)) {
                    const timings = JSON.parse(await fs.promises.readFile(task.timingsPath, 'utf8')) as SceneTimingRecord;
                    await saveSceneTimings(jobId, task.sceneId, timings);
                    await fs.promises.rm(task.timingsPath, { force: true });
                }
                await options?.onProgress?.({
                    type: 'scene_upload',
                    index: task.index,
                    total: narrations.length,
                    provider: 'f5',
                    textHash: task.textHash,
                });
                const publicId = (task.sceneId || `part-${task.index + 1}`).replace(/[^a-zA-Z0-9_-]/g, '-');
                console.error(`Uploading narration ${publicId} (part ${task.index + 1}) to Cloudinary...`);
                const upload = await this.cloudinaryService.uploadAudio(
                    audioPath,
                    `narrations/${jobId}`,
                    publicId
                );
                console.error(`✅ Narration part ${task.index + 1} uploaded: ${upload.secureUrl}`);
                audioUrls[task.index] = upload.secureUrl;
                
                if (options?.onProgress) {
                    await options.onProgress({
                        type: 'scene_done',
                        index: task.index,
                        total: narrations.length,
                        provider: 'f5',
                        url: upload.secureUrl,
                        textHash: task.textHash,
                    });
                } else if (!options?.isShort) {
                    try {
                        const redis = new Redis(process.env.REDIS_URL!);
                        await redis.rpush('pipeline:status:voiceoverUrls', upload.secureUrl);
                        await redis.expire('pipeline:status:voiceoverUrls', 86400 * 7);
                        await redis.quit();
                    } catch (e) {
                        console.error('Failed to push voiceover URL to Redis', e);
                    }
                }

                await fs.promises.rm(audioPath, { force: true });
            } catch (error) {
                await options?.onProgress?.({
                    type: 'scene_failed',
                    index: task.index,
                    total: narrations.length,
                    provider: 'f5',
                    error: error instanceof Error ? error.message : String(error),
                });
                console.error(`❌ Failed to upload narration part ${task.index + 1} (F5):`, error);
                throw error;
            }
        }

        return audioUrls;
    }
}

export default F5TTSService;