import { NextResponse } from "next/server";
import { auth } from "@/auth";

export const dynamic = "force-dynamic";

const LITELLM_PRICING_URL =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

export interface ModelPricingEntry {
    id: string;
    provider: "gemini" | "claude";
    /** USD per 1M uncached input tokens */
    inputPer1M: number;
    /** USD per 1M cached input read tokens */
    cachedInputPer1M: number;
    /** USD per 1M cache write tokens (Claude explicit caching; 0 if N/A) */
    cacheWritePer1M: number;
    /** USD per 1M output / thinking tokens */
    outputPer1M: number;
    source: "live" | "fallback";
}

interface LiteLlmEntry {
    litellm_provider?: string;
    mode?: string;
    input_cost_per_token?: number;
    output_cost_per_token?: number;
    cache_read_input_token_cost?: number;
    cache_creation_input_token_cost?: number;
}

const FALLBACK_PRICING: Record<string, ModelPricingEntry> = {
    "gemini-2.5-flash": {
        id: "gemini-2.5-flash",
        provider: "gemini",
        inputPer1M: 0.3,
        cachedInputPer1M: 0.03,
        cacheWritePer1M: 0,
        outputPer1M: 2.5,
        source: "fallback",
    },
    "gemini-2.5-flash-lite": {
        id: "gemini-2.5-flash-lite",
        provider: "gemini",
        inputPer1M: 0.1,
        cachedInputPer1M: 0.01,
        cacheWritePer1M: 0,
        outputPer1M: 0.4,
        source: "fallback",
    },
    "gemini-3-flash-preview": {
        id: "gemini-3-flash-preview",
        provider: "gemini",
        inputPer1M: 0.5,
        cachedInputPer1M: 0.05,
        cacheWritePer1M: 0,
        outputPer1M: 3.0,
        source: "fallback",
    },
    "claude-sonnet-4-5": {
        id: "claude-sonnet-4-5",
        provider: "claude",
        inputPer1M: 3.0,
        cachedInputPer1M: 0.3,
        cacheWritePer1M: 3.75,
        outputPer1M: 15.0,
        source: "fallback",
    },
    "claude-haiku-4-5": {
        id: "claude-haiku-4-5",
        provider: "claude",
        inputPer1M: 1.0,
        cachedInputPer1M: 0.1,
        cacheWritePer1M: 1.25,
        outputPer1M: 5.0,
        source: "fallback",
    },
    "claude-opus-4-5": {
        id: "claude-opus-4-5",
        provider: "claude",
        inputPer1M: 5.0,
        cachedInputPer1M: 0.5,
        cacheWritePer1M: 6.25,
        outputPer1M: 25.0,
        source: "fallback",
    },
};

function toPer1M(perToken?: number): number | null {
    if (typeof perToken !== "number" || !Number.isFinite(perToken) || perToken < 0) return null;
    return Number((perToken * 1_000_000).toFixed(4));
}

function normalizeModelId(rawKey: string): string {
    return rawKey.replace(/^(gemini|vertex_ai|anthropic|bedrock|us\.anthropic|eu\.anthropic)\//, "").toLowerCase();
}

function isUsefulModel(id: string, provider: "gemini" | "claude"): boolean {
    if (id.includes("tts") || id.includes("image") || id.includes("embedding") || id.includes("audio") || id.includes("live")) {
        return false;
    }
    if (provider === "gemini") {
        return /^gemini-[23]/.test(id) && !id.includes("tuning") && !id.includes("thinking-exp");
    }
    return /^claude-(3-5|3-7|sonnet-4|haiku-4|opus-4)/.test(id);
}

export async function GET() {
    const isAuthEnforced = Boolean(process.env.GOOGLE_CLIENT_ID) && process.env.DISABLE_AUTH !== "true";
    if (isAuthEnforced) {
        const session = await auth();
        if (!session?.user) {
            return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }
    }

    const models: Record<string, ModelPricingEntry> = { ...FALLBACK_PRICING };
    let source: "live" | "fallback" = "fallback";
    let fetchedAt = new Date().toISOString();

    try {
        const res = await fetch(LITELLM_PRICING_URL, {
            cache: "no-store",
            signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const raw = (await res.json()) as Record<string, LiteLlmEntry>;
        const liveEntries: Record<string, ModelPricingEntry> = {};

        for (const [key, entry] of Object.entries(raw)) {
            if (!entry || typeof entry !== "object") continue;
            if (entry.mode && entry.mode !== "chat" && entry.mode !== "completion") continue;

            const id = normalizeModelId(key);
            const provider: "gemini" | "claude" | null =
                id.startsWith("gemini-") ? "gemini" : id.startsWith("claude-") ? "claude" : null;
            if (!provider || !isUsefulModel(id, provider)) continue;

            // Prefer canonical unprefixed or direct gemini/anthropic keys over vertex/bedrock variants.
            const isDirect = !key.includes("/") || key.startsWith("gemini/") || key.startsWith("anthropic/");
            if (!isDirect && liveEntries[id]) continue;

            const inputPer1M = toPer1M(entry.input_cost_per_token);
            const outputPer1M = toPer1M(entry.output_cost_per_token);
            if (inputPer1M === null || outputPer1M === null) continue;

            const cachedRead = toPer1M(entry.cache_read_input_token_cost);
            const cacheWrite = toPer1M(entry.cache_creation_input_token_cost);

            liveEntries[id] = {
                id,
                provider,
                inputPer1M,
                cachedInputPer1M: cachedRead ?? Number((inputPer1M * 0.1).toFixed(4)),
                cacheWritePer1M: cacheWrite ?? (provider === "claude" ? Number((inputPer1M * 1.25).toFixed(4)) : 0),
                outputPer1M,
                source: "live",
            };
        }

        if (Object.keys(liveEntries).length > 0) {
            Object.assign(models, liveEntries);
            source = "live";
        }
    } catch (err: any) {
        console.warn("[llm-pricing] Live pricing fetch failed, using fallback:", err?.message || err);
    }

    const sortedList = Object.values(models).sort((a, b) => {
        if (a.provider !== b.provider) return a.provider === "gemini" ? -1 : 1;
        return a.id.localeCompare(b.id);
    });

    return NextResponse.json(
        {
            ok: true,
            source,
            sourceUrl: LITELLM_PRICING_URL,
            fetchedAt,
            models: sortedList,
        },
        { headers: { "Cache-Control": "no-store" } },
    );
}
