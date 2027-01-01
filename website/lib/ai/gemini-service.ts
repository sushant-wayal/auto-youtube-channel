import { createHash } from "crypto";
import GeminiClient from "./gemini-client";
import {
    filterHealthyModels,
    markModelCooldown,
    markModelExhausted,
    waitForGeminiProjectSlot,
} from "./gemini-rate-limiter";
import { recordLlmUsage } from "./llm-usage-tracker";
import type { GoogleGenAI, GenerateContentResponse, Chat } from "@google/genai";
import { GoogleGenAI as GoogleGenAIClient } from "@google/genai";

export interface GeminiConfig {
    model?: string;
    /** Logical caller label for token usage tracking (e.g. "script_generation"). */
    feature?: string;
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    topK?: number;
    /** Maximum network attempts for this generation (defaults to 5). */
    maxAttempts?: number;
    /** Per-request HTTP timeout in milliseconds. */
    timeoutMs?: number;
    /** Absolute deadline for a multi-call operation, used to bound queue and retry waits. */
    deadlineAt?: number;
    /** Restrict fallback strictly to these models instead of appending DEFAULT_CANDIDATE_MODELS. */
    allowedModels?: string[];
    /** Optional inline image attachment for multimodal calls (e.g. visual critique PNG). */
    image?: { mimeType: string; data: string };
}

export interface GeminiServiceOptions {
    apiKey?: string;
    projectId?: string;
    /** Route retries through the Redis-gated retry loop in this service. */
    manageRetriesExternally?: boolean;
}

const DEFAULT_CANDIDATE_MODELS = [
    process.env.GEMINI_MODEL,
    "gemini-3.8-flash",
    "gemini-3-flash-preview",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
]
    .map((model) => model?.trim())
    .filter((model): model is string => Boolean(model));

class GeminiService {
    private genAI: GoogleGenAI;
    private rateLimitProjectId: string;
    private quotaBucketId: string;

    constructor(options: GeminiServiceOptions = {}) {
        let resolvedApiKey = options.apiKey || "";
        if (!resolvedApiKey) {
            try {
                resolvedApiKey = GeminiClient.getInstance().getApiKey();
            } catch {
                resolvedApiKey = "";
            }
        }
        if (options.apiKey || options.manageRetriesExternally) {
            const apiKey = resolvedApiKey || GeminiClient.getInstance().getApiKey();
            this.genAI = new GoogleGenAIClient({
                apiKey,
                apiVersion: "v1alpha",
                ...(options.manageRetriesExternally ? { maxRetries: 0 } : {}),
            });
        } else {
            this.genAI = GeminiClient.getInstance().getGenAI();
        }

        const hasBothSceneProjectIds = Boolean(
            process.env.GEMINI_DIRECTION_PROJECT_ID && process.env.GEMINI_HTML_PROJECT_ID,
        );
        const defaultProjectId = hasBothSceneProjectIds
            ? process.env.GEMINI_HTML_PROJECT_ID
            : process.env.GEMINI_PROJECT_ID;

        this.rateLimitProjectId = options.projectId || defaultProjectId || "shared-default";
        // Fingerprint the active API key so rotating to a fresh project immediately gets a clean Redis quota bucket.
        const keyFingerprint = resolvedApiKey
            ? createHash("sha256").update(resolvedApiKey).digest("hex").slice(0, 12)
            : "default";
        this.quotaBucketId = `${this.rateLimitProjectId}:${keyFingerprint}`;
    }

