import { NextRequest, NextResponse } from "next/server";
import VideoGenerationPipeline from "@/lib/pipeline";
import ScriptGenerationService from "@/lib/pipeline/script-generation";
import type { ShortHookStyle, VideoScript } from "@/lib/pipeline/types";
import type { EvidenceSource } from "@/lib/pipeline/content-formats";
import { normalizeVideoFormat } from "@/lib/pipeline/content-formats";
import { MOCK_SCRIPT } from "@/app/constants";

// Each mode performs exactly ONE Gemini call so each step gets its own full 300s Vercel window.
export const maxDuration = 300;

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const {
            videoIdea,
            sceneRenderMethod,
            seriesContext,
            creatorNotes,
            retentionFeedback,
            format,
            evidenceDossier,
            curiosityAngle,
            suggestedAngles,
            mode,
            draft,
            hookStyles,
        } = body;
        const normalizedFormat = normalizeVideoFormat(typeof format === "string" ? format : undefined);
        const dossier = Array.isArray(evidenceDossier) ? (evidenceDossier as EvidenceSource[]) : undefined;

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
                sceneRenderMethod || "ai",
                { format: normalizedFormat, evidenceDossier: dossier }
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
            format: normalizedFormat,
            evidenceDossier: dossier,
            curiosityAngle: typeof curiosityAngle === "string" ? curiosityAngle : undefined,
            suggestedAngles: Array.isArray(suggestedAngles) ? suggestedAngles.filter((s: unknown): s is string => typeof s === "string") : undefined,
            // Default to a single draft Gemini call to honor Vercel's 300s single-responsibility limit.
            skipCritique: mode !== "full",
        });

        return NextResponse.json({ script });
    } catch (error) {
        console.error("Script generation error:", error);
        const message = error instanceof Error ? error.message : "AI script generation failed";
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
            { status }
        );
    }
}
