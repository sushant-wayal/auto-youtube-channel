import { NextRequest, NextResponse } from 'next/server';
import Redis from 'ioredis';
import { LiveNotificationStatus, sendLivePipelineUpdate } from '@/lib/pipeline-progress/live-notifier';

export const dynamic = 'force-dynamic';

const WEBHOOK_SECRET = process.env.PIPELINE_WEBHOOK_SECRET;

let sharedRedis: Redis | null = null;
let sharedRedisUrl: string | null = null;

function getRedisClient(): Redis {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) throw new Error('REDIS_URL not configured');
    if (!sharedRedis || sharedRedisUrl !== redisUrl || sharedRedis.status === 'end') {
        sharedRedis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
        sharedRedis.on?.('error', (err) => {
            console.error('[pipeline-live-update] Redis error:', err?.message || err);
        });
        sharedRedisUrl = redisUrl;
    }
    return sharedRedis;
}

// POST /api/pipeline-live-update — Redis-minimal trigger for Android Live Update pushes
export async function POST(req: NextRequest) {
    const authHeader = req.headers.get('authorization');
    if (!WEBHOOK_SECRET || authHeader !== `Bearer ${WEBHOOK_SECRET}`) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const body = await req.json().catch(() => ({}));
        const runId = typeof body?.runId === 'string' || typeof body?.runId === 'number' ? String(body.runId).trim() : '';
        const force = Boolean(body?.force);
        const overrideStatus = typeof body?.status === 'string'
            ? (body.status as LiveNotificationStatus)
            : undefined;

        if (!runId) {
            return NextResponse.json({ ok: false, error: 'Missing runId' }, { status: 400 });
        }

        const redis = getRedisClient();
        const result = await sendLivePipelineUpdate(redis, runId, { force, overrideStatus });
        return NextResponse.json(result, { status: result.ok ? 200 : 500 });
    } catch (err: any) {
        console.error('[pipeline-live-update] Error:', err);
        return NextResponse.json({ ok: false, error: err?.message || String(err) }, { status: 500 });
    }
}
