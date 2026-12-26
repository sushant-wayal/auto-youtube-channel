/**
 * Centralized Gemini free-tier model configuration (verified from aistudio.google.com/rate-limit on 2026-12-26).
 * Hard rule: script and HTML tasks NEVER fall back to Flash-Lite.
 */

export interface GeminiModelLimit {
    rpm: number;
    tpm: number;
    rpd: number;
}

export const GEMINI_MODEL_LIMITS: Record<string, GeminiModelLimit> = {
    'gemini-3.8-flash': { rpm: 5, tpm: 250_000, rpd: 20 },
    'gemini-3.6-flash': { rpm: 5, tpm: 250_000, rpd: 20 },
    'gemini-3-flash-preview': { rpm: 5, tpm: 250_000, rpd: 20 },
    'gemini-3.5-flash-lite': { rpm: 15, tpm: 250_000, rpd: 500 },
    'gemini-3.1-flash-lite': { rpm: 15, tpm: 250_000, rpd: 500 },
};

const FLASH_ONLY_SCRIPT_HTML = ['gemini-3.8-flash', 'gemini-3.6-flash'] as const;
const FLASH_STORYBOARD = ['gemini-3.6-flash', 'gemini-3.8-flash'] as const;
const FLASH_LITE_UTILITY = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] as const;

export const TASK_MODEL_LISTS: Record<string, readonly string[]> = {
    // High-craft creative/code tasks — NEVER silently fall back to Flash-Lite
    script_generation: FLASH_ONLY_SCRIPT_HTML,
    script_critique_rewrite: FLASH_ONLY_SCRIPT_HTML,
    scene_html: FLASH_ONLY_SCRIPT_HTML,
    scene_html_fallback: FLASH_ONLY_SCRIPT_HTML,
    scene_html_repair: FLASH_ONLY_SCRIPT_HTML,
    thumbnail_design: FLASH_ONLY_SCRIPT_HTML,
    // Storyboard uses 3.6 Flash first to preserve 3.8 Flash RPD headroom
    video_storyboard: FLASH_STORYBOARD,
    scene_storyboard: FLASH_STORYBOARD,
    // High-volume utility tasks stay on Flash-Lite (500 RPD)
    idea_channel_analysis: FLASH_LITE_UTILITY,
    idea_generation: FLASH_LITE_UTILITY,
    idea_selection: FLASH_LITE_UTILITY,
    series_episodes: FLASH_LITE_UTILITY,
    series_decision: FLASH_LITE_UTILITY,
    comment_reply: FLASH_LITE_UTILITY,
};

export const HIGH_QUALITY_TASKS = new Set<string>([
    'script_generation',
    'script_critique_rewrite',
    'scene_html',
    'scene_html_fallback',
    'scene_html_repair',
    'thumbnail_design',
    'video_storyboard',
    'scene_storyboard',
]);

export const LONGFORM_MAX_38_FLASH_CALLS = 15;

export function getModelsForTask(feature?: string, explicitOverride?: string): string[] {
    const key = (feature || '').trim();
    const list = TASK_MODEL_LISTS[key] ?? FLASH_ONLY_SCRIPT_HTML;
    const result: string[] = [];
    if (explicitOverride && explicitOverride.trim()) {
        const override = explicitOverride.trim();
        // Prevent an accidental Flash-Lite env override from silently degrading script/HTML quality.
        if (HIGH_QUALITY_TASKS.has(key) && /flash-lite/i.test(override)) {
            console.warn(`[LLMConfig] Ignoring Flash-Lite override "${override}" for high-quality task "${key}"`);
        } else {
            result.push(override);
        }
    }
    for (const m of list) {
        if (!result.includes(m)) result.push(m);
    }
    return result;
}

export function getModelDailyLimit(model: string): number {
    return GEMINI_MODEL_LIMITS[model]?.rpd ?? 20;
}

export interface RunQuotaEstimate {
    flash38Calls: number;
    flash36Calls: number;
    flashLiteCalls: number;
    withinBudget: boolean;
    warning?: string;
}

/** Pre-flight estimate for one long-form run (plus its 2 Shorts). */
export function estimateRunQuota(params: {
    longFormScenes: number;
    shortCount?: number;
    plannedRepairs?: number;
    includeThumbnail?: boolean;
    includeCritique?: boolean;
}): RunQuotaEstimate {
    const shortCount = params.shortCount ?? 2;
    const repairs = params.plannedRepairs ?? 2;
    const scriptCalls = 1 + (params.includeCritique === false ? 0 : 1);
    const thumbCalls = params.includeThumbnail === false ? 0 : 1;
    const htmlCalls = params.longFormScenes + shortCount + repairs;
    const flash38Calls = scriptCalls + htmlCalls + thumbCalls;
    // 1 video-wide storyboard call for long-form + 1 for each Short
    const flash36Calls = 1 + shortCount;
    // Idea check/selection + optional series call
    const flashLiteCalls = 3;
    const withinBudget = flash38Calls <= LONGFORM_MAX_38_FLASH_CALLS;
    return {
        flash38Calls,
        flash36Calls,
        flashLiteCalls,
        withinBudget,
        ...(withinBudget
            ? {}
            : { warning: `Estimated ${flash38Calls} gemini-3.8-flash calls exceeds the ${LONGFORM_MAX_38_FLASH_CALLS}-call run cap.` }),
    };
}
