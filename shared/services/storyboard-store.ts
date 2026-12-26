import fs from 'fs';
import path from 'path';
import Redis from 'ioredis';

export interface StoredVideoStoryboard {
    visualStyle: string;
    recurringSubject: string;
    palette: string[];
    scenes: Array<{
        sceneId: string;
        visualPremise: string;
        transitionIn: string;
        transitionOut: string;
        beats: Array<{
            start: number;
            end: number;
            narrationAnchor: string;
            dramaticPurpose: string;
            visualAction: string;
            composition: string;
            depthAndLighting: string;
            cameraMove: string;
            transition: string;
            onScreenWords: string[];
        }>;
        soundEvents: Array<{
            t: number;
            type: string;
            intensity?: number;
            duration?: number;
            visualMoment: string;
        }>;
    }>;
}

const STORYBOARD_TTL_SEC = 72 * 60 * 60; // 72h matches Phase 5 rerun/cache window

function localStoryboardPath(videoId: string): string {
    const root = process.env.PIPELINE_DRY_RUN_DIR || path.resolve('out', 'dry-run');
    return path.join(root, 'storyboards', `${videoId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

function keyFor(videoId: string): string {
    return `pipeline:storyboard:${videoId}`;
}

export async function saveVideoStoryboard(videoId: string, board: StoredVideoStoryboard): Promise<void> {
    if (process.env.PIPELINE_DRY_RUN === '1' || !process.env.REDIS_URL) {
        const fp = localStoryboardPath(videoId);
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, JSON.stringify(board), 'utf8');
        return;
    }
    const redis = new Redis(process.env.REDIS_URL);
    try {
        await redis.set(keyFor(videoId), JSON.stringify(board), 'EX', STORYBOARD_TTL_SEC);
    } finally {
        await redis.quit().catch(() => {});
    }
}

export async function loadVideoStoryboard(videoId: string): Promise<StoredVideoStoryboard | null> {
    if (process.env.PIPELINE_DRY_RUN === '1' || !process.env.REDIS_URL) {
        const fp = localStoryboardPath(videoId);
        if (!fs.existsSync(fp)) return null;
        try {
            return JSON.parse(fs.readFileSync(fp, 'utf8')) as StoredVideoStoryboard;
        } catch {
            return null;
        }
    }
    const redis = new Redis(process.env.REDIS_URL);
    try {
        const raw = await redis.get(keyFor(videoId));
        return raw ? (JSON.parse(raw) as StoredVideoStoryboard) : null;
    } finally {
        await redis.quit().catch(() => {});
    }
}
