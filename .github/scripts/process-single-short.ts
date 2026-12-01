/**
 * GitHub Actions Script: Process a Single Short (Matrix job entry point)
 * Called by: process-short matrix job
 *
 * Each matrix runner calls this script with its own SHORT_INDEX, so all
 * shorts are rendered/voiced/assembled/uploaded in parallel instead of
 * sequentially (which previously took up to 120 min for 3–5 shorts).
 *
 * Required env vars:
 *   SHORT_INDEX           - 0-based index of the short to process
 *   SCRIPT_DATA           - full script JSON (from generate-script job output)
 *   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET
 *   GEMINI_API_KEY_1 / GEMINI_API_KEY_2
 *   YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN
 *   REDIS_URL
 */

import Redis from 'ioredis';
import { renderScenes } from '../../workers/video-scene-renderer/src/index';
import { generateVoiceOvers } from '../../workers/voice-over-generation/src/index';
import { assembleVideo } from '../../workers/video-assembler/src/index';
import { uploadToYouTube, formatYouTubeTitle } from '../../workers/youtube-upload/src/index';
import { validateConfig } from '../../shared/config';
import { getShortsPublishTimeByRank } from '../../shared/services/shorts-publish-time-service';
import CloudinaryService from '../../shared/services/cloudinary-service';

/**
 * Convert an IST time string (HH:MM) to a UTC ISO-8601 publish timestamp.
 */
function getPublishTimeFromISTTime(timeIST: string, dayOffset: number = 0): string {
    const now = new Date();
    const [hours, minutes] = timeIST.split(':').map(Number);

    // IST is UTC+5:30
    const istOffset = 5.5 * 60 * 60 * 1000;

    // Shift 'now' into IST context so date arithmetic is correct
    const istNow = new Date(now.getTime() + istOffset);

    // Set target time within IST context
    const targetIST = new Date(istNow);
    targetIST.setUTCHours(hours, minutes, 0, 0);
    targetIST.setUTCDate(targetIST.getUTCDate() + dayOffset);

    // Convert back to UTC for YouTube API
    return new Date(targetIST.getTime() - istOffset).toISOString();
}

interface ShortScene {
    id: string;
    narration: string;
    baseDuration: number;
    holdDuration: number;
    actions: any[];
}

interface ScriptData {
    script: {
        description: string;
        tags: string[];
        shorts: Array<{
            id: string;
            hook: string;
            instagramCaption?: string;
            caption?: string;
            scenes: ShortScene[];
        }>;
    };
}

/**
 * Atomically updates an existing short entry by shortIndex in Redis list,
 * or appends it if no existing entry with the same shortIndex is found.
 * This prevents rerun runs from creating duplicate entries (e.g. Short 4 for Short 2).
 */
export async function saveOrUpdateShortInRedis(redis: Redis, videoId: string, shortResult: any) {
    const listKey = `pipeline:shorts:${videoId}`;
    const newEntryStr = JSON.stringify(shortResult);
    const luaScript = `
        local listKey = KEYS[1]
        local newEntry = ARGV[1]
        local targetIdx = tonumber(ARGV[2])
        local ttl = tonumber(ARGV[3])

        local items = redis.call('LRANGE', listKey, 0, -1)
        local foundIndex = -1

        for i, raw in ipairs(items) do
            local success, decoded = pcall(cjson.decode, raw)
            if success and decoded and decoded.shortIndex == targetIdx then
                foundIndex = i - 1
                break
            end
        end

        if foundIndex >= 0 then
            redis.call('LSET', listKey, foundIndex, newEntry)
        else
            redis.call('RPUSH', listKey, newEntry)
        end

        redis.call('EXPIRE', listKey, ttl)
        return 'OK'
    `;

    try {
        await redis.eval(luaScript, 1, listKey, newEntryStr, String(shortResult.shortIndex), '604800');
    } catch (evalErr) {
        console.warn('⚠️ Lua atomic update failed, falling back to read-modify-write:', evalErr);
        const rawItems = await redis.lrange(listKey, 0, -1);
        let found = false;
        const updatedItems = rawItems.map((item: string) => {
            try {
                const parsed = JSON.parse(item);
                if (parsed.shortIndex === shortResult.shortIndex) {
                    found = true;
                    return newEntryStr;
                }
            } catch {}
            return item;
        });

        if (found) {
            await redis.del(listKey);
            await redis.rpush(listKey, ...updatedItems);
        } else {
            await redis.rpush(listKey, newEntryStr);
        }
        await redis.expire(listKey, 60 * 60 * 24 * 7);
    }
}

