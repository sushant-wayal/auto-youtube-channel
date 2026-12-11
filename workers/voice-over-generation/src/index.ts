import GeminiTTSService, { VoiceoverCheckpointMap, VoiceoverProgressEvent } from './lib/gemini/gemini-tts-service';
import F5TTSService from './lib/f5/f5-tts-service';
import config, { validateConfig } from '../../../shared/config';
import path from 'path';
import fs from 'fs/promises';

export type { VoiceoverProgressEvent, VoiceoverCheckpointMap };

/**
 * Pure function: generates voice-over audio files for each narration and uploads to Cloudinary
 * @param perSceneNarration string[]
 * @param videoId string (for output folder naming)
 * @param voice string (optional voice selection)
 * @returns { urls: string[], providerUsed: 'gemini' | 'f5', fallbackUsed: boolean }
 */
export async function generateVoiceOvers({
    perSceneNarration,
    videoId,
    voice = 'Puck',
    isShort = false,
    checkpoints,
    onProgress,
}: {
    perSceneNarration: string[];
    videoId: string;
    voice?: string;
    isShort?: boolean;
    checkpoints?: VoiceoverCheckpointMap;
    onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>;
}): Promise<{ urls: string[]; providerUsed: 'gemini' | 'f5'; fallbackUsed: boolean }> {
    validateConfig(['cloudinary', 'voiceover']);

    const provider = (config.voiceover.provider || 'gemini').toLowerCase();
    const primary: 'gemini' | 'f5' = provider === 'f5' ? 'f5' : 'gemini';
    const fallback: 'gemini' | 'f5' = primary === 'gemini' ? 'f5' : 'gemini';
    const outputDir = path.join('voiceover_tmp', videoId);

    await fs.mkdir(outputDir, { recursive: true });

    // Maintain live checkpoints across primary -> fallback so fallback skips completed scenes
    const workingCheckpoints: VoiceoverCheckpointMap = { ...(checkpoints || {}) };
    const trackedProgress = async (ev: VoiceoverProgressEvent) => {
        if ((ev.type === 'scene_done' || ev.type === 'scene_cached') && ev.url && ev.textHash) {
            workingCheckpoints[ev.index] = {
                url: ev.url,
                provider: ev.provider,
                textHash: ev.textHash,
            };
        }
        await onProgress?.(ev);
    };

    const tryGenerate = async (method: 'gemini' | 'f5'): Promise<string[]> => {
        if (method === 'gemini') {
            validateConfig(['cloudinary', 'gemini']);
            const ttsService = new GeminiTTSService();
            return ttsService.generateNarrationAudios(
                videoId,
                perSceneNarration,
                outputDir,
                { voice, isShort, checkpoints: workingCheckpoints, onProgress: trackedProgress }
            );
        }

        const ttsService = new F5TTSService();
        return ttsService.generateNarrationAudios(
            videoId,
            perSceneNarration,
            outputDir,
            { isShort, checkpoints: workingCheckpoints, onProgress: trackedProgress }
        );
    };

    let lastError: unknown;

    for (let idx = 0; idx < 2; idx++) {
        const method = idx === 0 ? primary : fallback;
        try {
            console.error(`🎤 Voice-over provider selected: ${method}`);
            const urls = await tryGenerate(method);
            await fs.rm(outputDir, { recursive: true, force: true });
            return { urls, providerUsed: method, fallbackUsed: idx === 1 };
        } catch (error) {
            lastError = error;
            console.error(`❌ Voice-over generation failed with ${method}:`, error);
            if (idx === 0) {
                await onProgress?.({
                    type: 'provider_fallback',
                    index: 0,
                    total: perSceneNarration.length,
                    provider: primary,
                    fallbackTo: fallback,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            await fs.rm(outputDir, { recursive: true, force: true });
            await fs.mkdir(outputDir, { recursive: true });
        }
    }

    throw new Error(
        `Voice-over generation failed with ${primary} and ${fallback}: ${lastError instanceof Error ? lastError.message : String(lastError)
        }`
    );
}
