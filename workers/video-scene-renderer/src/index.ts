import { ClipsRenderService, SceneRenderProgressEvent } from './lib/actios-to-clips';
import { SceneIR } from './types';
import { config, validateConfig } from '../../../shared/config';
import type { WordTiming } from '../../../shared/services/scene-timings-store';
import type { SoundEvent } from '../../video-assembler/src/lib/assests/sfx-mixer';
import type { VideoFormat } from '../../../shared/services/content-formats';
import path from 'path';

export type { SceneRenderProgressEvent };

/**
 * Pure function: renders scenes to video clips and uploads to Cloudinary
 * @param scenes SceneIR[]
 * @param videoId string (for output folder naming)
 * @param isShort boolean (default: false) - whether video is short form
 * @returns { urls, timings, animationStopTimes, perSceneSoundEvents }
 */
export async function renderScenes({
    scenes,
    isShort = false,
    videoId,
    measuredDurations,
    wordTimingsByScene,
    skipSharedSceneList = false,
    format,
    onProgress,
}: {
    scenes: SceneIR[];
    isShort?: boolean;
    videoId: string;
    measuredDurations?: Array<number | null | undefined>;
    wordTimingsByScene?: Array<WordTiming[] | undefined>;
    skipSharedSceneList?: boolean;
    format?: VideoFormat;
    onProgress?: (event: SceneRenderProgressEvent) => void | Promise<void>;
}): Promise<{ urls: string[]; timings: number[]; animationStopTimes: number[]; perSceneSoundEvents: SoundEvent[][] }> {
    const renderMethod = config.sceneRendering.method === 'ai' ? 'ai' : 'code';
    validateConfig(renderMethod === 'ai' ? ['cloudinary', 'website'] : ['cloudinary']);

    const { width, height, fps } = isShort ? config.video.short : config.video.long;
    const outputDir = path.join(config.workDir, videoId, 'scenes');
    const service = new ClipsRenderService(scenes, videoId, {
        renderMethod,
        isShort,
        websiteDomain: config.website.domain,
        measuredDurations,
        wordTimingsByScene,
        skipSharedSceneList,
        format,
        onProgress,
    });
    return service.renderScenes(width, height, fps, outputDir);
}