async function processSingleShort(videoId: string, shortIndex: number, scriptData: string) {
    validateConfig(['cloudinary', 'voiceover', 'youtube']);

    const data: ScriptData = JSON.parse(scriptData);
    const shorts = data.script.shorts;

    if (shortIndex < 0 || shortIndex >= shorts.length) {
        throw new Error(`SHORT_INDEX ${shortIndex} out of range (0–${shorts.length - 1})`);
    }

    const short = shorts[shortIndex];
    const shortId = `${videoId}-short-${shortIndex}`;

    console.error(`\n📱 Processing short ${shortIndex + 1}/${shorts.length}: ${short.hook || '(no hook)'}`);

    // Derive title: use hook field if present, otherwise fall back to first scene narration or short id
    const rawTitle = short.hook
        || short.scenes.find(s => s.narration)?.narration.slice(0, 60)
        || shortId;
    const shortTitle = formatYouTubeTitle(rawTitle, 100);

    const isAiRender = (process.env.SCENE_RENDER_METHOD || '').toLowerCase() === 'ai';

    if (!isAiRender) {
        // ── Validate hook scene ──────────────────────────────────────────────────
        const hookScene = short.scenes[0];
        if (!hookScene || hookScene.id !== 'hook') {
            throw new Error(`Short ${shortIndex + 1} must have first scene with id='hook'`);
        }
        if (hookScene.narration !== '') {
            throw new Error(`Hook scene must have empty narration (short ${shortIndex + 1})`);
        }
        if (hookScene.baseDuration < 0.8 || hookScene.baseDuration > 1.5) {
            console.warn(`⚠️ Hook scene duration ${hookScene.baseDuration}s outside recommended range 0.8–1.5s`);
        }

        console.error(`   Hook scene: ${hookScene.baseDuration}s (no narration)`);
    }

    const contentScenes = isAiRender ? short.scenes : short.scenes.slice(1);
    contentScenes.forEach((scene, idx) => {
        const totalDuration = scene.baseDuration + scene.holdDuration;
        const sceneNum = isAiRender ? idx + 1 : idx + 2;
        console.error(`   Scene ${sceneNum}: ${totalDuration}s (${scene.baseDuration}s base + ${scene.holdDuration}s hold)`);
    });

    // ── 1. Render scenes ─────────────────────────────────────────────────────
    console.error(`🎬 Rendering ${short.scenes.length} scenes...`);
    const { urls: clips, timings, animationStopTimes, perSceneSoundEvents } = await renderScenes({
        scenes: short.scenes,
        isShort: true,
        videoId: shortId,
    });

    // ── 2. Generate voice-overs ──────────────────────────────────────────────
    const allNarrations = short.scenes.map(scene => scene.narration);
    console.error(`🎤 Generating voice-over for ${allNarrations.length} scenes...`);
    const { urls: voiceovers } = await generateVoiceOvers({
        perSceneNarration: allNarrations,
        videoId: shortId,
        voice: 'Puck',
        isShort: true,
    });

    // ── 3. Assemble ──────────────────────────────────────────────────────────
    console.error(`🧩 Assembling short ${shortIndex + 1}...`);
    const contentNarrations = contentScenes.map(scene => scene.narration);
    const fullNarration = contentNarrations.join(' ');
    const assembled = await assembleVideo({
        jobId: shortId,
        videoId: shortId,
        narration: fullNarration,
        perSceneNarration: allNarrations,
        narrationAudios: voiceovers,
        clips,
        clipTimings: timings,
        animationStopTimes,
        perSceneSoundEvents: perSceneSoundEvents,
        isShort: true,
        voiceoverProvider: process.env.VOICEOVER_PROVIDER,
    });

    // ── 4. Upload to YouTube with ranked schedule time ────────────────────────
    const shortsRank = Math.min(shortIndex, 4); // cap at rank 4 (5 slots total)
    const shortsTime = await getShortsPublishTimeByRank(shortsRank);
    const scheduledPublishTime = getPublishTimeFromISTTime(shortsTime, 0);
    console.error(`📤 Uploading short ${shortIndex + 1} (Rank ${shortsRank + 1}) → scheduled ${shortsTime} IST (${scheduledPublishTime})...`);

    const { videoId: youtubeId } = await uploadToYouTube({
        videoUrl: assembled.outputUrl,
        isShort: true,
        title: shortTitle,
        description: data.script.description,
        tags: data.script.tags,
        privacyStatus: 'private', // required for scheduled publishing
        scheduledPublishTime,
    });

    console.error(`✅ Short ${shortIndex + 1} done: https://youtube.com/watch?v=${youtubeId} (Rank ${shortsRank + 1} – ${shortsTime} IST)`);

    const result = {
        shortIndex,
        shortId,
        youtubeId,
        videoUrl: assembled.outputUrl,
        scheduledPublishTime,
        rank: shortsRank + 1,
        caption: short.instagramCaption || short.caption || '',
        status: 'success',
    };

    // Persist result to Redis so the pipeline-status API can return it
    try {
        const redis = new Redis(process.env.REDIS_URL!);
        await saveOrUpdateShortInRedis(redis, videoId, result);
        await redis.quit();
        console.error(`✅ Short ${shortIndex} result stored in Redis`);
    } catch (redisErr) {
        console.error(`⚠️  Could not store short result in Redis (non-fatal):`, redisErr);
    }

    // Clean up intermediate scene clips and voiceovers from Cloudinary for this short
    try {
        const cloudinaryService = CloudinaryService.getInstance();
        await cloudinaryService.deleteFilesByUrls([...clips, ...voiceovers]);
        console.error(`🧹 Cleaned up intermediate Cloudinary clips for short ${shortIndex + 1}`);
    } catch (cleanupErr) {
        console.error(`⚠️ Non-fatal Cloudinary cleanup error for short ${shortIndex + 1}:`, cleanupErr);
    }

    return result;
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
    try {
        const videoId = process.argv[2];
        const shortIndexStr = process.env.SHORT_INDEX;
        const scriptData = process.env.SCRIPT_DATA;

        if (!videoId || shortIndexStr === undefined || !scriptData) {
            throw new Error('Missing required inputs: videoId (CLI arg), SHORT_INDEX (env), SCRIPT_DATA (env)');
        }

        const shortIndex = parseInt(shortIndexStr, 10);
        if (isNaN(shortIndex)) {
            throw new Error(`Invalid SHORT_INDEX: "${shortIndexStr}"`);
        }

        // Record this short as running without overwriting sibling shorts' completion state
        if (process.env.REDIS_URL) {
            try {
                const redis = new Redis(process.env.REDIS_URL);
                await saveOrUpdateShortInRedis(redis, videoId, {
                    shortIndex,
                    shortId: `${videoId}-short-${shortIndex}`,
                    status: 'running',
                });
                await redis.hset('pipeline:status:jobs', 'shortsProcessing', 'running');
                await redis.expire('pipeline:status:jobs', 60 * 60 * 24 * 7);
                await redis.quit();
            } catch (e) {
                console.error('⚠️ Could not mark short as running in Redis:', e);
            }
        }

        const result = await processSingleShort(videoId, shortIndex, scriptData);
        console.log(JSON.stringify(result, null, 2));
        process.exit(0);
    } catch (error: any) {
        console.error('❌ Short processing failed:', error);
        if (process.env.REDIS_URL) {
            try {
                const videoId = process.argv[2];
                const shortIndexStr = process.env.SHORT_INDEX;
                const shortIndex = shortIndexStr !== undefined ? parseInt(shortIndexStr, 10) : -1;
                const redis = new Redis(process.env.REDIS_URL);
                if (videoId && shortIndex >= 0) {
                    const failureResult = {
                        shortIndex,
                        shortId: `${videoId}-short-${shortIndex}`,
                        status: 'failure',
                        error: error?.message || 'Short processing failed',
                    };
                    await saveOrUpdateShortInRedis(redis, videoId, failureResult);
                }
                // Do not set jobs.shortsProcessing to 'failure' here: sibling shorts may still be running.
                // shorts-status-update sets the aggregate job status after all matrix jobs finish.
                await redis.quit();
                console.error(`⚠️ Recorded failure for short ${shortIndex} to Redis`);
            } catch (redisErr) {
                console.error('⚠️ Could not store short failure to Redis:', redisErr);
            }
        }
        process.exit(1);
    }
})();
