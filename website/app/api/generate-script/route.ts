import { NextRequest, NextResponse } from "next/server";
import VideoGenerationPipeline from "@/lib/pipeline";
import ScriptGenerationService from "@/lib/pipeline/script-generation";
import type { ShortHookStyle, VideoScript } from "@/lib/pipeline/types";
import { MOCK_SCRIPT } from "@/app/constants";

// Each mode performs exactly ONE Gemini call so each step gets its own full 300s Vercel window.
export const maxDuration = 300;

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { videoIdea, sceneRenderMethod, seriesContext, creatorNotes, retentionFeedback, mode, draft, hookStyles } = body;

        if (!videoIdea || typeof videoIdea !== "string") {
            return NextResponse.json(
                { error: "Video idea is required" },
                { status: 400 }
            );
        }

        if (
            sceneRenderMethod !== undefined &&
            sceneRenderMethod !== "code" &&
            sceneRenderMethod !== "ai"
        ) {
            return NextResponse.json(
                { error: "sceneRenderMethod must be either 'code' or 'ai'" },
                { status: 400 }
            );
        }

        if (mode === "critique") {
            if (!draft || typeof draft !== "object") {
                return NextResponse.json({ error: "draft script is required for mode=critique" }, { status: 400 });
            }
            const service = new ScriptGenerationService();
            const styles = Array.isArray(hookStyles) ? (hookStyles as ShortHookStyle[]) : [];
            const rewritten = await service.critiqueAndRewriteScript(
                draft as VideoScript,
                videoIdea,
                styles,
                sceneRenderMethod || "ai"
            );
            return NextResponse.json({ script: rewritten });
        }

        console.log(
            "📝 Script generation requested for:",
            videoIdea,
            `(render method: ${sceneRenderMethod || "environment fallback"}, mode: ${mode || "draft"})`
        );

        const useMock = process.env.USE_MOCK_SCRIPT === "true";
        if (useMock) {
            console.log("🎭 Using MOCK script (Gemini API bypassed)");
            await new Promise(resolve => setTimeout(resolve, 1000));
            return NextResponse.json({ script: MOCK_SCRIPT });
        }

        console.log("🤖 Using Gemini AI for script draft generation");
        const pipeline = new VideoGenerationPipeline();
        const script = await pipeline.generateScriptOnly(videoIdea, sceneRenderMethod, seriesContext, {
            creatorNotes: typeof creatorNotes === "string" ? creatorNotes : undefined,
            retentionFeedback: typeof retentionFeedback === "string" ? retentionFeedback : undefined,
            // Default to a single draft Gemini call to honor Vercel's 300s single-responsibility limit.
            skipCritique: mode !== "full",
        });

        return NextResponse.json({ script });
    } catch (error) {
        console.error("Script generation error:", error);
        return NextResponse.json(
            { error: "AI script generation failed" },
            { status: 500 }
        );
    }
}