    /**
     * Generate text content from a prompt
     * Includes multi-model fallback and exponential backoff for transient 503 / 429 / 5xx / overload errors
     */
    async generateText(
        prompt: string,
        config?: GeminiConfig
    ): Promise<string> {
        const maxAttempts = Math.max(1, Math.min(5, Math.floor(config?.maxAttempts ?? 5)));
        const BASE_DELAY_MS = 1_500;
        const MAX_DELAY_MS = 20_000;

        const baseCandidates = Array.from(new Set(
            (config?.allowedModels?.length
                ? config.allowedModels
                : [config?.model, ...DEFAULT_CANDIDATE_MODELS]
            )
                .map((model) => model?.trim())
                .filter((model): model is string => Boolean(model)),
        ));

        if (baseCandidates.length === 0) baseCandidates.push("gemini-3.8-flash");

        const health = await filterHealthyModels(this.quotaBucketId, baseCandidates);
        if (health.allExhausted) {
            throw new Error(
                `DAILY_QUOTA_EXHAUSTED: All configured Gemini models (${baseCandidates.join(", ")}) hit their daily quota for project ${this.rateLimitProjectId}`
            );
        }
        const candidateModels = health.healthy;
        const triedModels = new Set<string>();

        let attempt = 0;
        let modelIndex = 0;

        while (attempt < maxAttempts) {
            attempt++;
            const modelName = candidateModels[modelIndex % candidateModels.length];
            triedModels.add(modelName);

            // Gate every actual attempt, including retries and model fallbacks.
            // A scene deadline prevents a queued retry from outliving the renderer request.
            const remainingBeforeSlot = config?.deadlineAt === undefined
                ? Number.POSITIVE_INFINITY
                : config.deadlineAt - Date.now();
            if (remainingBeforeSlot < 15_000) {
                throw new Error("Gemini scene-generation deadline reached before the next model attempt");
            }
            const maxSlotWaitMs = Number.isFinite(remainingBeforeSlot)
                ? remainingBeforeSlot - 15_000
                : undefined;
            await waitForGeminiProjectSlot(this.rateLimitProjectId, maxSlotWaitMs);

            const remainingAfterSlot = config?.deadlineAt === undefined
                ? Number.POSITIVE_INFINITY
                : config.deadlineAt - Date.now();
            if (remainingAfterSlot < 15_000) {
                throw new Error("Gemini scene-generation deadline reached while waiting for the project request slot");
            }
            try {
                console.log(
                    `🧠 Gemini text generation [${modelName}] (attempt ${attempt}/${maxAttempts})`
                );

                const contents = config?.image
                    ? [{ text: prompt }, { inlineData: config.image }]
                    : prompt;

                const effectiveTimeoutMs = config?.timeoutMs
                    ? Math.max(
                        15_000,
                        Math.min(
                            config.timeoutMs,
                            Number.isFinite(remainingAfterSlot) ? remainingAfterSlot - 10_000 : config.timeoutMs,
                        ),
                    )
                    : undefined;
                const controller = effectiveTimeoutMs ? new AbortController() : undefined;
                const timer = controller && effectiveTimeoutMs
                    ? setTimeout(() => controller.abort(new Error(`Gemini attempt timed out after ${effectiveTimeoutMs}ms`)), effectiveTimeoutMs)
                    : undefined;

                let result: GenerateContentResponse;
                try {
                    result = await this.genAI.models.generateContent({
                        model: modelName,
                        contents,
                        config: {
                            temperature: config?.temperature,
                            maxOutputTokens: config?.maxOutputTokens,
                            topP: config?.topP,
                            topK: config?.topK,
                            ...(controller ? { abortSignal: controller.signal } : {}),
                            httpOptions: effectiveTimeoutMs ? { timeout: effectiveTimeoutMs } : undefined,
                        },
                    });
                } finally {
                    if (timer) clearTimeout(timer);
                }

                await recordLlmUsage({
                    feature: config?.feature || "unspecified",
                    model: modelName,
                    usageMetadata: result.usageMetadata,
                });

                return result.text || "";

            } catch (error: any) {
                // Robust error inspection (Gemini loves nesting errors)
                const apiError =
                    error?.error ||
                    error?.response?.error ||
                    error?.cause?.error;

                const statusCode =
                    apiError?.code ||
                    apiError?.status ||
                    error?.status ||
                    error?.code;

                if (!statusCode) console.error(`Failed to get status code from error:`, error);

                const message = (error?.message || "").toLowerCase();
                let errStr = String(error).toLowerCase();
                try {
                    errStr += ` ${JSON.stringify(error).toLowerCase()}`;
                } catch {
                    // Use the readable error text when SDK error objects contain cycles.
                }

                if (!message) console.error(`Failed to get message from error:`, error);

                const normalizedStatus = Number(statusCode);
                const statusText = String(statusCode || "").toLowerCase();
                const isRetryable =
                    [404, 408, 429, 500, 502, 503, 504].includes(normalizedStatus) ||
                    statusText.includes("deadline_exceeded") ||
                    message.includes("internal") ||
                    message.includes("overloaded") ||
                    message.includes("unavailable") ||
                    message.includes("high demand") ||
                    message.includes("deadline exceeded") ||
                    message.includes("timed out") ||
                    message.includes("timeout") ||
                    message.includes("abort") ||
                    message.includes("etimedout") ||
                    message.includes("econnreset") ||
                    message.includes("quota") ||
                    message.includes("rate limit") ||
                    message.includes("not found") ||
                    /\b(404|408|429|500|502|503|504)\b/.test(errStr) ||
                    errStr.includes("internal") ||
                    errStr.includes("overloaded") ||
                    errStr.includes("unavailable") ||
                    errStr.includes("high demand") ||
                    errStr.includes("deadline_exceeded") ||
                    errStr.includes("timed out") ||
                    errStr.includes("timeout") ||
                    errStr.includes("etimedout") ||
                    errStr.includes("econnreset");

                const isDailyQuota =
                    (normalizedStatus === 429 || errStr.includes("resource_exhausted")) &&
                    (errStr.includes("perday") || errStr.includes("generaterequestsperday") || errStr.includes("requests per day"));
                const retryDelayMatch = errStr.match(/"retrydelay"\s*:\s*"(\d+)s"/i);
                const retryDelaySec = retryDelayMatch ? Number(retryDelayMatch[1]) : undefined;
                if (isDailyQuota) {
                    await markModelExhausted(this.quotaBucketId, modelName, retryDelaySec);
                } else if (
                    normalizedStatus === 503 ||
                    normalizedStatus === 504 ||
                    statusText.includes("deadline_exceeded") ||
                    message.includes("high demand") ||
                    message.includes("unavailable") ||
                    message.includes("overloaded")
                ) {
                    await markModelCooldown(modelName, 90);
                }

                // Never re-hit a model we already tried in this call if no untried healthy model remains.
                const hasUntriedModel = candidateModels.some((m) => !triedModels.has(m));
                if (!isRetryable || attempt >= maxAttempts || (!hasUntriedModel && (isDailyQuota || candidateModels.length > 1))) {
                    const prefix = isDailyQuota && !hasUntriedModel ? "DAILY_QUOTA_EXHAUSTED: " : "";
                    console.error(`❌ Gemini text generation failed permanently on model ${modelName}:`, error);
                    throw new Error(
                        `${prefix}Failed to generate text with Gemini: ${error.message || error}`
                    );
                }

                // Rotate to next untried candidate model if available
                if (hasUntriedModel) {
                    const nextIdx = candidateModels.findIndex((m) => !triedModels.has(m));
                    modelIndex = nextIdx >= 0 ? nextIdx : modelIndex + 1;
                } else {
                    modelIndex++;
                }
                const nextModel = candidateModels[modelIndex % candidateModels.length];

                const delay =
                    Math.min(
                        BASE_DELAY_MS * 2 ** (attempt - 1),
                        MAX_DELAY_MS
                    ) + Math.floor(Math.random() * 1_000); // jitter

                const remainingBeforeDelay = config?.deadlineAt === undefined
                    ? Number.POSITIVE_INFINITY
                    : config.deadlineAt - Date.now();
                if (remainingBeforeDelay < 15_000) {
                    throw new Error(`Gemini retry budget exhausted after failure on ${modelName}: ${error.message || error}`);
                }
                const boundedDelay = Math.min(delay, Math.max(0, remainingBeforeDelay - 15_000));

                console.warn(
                    `⚠️ Gemini text error on model '${modelName}' (${statusCode || "retryable"}: ${error.message || "high demand / unavailable"}). Retrying with fallback model '${nextModel}' in ${boundedDelay}ms...`
                );

                if (boundedDelay > 0) await new Promise(res => setTimeout(res, boundedDelay));
            }
        }

        throw new Error("Gemini text generation failed after maximum retries");
    }

