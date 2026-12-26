import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import Redis from 'ioredis';
import CloudinaryService from '../../../../../shared/services/cloudinary-service';
import type { VoiceoverCheckpointMap, VoiceoverProgressEvent } from '../gemini/gemini-tts-service';

export interface F5TTSConfig {
    referenceAudioPath?: string;
    referenceText?: string;
    pythonBin?: string;
    model?: string;
    ckptFile?: string;
    vocabFile?: string;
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

/** Report resolved checkpoint and licence warning so monetisation conflicts are explicit. */
export function describeF5CheckpointLicense(cfg: Pick<F5TTSConfig, 'model' | 'ckptFile' | 'vocabFile'>): {
    checkpoint: string;
    licenseNote: string;
    isDefaultNonCommercial: boolean;
} {
    const kwargs = buildF5InitKwargs(cfg);
    if (!kwargs.ckpt_file) {
        return {
            checkpoint: kwargs.model ? `${kwargs.model} (default HF checkpoint)` : 'F5TTS_v1_Base (default SWivid HF checkpoint)',
            licenseNote: 'WARNING: official SWivid F5-TTS checkpoints are CC-BY-NC-4.0 (non-commercial) — conflicts with a monetised channel. Set F5_MODEL/F5_CKPT_FILE/F5_VOCAB_FILE to a permissively licensed checkpoint.',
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
        tasks: Array<{ text: string; outputPath: string; originalIndex: number }>,
        outputDir: string,
        totalScenes: number,
        onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>
    ): Promise<void> {
        if (tasks.length === 0) {
            return;
        }

        await fs.promises.mkdir(outputDir, { recursive: true });

        const scriptPath = path.join(
            outputDir,
            `f5_tts_batch_${Date.now()}_${Math.random().toString(36).slice(2)}.py`
        );
        const tasksPath = path.join(
            outputDir,
            `f5_tts_tasks_${Date.now()}_${Math.random().toString(36).slice(2)}.json`
        );

        const initKwargs = buildF5InitKwargs(this.modelConfig);
        const pythonCode =
            `import json\n` +
            `import time\n` +
            `import traceback\n` +
            `import soundfile as sf\n` +
            `from f5_tts.api import F5TTS\n\n` +

            `REFERENCE_AUDIO = ${JSON.stringify(this.referenceAudioPath)}\n` +
            `REFERENCE_TEXT = ${JSON.stringify(this.referenceText)}\n` +
            `TASKS_PATH = ${JSON.stringify(tasksPath)}\n` +
            `INIT_KWARGS = ${JSON.stringify(initKwargs)}\n\n` +

            `print("[F5] Script started", flush=True)\n` +

            `with open(TASKS_PATH, 'r', encoding='utf-8') as f:\n` +
            `    tasks = json.load(f)\n\n` +

            `print(f"[F5] Loaded {len(tasks)} tasks", flush=True)\n` +

            `for idx, task in enumerate(tasks, start=1):\n` +
            `    text = task['text']\n` +
            `    print(\n` +
            `        f"[F5] Task {idx}: chars={len(text)} words={len(text.split())}",\n` +
            `        flush=True\n` +
            `    )\n` +

            `print("[F5] Starting model load...", flush=True)\n` +
            `model_load_start = time.time()\n` +

            `tts = F5TTS(**INIT_KWARGS)\n` +
            `print(f"[F5] Resolved ckpt_file={getattr(tts, 'ckpt_file', 'default')} model={INIT_KWARGS.get('model', 'default')}", flush=True)\n\n` +

            `print(\n` +
            `    f"[F5] Model loaded in {time.time() - model_load_start:.2f}s",\n` +
            `    flush=True\n` +
            `)\n\n` +

            `for idx, task in enumerate(tasks, start=1):\n` +
            `    text = task['text']\n` +
            `    output_path = task['outputPath']\n\n` +

            `    print(\n` +
            `        f"[F5] Starting inference {idx}/{len(tasks)}",\n` +
            `        flush=True\n` +
            `    )\n` +

            `    inference_start = time.time()\n\n` +

            `    try:\n` +
            `        wav, sr, _ = tts.infer(\n` +
            `            ref_file=REFERENCE_AUDIO,\n` +
            `            ref_text=REFERENCE_TEXT,\n` +
            `            gen_text=text,\n` +
            `        )\n\n` +

            `        inference_time = time.time() - inference_start\n\n` +

            `        print(\n` +
            `            f"[F5] Inference {idx} completed in {inference_time:.2f}s",\n` +
            `            flush=True\n` +
            `        )\n\n` +

            `        sf.write(output_path, wav, sr)\n\n` +

            `        print(\n` +
            `            f"[F5] Wrote {idx}/{len(tasks)}: {output_path}",\n` +
            `            flush=True\n` +
            `        )\n` +

            `    except Exception as e:\n` +
            `        print(\n` +
            `            f"[F5] ERROR during task {idx}: {str(e)}",\n` +
            `            flush=True\n` +
            `        )\n` +
            `        traceback.print_exc()\n` +
            `        raise\n`;

        await fs.promises.writeFile(scriptPath, pythonCode, 'utf8');
        await fs.promises.writeFile(tasksPath, JSON.stringify(tasks), 'utf8');

        try {
            let lineBuf = '';
            await this.runPythonScript(scriptPath, (line) => {
                if (line.includes('[F5] Starting model load')) {
                    void onProgress?.({
                        type: 'model_loading',
                        index: tasks[0]?.originalIndex ?? 0,
                        total: totalScenes,
                        provider: 'f5',
                    });
                } else if (line.includes('[F5] Model loaded')) {
                    void onProgress?.({
                        type: 'model_loaded',
                        index: tasks[0]?.originalIndex ?? 0,
                        total: totalScenes,
                        provider: 'f5',
                    });
                } else {
                    const startMatch = line.match(/\[F5\] Starting inference (\d+)\/(\d+)/);
                    if (startMatch) {
                        const batchPos = parseInt(startMatch[1], 10) - 1;
                        const origIdx = tasks[batchPos]?.originalIndex ?? batchPos;
                        void onProgress?.({
                            type: 'scene_start',
                            index: origIdx,
                            total: totalScenes,
                            provider: 'f5',
                        });
                    }
                    const wroteMatch = line.match(/\[F5\] Wrote (\d+)\/(\d+):/);
                    if (wroteMatch) {
                        const batchPos = parseInt(wroteMatch[1], 10) - 1;
                        const origIdx = tasks[batchPos]?.originalIndex ?? batchPos;
                        void onProgress?.({
                            type: 'scene_inferred',
                            index: origIdx,
                            total: totalScenes,
                            provider: 'f5',
                        });
                    }
                }
                void lineBuf;
            });
        } finally {
            await fs.promises.rm(scriptPath, { force: true });
            await fs.promises.rm(tasksPath, { force: true });
        }

        for (const task of tasks) {
            if (!fs.existsSync(task.outputPath)) {
                throw new Error(`F5 TTS did not produce output file: ${task.outputPath}`);
            }
        }
    }

    private runPythonScript(scriptPath: string, onLine?: (line: string) => void): Promise<void> {
        return new Promise((resolve, reject) => {
            const proc = spawn(this.pythonBin, [scriptPath], {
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
            checkpoints?: VoiceoverCheckpointMap;
            onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>;
        }
    ): Promise<string[]> {
        const audioUrls: string[] = new Array(narrations.length);

        const batchTasks: Array<{ text: string; outputPath: string; index: number; textHash: string }> = [];

        for (let i = 0; i < narrations.length; i++) {
            const narration = narrations[i];
            const textHash = crypto.createHash('sha256').update(narration || '').digest('hex').slice(0, 16);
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

            if (!narration || narration.trim() === '') {
                console.error(`🔇 Empty narration detected - creating 1 second silence`);
                const silentPath = await this.createSilenceAudio(outputPath, 1.0);
                batchTasks.push({ text: '', outputPath: silentPath, index: i, textHash });
            } else {
                const sanitizedNarration = this.sanitizeNarrationForF5(narration);

                batchTasks.push({
                    text: sanitizedNarration,
                    outputPath,
                    index: i,
                    textHash,
                });
            }
        }

        const nonEmptyTasks = batchTasks.filter((task) => task.text.trim() !== '');
        if (nonEmptyTasks.length > 0) {
            console.error(`Generating ${nonEmptyTasks.length} narration parts in a single F5 batch...`);
            await this.runPythonBatch(
                nonEmptyTasks.map(({ text, outputPath, index }) => ({ text, outputPath, originalIndex: index })),
                outputDir,
                narrations.length,
                options?.onProgress
            );
        }

        for (let i = 0; i < batchTasks.length; i++) {
            const task = batchTasks[i];
            const audioPath = task.outputPath;
            try {
                await options?.onProgress?.({
                    type: 'scene_upload',
                    index: task.index,
                    total: narrations.length,
                    provider: 'f5',
                    textHash: task.textHash,
                });
                console.error(`Uploading narration part ${task.index + 1} to Cloudinary...`);
                const upload = await this.cloudinaryService.uploadAudio(
                    audioPath,
                    `narrations/${jobId}`,
                    `part-${task.index + 1}`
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