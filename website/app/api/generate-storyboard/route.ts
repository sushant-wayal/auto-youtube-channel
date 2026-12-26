import { NextRequest, NextResponse } from "next/server";
import Redis from "ioredis";
import SceneHtmlGenerationService, { VideoStoryboard } from "@/lib/scene-html/scene-html-generation";

export const maxDuration = 300;
const STORYBOARD_TTL_SEC = 72 * 60 * 60;

async function readCachedStoryboard(videoId: string): Promise<VideoStoryboard | null> {
  if (!process.env.REDIS_URL) return null;
  const redis = new Redis(process.env.REDIS_URL);
  try {
    const raw = await redis.get(`pipeline:storyboard:${videoId}`);
    return raw ? (JSON.parse(raw) as VideoStoryboard) : null;
  } catch {
    return null;
  } finally {
    await redis.quit().catch(() => {});
  }
}

async function writeCachedStoryboard(videoId: string, board: VideoStoryboard): Promise<void> {
  if (!process.env.REDIS_URL) return;
  const redis = new Redis(process.env.REDIS_URL);
  try {
    await redis.set(`pipeline:storyboard:${videoId}`, JSON.stringify(board), "EX", STORYBOARD_TTL_SEC);
  } catch (err) {
    console.warn("[Storyboard] Failed to cache video storyboard in Redis:", err);
  } finally {
    await redis.quit().catch(() => {});
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const videoId = typeof body.videoId === "string" ? body.videoId.trim() : "";
    const scenes = Array.isArray(body.scenes) ? body.scenes : [];
    const isShort = body.isShort === true;

    if (!videoId || scenes.length === 0) {
      return NextResponse.json({ error: "videoId and non-empty scenes array are required" }, { status: 400 });
    }

    const cached = await readCachedStoryboard(videoId);
    if (cached) {
      console.log(`[Storyboard] Reusing cached video-wide storyboard for ${videoId}`);
      return NextResponse.json({ storyboard: cached, cached: true });
    }

    const service = new SceneHtmlGenerationService();
    const storyboard = await service.generateVideoStoryboard({
      videoId,
      isShort,
      scenes: scenes.map((s: Record<string, unknown>, idx: number) => ({
        id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `scene-${idx + 1}`,
        sceneTitle: typeof s.sceneTitle === "string" ? s.sceneTitle : undefined,
        narration: typeof s.narration === "string" ? s.narration : "",
        duration: typeof s.duration === "number" && Number.isFinite(s.duration) ? s.duration : 30,
      })),
    });

    await writeCachedStoryboard(videoId, storyboard);
    return NextResponse.json({ storyboard, cached: false });
  } catch (error) {
    console.error("Video storyboard generation error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to generate video storyboard" },
      { status: 500 },
    );
  }
}