    /**
     * Generate content with streaming response
     * @param prompt - The input prompt
     * @param config - Optional configuration
     */
    async *generateTextStream(
        prompt: string,
        config?: GeminiConfig
    ): AsyncGenerator<string, void, unknown> {
        try {
            const modelName = config?.model || DEFAULT_CANDIDATE_MODELS[0] || "gemini-3.8-flash";
            const response = await this.genAI.models.generateContentStream({
                model: modelName,
                contents: prompt,
                config: {
                    temperature: config?.temperature,
                    maxOutputTokens: config?.maxOutputTokens,
                    topP: config?.topP,
                    topK: config?.topK,
                },
            });

            for await (const chunk of response) {
                const chunkText = chunk.text || "";
                if (chunkText) {
                    yield chunkText;
                }
            }
        } catch (error) {
            console.error("Error generating text stream:", error);
            throw new Error(`Failed to generate text stream: ${error}`);
        }
    }

    /**
     * Start a chat session
     * @param config - Optional configuration
     * @param history - Optional chat history
     */
    startChat(
        config?: GeminiConfig,
        history?: Array<{ role: string; parts: string }>
    ): Chat {
        const modelName = config?.model || DEFAULT_CANDIDATE_MODELS[0] || "gemini-3.8-flash";
        return this.genAI.chats.create({
            model: modelName,
            history: history?.map((msg) => ({
                role: msg.role as "user" | "model",
                parts: [{ text: msg.parts }],
            })),
            config: {
                temperature: config?.temperature,
                maxOutputTokens: config?.maxOutputTokens,
                topP: config?.topP,
                topK: config?.topK,
            },
        });
    }

