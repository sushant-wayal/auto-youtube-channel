import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { fetchLlmUsageSummary } from "@/lib/ai/llm-usage-tracker";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
    const isAuthEnforced = Boolean(process.env.GOOGLE_CLIENT_ID) && process.env.DISABLE_AUTH !== "true";
    if (isAuthEnforced) {
        const session = await auth();
        if (!session?.user) {
            return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }
    }

    try {
        const rawDays = parseInt(req.nextUrl.searchParams.get("days") || "30", 10);
        const days = Number.isFinite(rawDays) ? Math.min(30, Math.max(1, rawDays)) : 30;
        const summary = await fetchLlmUsageSummary(days);
        return NextResponse.json(summary, { headers: { "Cache-Control": "no-store" } });
    } catch (err: any) {
        console.error("[llm-usage] GET error:", err);
        return NextResponse.json(
            { ok: false, error: err?.message || "Failed to load LLM usage" },
            { status: 500, headers: { "Cache-Control": "no-store" } },
        );
    }
}
