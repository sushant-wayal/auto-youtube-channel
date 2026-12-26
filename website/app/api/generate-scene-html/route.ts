import { NextRequest, NextResponse } from "next/server";
import SceneHtmlGenerationService from "@/lib/scene-html/scene-html-generation";

// Scene ticket waiting is handled by the long-running renderer worker.
// Each Gemini network attempt is still limited by the shared Redis project slot.
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const narration = typeof body.narration === "string" ? body.narration : "";

    if (!narration.trim() && body.allowEmptyNarration !== true) {
      return NextResponse.json({ error: "Narration is required" }, { status: 400 });
    }

    const sceneId = typeof body.sceneId === "string" ? body.sceneId : undefined;
    console.log(`[SceneHTML] Generating scene ${sceneId || "unknown"} through the project rate limiter.`);

    const service = new SceneHtmlGenerationService();
    if (body.mode === "critique-and-fix") {
      const html = typeof body.html === "string" ? body.html : "";
      const contactSheetBase64 = typeof body.contactSheetBase64 === "string" ? body.contactSheetBase64 : "";
      if (!html.trim() || !contactSheetBase64.trim() || contactSheetBase64.length > 6_000_000) {
        return NextResponse.json({ error: "Valid html and contactSheetBase64 (<6MB) are required" }, { status: 400 });
      }
      const fixed = await service.critiqueAndFixHtml({
        html,
        contactSheetBase64,
        runtimeErrors: Array.isArray(body.runtimeErrors)
          ? body.runtimeErrors.filter((e: unknown): e is string => typeof e === "string").slice(0, 10)
          : undefined,
        soundEvents: Array.isArray(body.soundEvents) ? body.soundEvents : undefined,
        narration,
        isShort: body.isShort === true,
        sceneId,
        sceneTitle: typeof body.sceneTitle === "string" ? body.sceneTitle : undefined,
        duration: typeof body.duration === "number" ? body.duration : undefined,
        allowFix: body.allowFix !== false,
      });
      console.log(`[SceneHTML] Scene ${sceneId || "unknown"} visual critique + fix completed.`);
      return NextResponse.json(fixed);
    }

    const generatedScene = await service.generateScene({
      narration,
      isShort: body.isShort === true,
      sceneId,
      sceneTitle: typeof body.sceneTitle === "string" ? body.sceneTitle : undefined,
      duration: typeof body.duration === "number" ? body.duration : undefined,
    });

    console.log(`[SceneHTML] Scene ${sceneId || "unknown"} completed via ${generatedScene.generationMode}.`);
    return NextResponse.json({
      html: generatedScene.html,
      soundEvents: generatedScene.soundEvents,
      storyboard: generatedScene.storyboard,
      generationMode: generatedScene.generationMode,
    });
  } catch (error) {
    console.error("Scene HTML generation error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to generate scene HTML" },
      { status: 500 },
    );
  }
}
