import { NextRequest, NextResponse } from "next/server";
import SceneHtmlGenerationService, { type SceneStoryboard } from "@/lib/scene-html/scene-html-generation";
import { normalizeVideoFormat } from "@/lib/pipeline/content-formats";

// Each mode performs exactly ONE Gemini call so every step gets its own full 300s Vercel budget.
export const maxDuration = 300;

function sanitizeWordTimings(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter(
      (w: unknown): w is { word: string; start: number; end: number } =>
        Boolean(w) &&
        typeof w === "object" &&
        typeof (w as any).word === "string" &&
        (w as any).word.trim().length > 0 &&
        typeof (w as any).start === "number" &&
        typeof (w as any).end === "number" &&
        Number.isFinite((w as any).start) &&
        Number.isFinite((w as any).end) &&
        (w as any).start >= 0 &&
        (w as any).end >= (w as any).start,
    )
    .slice(0, 600)
    .map((w: { word: string; start: number; end: number }) => ({
      word: w.word.trim(),
      start: w.start,
      end: w.end,
    }));
  return cleaned.length > 0 ? cleaned : undefined;
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const narration = typeof body.narration === "string" ? body.narration : "";
    const mode = typeof body.mode === "string" ? body.mode : "full";

    if (!narration.trim() && body.allowEmptyNarration !== true) {
      return NextResponse.json({ error: "Narration is required" }, { status: 400 });
    }

    const sceneId = typeof body.sceneId === "string" ? body.sceneId : undefined;
    const baseInput = {
      narration,
      isShort: body.isShort === true,
      sceneId,
      sceneTitle: typeof body.sceneTitle === "string" ? body.sceneTitle : undefined,
      duration: typeof body.duration === "number" ? body.duration : undefined,
      wordTimings: sanitizeWordTimings(body.wordTimings),
      format: normalizeVideoFormat(typeof body.format === "string" ? body.format : undefined),
      learnedLessons: typeof body.learnedLessons === "string" ? body.learnedLessons.slice(0, 800) : undefined,
    };
    const runtimeErrors = Array.isArray(body.runtimeErrors)
      ? body.runtimeErrors.filter((e: unknown): e is string => typeof e === "string").slice(0, 10)
      : undefined;

    console.log(`[SceneHTML] mode=${mode} scene=${sceneId || "unknown"}`);
    const service = new SceneHtmlGenerationService();

    if (mode === "storyboard") {
      const result = await service.generateStoryboard(baseInput);
      return NextResponse.json(result);
    }

    if (mode === "html") {
      if (!body.storyboard || typeof body.storyboard !== "object") {
        return NextResponse.json({ error: "storyboard object is required for mode=html" }, { status: 400 });
      }
      const generated = await service.generateHtmlFromStoryboard(baseInput, body.storyboard as SceneStoryboard);
      return NextResponse.json({
        html: generated.html,
        soundEvents: generated.soundEvents,
        generationMode: generated.generationMode,
      });
    }

    if (mode === "direct-html") {
      const generated = await service.generateDirectHtmlScene(baseInput);
      return NextResponse.json({
        html: generated.html,
        soundEvents: generated.soundEvents,
        generationMode: generated.generationMode,
      });
    }

    if (mode === "critique") {
      const contactSheetBase64 = typeof body.contactSheetBase64 === "string" ? body.contactSheetBase64 : "";
      if (!contactSheetBase64.trim() || contactSheetBase64.length > 6_000_000) {
        return NextResponse.json({ error: "Valid contactSheetBase64 (<6MB) is required" }, { status: 400 });
      }
      const result = await service.critiqueHtml({ ...baseInput, contactSheetBase64, runtimeErrors });
      return NextResponse.json(result);
    }

    if (mode === "fix") {
      const html = typeof body.html === "string" ? body.html : "";
      const contactSheetBase64 = typeof body.contactSheetBase64 === "string" ? body.contactSheetBase64 : "";
      const critique = typeof body.critique === "string" ? body.critique : "";
      if (!html.trim() || !contactSheetBase64.trim() || contactSheetBase64.length > 6_000_000 || !critique.trim()) {
        return NextResponse.json({ error: "Valid html, critique, and contactSheetBase64 (<6MB) are required" }, { status: 400 });
      }
      const result = await service.fixHtmlFromCritique({
        ...baseInput,
        html,
        contactSheetBase64,
        critique,
        runtimeErrors,
        soundEvents: Array.isArray(body.soundEvents) ? body.soundEvents : undefined,
      });
      return NextResponse.json(result);
    }

    if (mode === "critique-and-fix") {
      // Legacy single-endpoint caller: run only critique (1 Gemini call) to stay strictly inside Vercel's 300s limit.
      const contactSheetBase64 = typeof body.contactSheetBase64 === "string" ? body.contactSheetBase64 : "";
      const html = typeof body.html === "string" ? body.html : "";
      if (!html.trim() || !contactSheetBase64.trim() || contactSheetBase64.length > 6_000_000) {
        return NextResponse.json({ error: "Valid html and contactSheetBase64 (<6MB) are required" }, { status: 400 });
      }
      const { critique, needsFix } = await service.critiqueHtml({ ...baseInput, contactSheetBase64, runtimeErrors });
      return NextResponse.json({ html, critique, fixed: false, needsFix });
    }

    // Legacy "full" caller (e.g. reruns pinned to an older workflow SHA): run 1 direct-html Gemini call
    // instead of clubbing storyboard + html inside a single 300s Vercel request.
    const generatedScene = await service.generateDirectHtmlScene(baseInput);
    return NextResponse.json({
      html: generatedScene.html,
      soundEvents: generatedScene.soundEvents,
      generationMode: generatedScene.generationMode,
    });
  } catch (error) {
    console.error("Scene HTML generation error:", error);
    const message = error instanceof Error ? error.message : "Failed to generate scene HTML";
    const lower = message.toLowerCase();
    const isDailyQuota =
      lower.includes("daily_quota_exhausted") ||
      ((/\b429\b|resource_exhausted/.test(lower)) && /perday|generaterequestsperday|requests per day/.test(lower));
    const status = isDailyQuota || /\b429\b|quota|rate limit/.test(lower)
      ? 429
      : /\b(502|503|504)\b|unavailable|high demand|deadline|abort|timed out|timeout|overloaded/.test(lower)
        ? 503
        : 500;
    return NextResponse.json(
      { error: message, ...(isDailyQuota ? { code: "DAILY_QUOTA_EXHAUSTED" } : {}) },
      { status },
    );
  }
}
