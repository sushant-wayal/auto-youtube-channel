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
    sceneIds,
    videoId,
    voice = 'Puck',
    isShort = false,
    speed,
    checkpoints,
    onProgress,
}: {
    perSceneNarration: string[];
    sceneIds?: string[];
    videoId: string;
    voice?: string;
    isShort?: boolean;
    speed?: number;
    checkpoints?: VoiceoverCheckpointMap;
    onProgress?: (event: VoiceoverProgressEvent) => void | Promise<void>;
}): Promise<{ urls: string[]; providerUsed: 'gemini' | 'f5'; fallbackUsed: boolean }> {
    validateConfig(['cloudinary', 'voiceover']);

    const configured = (config.voiceover.provider || 'f5').toLowerCase();
    if (configured !== 'f5') {
        console.warn(`⚠️ Ignoring VOICEOVER_PROVIDER="${configured}" — pipeline is locked to F5-TTS only (no Gemini TTS fallback).`);
    }
    const maxAttempts = 3;
    const outputDir = path.join('voiceover_tmp', videoId);

    await fs.mkdir(outputDir, { recursive: true });

    // Preserve live checkpoints across retry attempts so completed scenes are not re-synthesized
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

    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            console.error(`🎤 Voice-over provider: f5 (attempt ${attempt}/${maxAttempts})`);
            const ttsService = new F5TTSService(speed !== undefined ? { speed } : undefined);
            const urls = await ttsService.generateNarrationAudios(
                videoId,
                perSceneNarration,
                outputDir,
                { isShort, sceneIds, checkpoints: workingCheckpoints, onProgress: trackedProgress }
            );
            await fs.rm(outputDir, { recursive: true, force: true });
            return { urls, providerUsed: 'f5', fallbackUsed: false };
        } catch (error) {
            lastError = error;
            console.error(`❌ F5-TTS attempt ${attempt}/${maxAttempts} failed:`, error);
            if (attempt < maxAttempts) {
                await onProgress?.({
                    type: 'scene_retrying',
                    index: 0,
                    total: perSceneNarration.length,
                    provider: 'f5',
                    attempt,
                    maxAttempts,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            await fs.rm(outputDir, { recursive: true, force: true });
            await fs.mkdir(outputDir, { recursive: true });
        }
    }

    throw new Error(
        `F5-TTS voice-over generation failed after ${maxAttempts} attempts: ${
            lastError instanceof Error ? lastError.message : String(lastError)
        }`
    );
}