    /**
     * Generate content from text and images
     * @param prompt - The text prompt
     * @param images - Array of image data (base64 or buffer)
     * @param config - Optional configuration
     */
    async generateFromMultimodal(
        prompt: string,
        images: Array<{ mimeType: string; data: string }>,
        config?: GeminiConfig
    ): Promise<string> {
        const candidateModels = Array.from(
            new Set(
                [config?.model, ...DEFAULT_CANDIDATE_MODELS].filter((m): m is string => Boolean(m))
            )
        );

        let lastError: any = null;
        for (const modelName of candidateModels) {
            try {
                const imageParts = images.map((img) => ({
                    inlineData: {
                        mimeType: img.mimeType,
                        data: img.data,
                    },
                }));

                const result = await this.genAI.models.generateContent({
                    model: modelName,
                    contents: [
                        {
                            role: "user",
                            parts: [{ text: prompt }, ...imageParts],
                        },
                    ],
                    config: {
                        temperature: config?.temperature,
                        maxOutputTokens: config?.maxOutputTokens,
                        topP: config?.topP,
                        topK: config?.topK,
                    },
                });
                await recordLlmUsage({
                    feature: config?.feature || "multimodal",
                    model: modelName,
                    usageMetadata: result.usageMetadata,
                });
                return result.text || "";
            } catch (error: any) {
                lastError = error;
                console.warn(`⚠️ Multimodal generation on ${modelName} failed, trying next model:`, error?.message || error);
            }
        }

        console.error("Error generating multimodal content across all candidates:", lastError);
        throw new Error(`Failed to generate multimodal content: ${lastError}`);
    }

    /**
     * Count tokens in a prompt
     * @param prompt - The input prompt
     * @param config - Optional configuration
     */
    async countTokens(
        prompt: string,
        config?: GeminiConfig
    ): Promise<number> {
        try {
            const modelName = config?.model || DEFAULT_CANDIDATE_MODELS[0] || "gemini-3.8-flash";
            const result = await this.genAI.models.countTokens({
                model: modelName,
                contents: prompt,
            });
            return result.totalTokens || 0;
        } catch (error) {
            console.error("Error counting tokens:", error);
            throw new Error(`Failed to count tokens: ${error}`);
        }
    }
}

/**
 * Sanitize and clean generated script text
 * Removes unwanted formatting, special characters, and ensures proper structure
 */
export function sanitizeScript(script: string): string {
    let sanitized = script;

    // Remove markdown code blocks
    sanitized = sanitized.replace(/```[\w]*\n?/g, '');

    // Remove common AI response prefixes
    sanitized = sanitized.replace(/^(Here's|Here is|Script:|Narration:|Output:)\s*/gim, '');

    // Remove asterisks used for emphasis
    sanitized = sanitized.replace(/\*\*/g, '');
    sanitized = sanitized.replace(/\*/g, '');

    // Remove markdown underscores used for emphasis without breaking snake_case/UPPER_SNAKE identifiers.
    sanitized = sanitized.replace(/(?<![A-Za-z0-9])__([^_\n]+)__(?![A-Za-z0-9])/g, '$1');
    sanitized = sanitized.replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, '$1');

    // Remove square brackets with content (except [PAUSE])
    sanitized = sanitized.replace(/\[(?!PAUSE\])[^\]]*\]/g, '');

    // Remove parenthetical stage directions
    sanitized = sanitized.replace(/\([^)]*\)/g, '');

    // Remove HTML tags
    sanitized = sanitized.replace(/<[^>]*>/g, '');

    // Remove quotes at the start and end of the entire text
    sanitized = sanitized.replace(/^["']+|["']+$/g, '');

    // Remove multiple consecutive spaces
    sanitized = sanitized.replace(/ +/g, ' ');

    // Remove multiple consecutive newlines (keep max 2)
    sanitized = sanitized.replace(/\n{3,}/g, '\n\n');

    // Trim whitespace from each line
    sanitized = sanitized.split('\n')
        .map(line => line.trim())
        .join('\n');

    // Remove leading/trailing whitespace
    sanitized = sanitized.trim();

    // Ensure proper sentence spacing
    sanitized = sanitized.replace(/([.!?])\s*([A-Z])/g, '$1 $2');

    // Fix common punctuation issues
    sanitized = sanitized.replace(/\s+([.,!?;:])/g, '$1');
    sanitized = sanitized.replace(/([.,!?;:])\s*$/gm, '$1');

    return sanitized;
}

export default GeminiService;
