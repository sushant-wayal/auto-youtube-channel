import { NextRequest, NextResponse } from "next/server";
import Redis from "ioredis";
import { verifyJarvisAuth } from "@/lib/jarvis-auth";

const INSTAGRAM_REEL_QUEUE_KEY = "instagram:reel-queue";
const MAX_REEL_ATTEMPTS = 3;

function isQueueItemDue(item: any, nowMs: number): boolean {
  if (!item || item.status === "published" || item.status === "publishing") return false;
  if (item.status === "failed") {
    if ((Number(item.attempts) || 0) >= MAX_REEL_ATTEMPTS) return false;
    if (item.nextAttemptAt && new Date(item.nextAttemptAt).getTime() > nowMs) return false;
  }
  if (!item.scheduledPublishTime) return true;
  const scheduledMs = new Date(item.scheduledPublishTime).getTime();
  return Number.isNaN(scheduledMs) || scheduledMs <= nowMs;
}

async function countDueReels(): Promise<number> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return 0;

  const redis = new Redis(redisUrl);
  try {
    const entries = await redis.hgetall(INSTAGRAM_REEL_QUEUE_KEY);
    const nowMs = Date.now();
    let due = 0;
    for (const raw of Object.values(entries)) {
      try {
        if (isQueueItemDue(JSON.parse(raw), nowMs)) due++;
      } catch {
        // Ignore malformed queue rows.
      }
    }
    return due;
  } finally {
    await redis.quit().catch(() => {});
  }
}

async function dispatchPublishWorkflow(options?: {
  shortId?: string;
  dryRun?: boolean;
  force?: boolean;
}) {
  const owner = process.env.GITHUB_OWNER || "sushant-wayal";
  const repo = process.env.GITHUB_REPO || "auto-youtube-channel";
  const token = process.env.GITHUB_TOKEN;

  if (!token) {
    throw new Error("GITHUB_TOKEN is not configured on the server");
  }

  if (!options?.force && !options?.shortId) {
    const dueCount = await countDueReels();
    if (dueCount === 0) {
      return {
        success: true,
        skipped: true,
        dueCount: 0,
        message: "No Instagram Reels due for publishing.",
      };
    }
  }

  const inputs: Record<string, string> = {
    dry_run: options?.dryRun ? "true" : "false",
  };
  if (options?.shortId) inputs.short_id = options.shortId;

  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/publish-instagram-reels.yml/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        ref: "main",
        inputs,
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`GitHub API dispatch error (${response.status}): ${errorText}`);
  }

  return {
    success: true,
    message: "Instagram Reels publish workflow dispatched on GitHub Actions",
    inputs,
  };
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers.get("authorization");
    const isCron = authHeader === `Bearer ${cronSecret}`;
    const isJarvis = verifyJarvisAuth(req).authorized;
    if (!isCron && !isJarvis) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }
  }

  try {
    return NextResponse.json(await dispatchPublishWorkflow());
  } catch (err: any) {
    console.error("[publish-instagram-cron] GET error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = verifyJarvisAuth(req);
  if (!auth.authorized) {
    return NextResponse.json({ success: false, error: auth.reason }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const result = await dispatchPublishWorkflow({
      shortId: typeof body?.shortId === "string" ? body.shortId : undefined,
      dryRun: Boolean(body?.dryRun),
      force: body?.force ?? Boolean(body?.shortId),
    });
    return NextResponse.json(result);
  } catch (err: any) {
    console.error("[publish-instagram-cron] POST error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "Internal server error" },
      { status: 500 }
    );
  }
}
