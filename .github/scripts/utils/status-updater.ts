import Redis from 'ioredis';
import {
    PipelineProgressTracker,
    PIPELINE_TTL_SECONDS,
    resolveRunContext,
} from '../../../shared/progress/tracker';
import type { StageId, StageStatus } from '../../../shared/progress/types';

export { PipelineProgressTracker, resolveRunContext };

const TTL = PIPELINE_TTL_SECONDS;

function getClient(): Redis {
    if (!process.env.REDIS_URL) {
        throw new Error('REDIS_URL is required for pipeline status updates');
    }
    return new Redis(process.env.REDIS_URL);
}

let sharedTracker: PipelineProgressTracker | null = null;

/**
 * Returns a process-scoped PipelineProgressTracker sharing one Redis connection.
 * Returns null if REDIS_URL is not configured.
 */
export function getProgressTracker(): PipelineProgressTracker | null {
    if (!process.env.REDIS_URL) return null;
    if (!sharedTracker) {
        sharedTracker = new PipelineProgressTracker();
    }
    return sharedTracker;
}

export async function closeProgressTracker(): Promise<void> {
    if (sharedTracker) {
        await sharedTracker.close();
        sharedTracker = null;
    }
}

export async function initPipeline(
    videoId: string,
    videoTitle?: string,
    runId?: string,
    extra?: { voiceoverProvider?: string; sceneRenderMethod?: string }
) {
    const tracker = new PipelineProgressTracker({ runId });
    try {
        await tracker.initRun({
            videoId,
            videoTitle,
            voiceoverProvider: extra?.voiceoverProvider,
            sceneRenderMethod: extra?.sceneRenderMethod,
        });
    } finally {
        await tracker.close();
    }
}

export async function setJobStatus(jobKey: string, status: 'running' | 'success' | 'failure' | 'skipped') {
    const redis = getClient();
    try {
        await redis.hset('pipeline:status:jobs', jobKey, status);
        await redis.expire('pipeline:status:jobs', TTL);
    } finally {
        await redis.quit();
    }
}

export async function setMetadata(fields: Record<string, string>) {
    const tracker = getProgressTracker();
    if (tracker) {
        await tracker.setRunMeta(fields);
        return;
    }
    const redis = getClient();
    try {
        await redis.hset('pipeline:status:metadata', fields);
        await redis.expire('pipeline:status:metadata', TTL);
    } finally {
        await redis.quit();
    }
}

export async function getMetadata(key: string): Promise<string | null> {
    const redis = getClient();
    try {
        const { runId } = resolveRunContext();
        const runVal = await redis.hget(`pipeline:run:${runId}:meta`, key);
        if (runVal !== null) return runVal;
        return await redis.hget('pipeline:status:metadata', key);
    } finally {
        await redis.quit();
    }
}

export async function clearList(listKey: string) {
    const redis = getClient();
    try {
        const { runId } = resolveRunContext();
        await redis.del(`pipeline:status:${listKey}`);
        if (listKey === 'voiceoverUrls') {
            await redis.del(`pipeline:run:${runId}:voiceover_urls`);
        } else if (listKey === 'sceneUrls') {
            await redis.del(`pipeline:run:${runId}:scene_urls`);
        }
    } finally {
        await redis.quit();
    }
}

export async function pushArrayItem(listKey: string, item: string | object) {
    const redis = getClient();
    try {
        const val = typeof item === 'string' ? item : JSON.stringify(item);
        await redis.rpush(`pipeline:status:${listKey}`, val);
        await redis.expire(`pipeline:status:${listKey}`, TTL);
    } finally {
        await redis.quit();
    }
}

export async function setOverallStatus(status: 'success' | 'failure') {
    const redis = getClient();
    try {
        const { runId } = resolveRunContext();
        await redis.set('pipeline:status:overall', status, 'EX', TTL);
        await redis.hset(`pipeline:run:${runId}:meta`, 'overallStatus', status);
        await redis.expire(`pipeline:run:${runId}:meta`, TTL);
    } finally {
        await redis.quit();
    }
}

export async function updateStageStatusSafe(
    stageId: StageId,
    status: StageStatus,
    verifiedPct: number,
    currentActivity: string
): Promise<void> {
    const tracker = getProgressTracker();
    if (!tracker) return;
    await tracker.updateStage(
        stageId,
        {
            status,
            measurability: 'partial',
            verifiedPct,
            completedUnits: status === 'success' ? 1 : 0,
            totalUnits: 1,
            currentActivity,
        },
        { force: true }
    );
}
