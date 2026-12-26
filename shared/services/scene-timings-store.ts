import fs from 'fs';
import path from 'path';
import Redis from 'ioredis';

export interface WordTiming {
    word: string;
    start: number;
    end: number;
}

export interface SceneTimingRecord {
    durationSec: number;
    wordTimings: WordTiming[];
    speed?: number;
    qa?: {
        chunks: number;
        retries: number;
        worstScore: number;
        whisperAligned: boolean;
    };
}

export const SCENE_TIMINGS_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function sceneTimingsRedisKey(videoId: string, sceneId: string): string {
    return `pipeline:timings:${videoId}:${sceneId}`;
}

export async function saveSceneTimings(
    videoId: string,
    sceneId: string,
    record: SceneTimingRecord
): Promise<void> {
    if (process.env.PIPELINE_DRY_RUN === '1' || !process.env.REDIS_URL) {
        const baseDir = process.env.PIPELINE_DRY_RUN_DIR || path.resolve('out', 'dry-run');
        const dest = path.join(baseDir, 'timings', videoId, `${sceneId}.json`);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.writeFile(dest, JSON.stringify(record, null, 2), 'utf8');
        return;
    }

    const redis = new Redis(process.env.REDIS_URL);
    try {
        await redis.set(
            sceneTimingsRedisKey(videoId, sceneId),
            JSON.stringify(record),
            'EX',
            SCENE_TIMINGS_TTL_SECONDS
        );
    } finally {
        await redis.quit();
    }
}

export async function loadSceneTimings(
    videoId: string,
    sceneId: string
): Promise<SceneTimingRecord | null> {
    if (process.env.PIPELINE_DRY_RUN === '1' || !process.env.REDIS_URL) {
        const baseDir = process.env.PIPELINE_DRY_RUN_DIR || path.resolve('out', 'dry-run');
        const src = path.join(baseDir, 'timings', videoId, `${sceneId}.json`);
        if (!fs.existsSync(src)) return null;
        return JSON.parse(await fs.promises.readFile(src, 'utf8')) as SceneTimingRecord;
    }

    const redis = new Redis(process.env.REDIS_URL);
    try {
        const raw = await redis.get(sceneTimingsRedisKey(videoId, sceneId));
        return raw ? (JSON.parse(raw) as SceneTimingRecord) : null;
    } finally {
        await redis.quit();
    }
}
