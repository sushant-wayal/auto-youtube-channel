import { GeminiService } from "@/lib/ai";
import { ScriptCritiqueSummary, ShortHookStyle, VideoScript } from "./types";
import { SeriesContext, buildSeriesContextPrompt } from "./series-context";
import {
  EvidenceSource,
  VideoFormat,
  formatEvidenceDossierForPrompt,
  getFormatDefinition,
  isSpecialFormat,
  normalizeVideoFormat,
} from "./content-formats";
import { formatYouTubeTitle } from "@/lib/title-formatter";
import Redis from "ioredis";

export const SHORT_HOOK_STYLES: readonly ShortHookStyle[] = [
  "surprising_result",
  "mistake",
  "this_vs_that",
  "code_bug",
  "question",
] as const;

const HOOK_STYLE_DESCRIPTIONS: Record<ShortHookStyle, string> = {
  surprising_result: "Open with a concrete counter-intuitive number or result immediately.",
  mistake: "Open with the exact mistake engineers make and what breaks.",
  this_vs_that: "Open with a sharp side-by-side contrast (X vs Y) where one wins decisively.",
  code_bug: "Open directly on a tiny bug in real code that causes an outage or surprise.",
  question: "Open with a specific, high-stakes technical question the viewer wants answered right now.",
};

/** Rotate cleanly through the 5 Shorts hook styles with no duplicates within a single video. */
export function pickShortHookStyles(startCursor: number, count: number = 2): ShortHookStyle[] {
  const n = SHORT_HOOK_STYLES.length;
  const start = ((Math.floor(startCursor) % n) + n) % n;
  return Array.from({ length: Math.min(count, n) }, (_, i) => SHORT_HOOK_STYLES[(start + i) % n]);
}

/**
 * Explore-exploit Shorts hook style picker backed by real YouTube retention stats.
 * Falls back to round-robin until >= 2 styles have >= 2 sufficiently viewed videos.
 */
export function pickLearnedHookStyles(
  startCursor: number,
  count: number = 2,
  hookStyleStats?: Record<string, { avgRetention: number; count: number }>,
  rng: () => number = Math.random,
): ShortHookStyle[] {
  const fallback = pickShortHookStyles(startCursor, count);
  if (!hookStyleStats || count <= 0) return fallback;

  const qualified = SHORT_HOOK_STYLES
    .map(style => ({ style, stat: hookStyleStats[style] }))
    .filter((item): item is { style: ShortHookStyle; stat: { avgRetention: number; count: number } } =>
      Boolean(item.stat && Number.isFinite(item.stat.avgRetention) && item.stat.count >= 2)
    )
    .sort((a, b) => b.stat.avgRetention - a.stat.avgRetention);

  if (qualified.length < 2) return fallback;

  const exploit = rng() < 0.75;
  const first: ShortHookStyle = exploit ? qualified[0].style : fallback[0];
  const picked: ShortHookStyle[] = [first];

  // Fill remaining slots prioritizing under-sampled styles (count < 2) for continuous exploration,
  // then highest-performing remaining styles, never duplicating within one video.
  const underSampled = SHORT_HOOK_STYLES
    .filter(s => !picked.includes(s) && ((hookStyleStats[s]?.count || 0) < 2));
  const rotationStart = Math.abs(Math.floor(startCursor));
  if (underSampled.length > 0 && picked.length < count) {
    for (let i = 0; i < underSampled.length && picked.length < count; i++) {
      picked.push(underSampled[(rotationStart + i) % underSampled.length]);
    }
  }
  for (const item of qualified) {
    if (picked.length >= count) break;
    if (!picked.includes(item.style)) picked.push(item.style);
  }
  for (const s of fallback) {
    if (picked.length >= count) break;
    if (!picked.includes(s)) picked.push(s);
  }
  return picked.slice(0, count);
}

function getStorytellerPersona(genre?: string, customPrompt?: string): string {
  if (customPrompt && customPrompt.trim()) {
    return customPrompt.trim();
  }
  const normalized = (genre || "tech").toLowerCase();
  switch (normalized) {
    case "space":
    case "astronomy":
    case "physics":
      return "You are a cinematic space & astrophysics documentary storyteller AI creating awe-inspiring, curiosity-driven, scientifically accurate video content about the universe.";
    case "history":
    case "ancient":
      return "You are an investigative historical documentary storyteller AI creating tension-led, deeply researched, captivating video content about ancient mysteries and historical turning points.";
    case "finance":
    case "business":
    case "economics":
      return "You are a forensic financial and economic investigative storyteller AI creating analytical, high-stakes, insight-driven video content exploring market mechanics, fortunes, and economic events.";
    case "crime":
    case "mystery":
    case "psychology":
      return "You are a suspenseful investigative storyteller AI creating gripping, forensic, psychologically grounded video content exploring unexplained mysteries and psychological phenomena.";
    case "science":
    case "biology":
      return "You are a fascinating science documentary storyteller AI creating wonder-filled, deeply engaging, scientifically accurate video content about biology, neuroscience, and natural phenomena.";
    case "tech":
    case "software":
    default:
      return "You are a technical storyteller AI creating curiosity-driven, tension-led, technically accurate video content for developers and engineers.";
  }
}

class ScriptGenerationService {
  private gemini: GeminiService;

  constructor() {
    this.gemini = new GeminiService();
  }

  /**
   * Generate a complete YouTube video script from a video idea
   * @param videoIdea - The main concept/title for the video
   * @param duration - Target duration in minutes (5-10)
   */
  async generateScript(
    videoIdea: string,
    duration: number = 7,
    sceneRenderMethod?: "code" | "ai",
    seriesContext?: SeriesContext,
    extra?: {
      creatorNotes?: string;
      retentionFeedback?: string;
      format?: VideoFormat;
      evidenceDossier?: EvidenceSource[];
      curiosityAngle?: string;
      suggestedAngles?: string[];
      skipCritique?: boolean;
    }
  ): Promise<VideoScript> {
    const renderMethod = sceneRenderMethod ?? this.getSceneRenderMethod();

    let channelGenre = process.env.CHANNEL_GENRE || "tech";
    let channelGenrePrompt = process.env.CHANNEL_GENRE_PROMPT || "";
    let hookCursor = Math.floor(Date.now() / 60_000);
    let hookStyleStats: Record<string, { avgRetention: number; count: number }> | undefined;

    if (process.env.REDIS_URL) {
      try {
        const redis = new Redis(process.env.REDIS_URL);
        const [storedGenre, storedPrompt, nextCursor, playbookRaw] = await Promise.all([
          redis.get("settings:channel_genre"),
          redis.get("settings:channel_genre_prompt"),
          redis.incrby("pipeline:shorts:hook_style_cursor", 2),
          redis.get("feedback:playbook"),
        ]);
        await redis.quit();
        if (storedGenre) channelGenre = storedGenre;
        if (storedPrompt) channelGenrePrompt = storedPrompt;
        if (typeof nextCursor === "number" && Number.isFinite(nextCursor)) {
          hookCursor = nextCursor - 2;
        }
        if (playbookRaw) {
          const parsed = JSON.parse(playbookRaw) as { hookStyleStats?: Record<string, { avgRetention: number; count: number }> };
          if (parsed?.hookStyleStats) hookStyleStats = parsed.hookStyleStats;
        }
      } catch (e) {
        // Fallback to defaults
      }
    }

    const hookStyles = pickLearnedHookStyles(hookCursor, 2, hookStyleStats);
    const prompt = this.buildScriptPrompt(
      videoIdea,
      duration,
      renderMethod,
      seriesContext,
      channelGenre,
      channelGenrePrompt,
      hookStyles,
      extra
    );

    try {
      const response = await this.gemini.generateText(prompt, {
        model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
        allowedModels: [process.env.GEMINI_MODEL || "gemini-3.8-flash", "gemini-3.6-flash", "gemini-helium"],
        feature: "script_generation",
        temperature: 0.8,
        topP: 0.95,
        maxAttempts: 2,
        timeoutMs: 100_000,
        deadlineAt: Date.now() + 240_000,
      });

      const draft = this.parseScriptResponse(response, videoIdea, renderMethod, hookStyles);
      const format = normalizeVideoFormat(extra?.format);
      const draftWithFormat: VideoScript = { ...draft, format };
      if (renderMethod === "ai" && !extra?.skipCritique && process.env.DISABLE_SCRIPT_CRITIQUE !== "1") {
        return await this.critiqueAndRewriteScript(draftWithFormat, videoIdea, hookStyles, renderMethod, {
          format,
          evidenceDossier: extra?.evidenceDossier,
        });
      }
      return draftWithFormat;
    } catch (error) {
      console.error("Error generating script:", error);
      throw new Error(`Failed to generate script: ${error}`);
    }
  }

  private getSceneRenderMethod(): "code" | "ai" {
    return process.env.SCENE_RENDER_METHOD?.toLowerCase() === "code" ? "code" : "ai";
  }

  /** One critique-and-rewrite call: score 5 dimensions, then rewrite to fix the weakest. */
  async critiqueAndRewriteScript(
    draft: VideoScript,
    videoIdea: string,
    hookStyles: ShortHookStyle[],
    renderMethod: "code" | "ai" = "ai",
    extra?: { format?: VideoFormat; evidenceDossier?: EvidenceSource[] }
  ): Promise<VideoScript> {
    const format = normalizeVideoFormat(extra?.format ?? draft.format);
    const fmtDef = getFormatDefinition(format);
    const dossierText = formatEvidenceDossierForPrompt(extra?.evidenceDossier, 4500);
    const groundingRule = dossierText
      ? `\nSOURCE VERIFICATION (CRITICAL): Cross-check EVERY date, quote, system name, commenter handle, and metric against the EVIDENCE DOSSIER below. Remove or qualify ANY number, outage detail, or claim not supported by the dossier.\nEVIDENCE DOSSIER:\n${dossierText}\n`
      : "";
    const pacingLine = isSpecialFormat(format)
      ? `- pacing (${fmtDef.sceneCountMin}-${fmtDef.sceneCountMax} scenes, ${fmtDef.targetMinutes} total / MINIMUM ${fmtDef.minWords} spoken words at ~150 WPM, staying strictly true to the ${fmtDef.label} arc with no padding and no goodbye speech)`
      : `- pacing (3-4 ~90s levels split into 6-9 scenes of ~55-85s each with payoff -> next question, no padding, no goodbye speech, 7-10 min total / MINIMUM 1,100 spoken words at ~150 WPM — NEVER collapse the video into 4 giant scenes)`;

    const prompt = `You are a ruthless YouTube retention editor reviewing a script draft about: "${videoIdea}".${isSpecialFormat(format) ? `\nFormat: ${fmtDef.label}.` : ""}
${groundingRule}
Score each dimension 1-10:
- hook (concrete 0-5s cold open, 5-15s clear viewer promise, first payoff by 45s)
- clarity (jargon grounded, cause-and-effect unmistakable)
${pacingLine}
- originality (specific mechanisms, real trade-offs, competing perspectives, zero generic fluff, ZERO fabricated first-person war stories or "when I debugged this in production" anecdotes)
- technicalAccuracy (verify exact syscall/flag/API names — e.g. eBPF vs classic BPF variants — no invented benchmarks or fake metrics, NO hardcoded runtime promises like "over the next 7 minutes" in narration)

Identify the SINGLE weakest dimension and rewrite the script to fix it — especially tightening any slow opening, vague claim, unsupported number, fake first-person story, missing payoff, or clunky Short loop. Preserve exact JSON shape for scenes (actions: []) and EXACTLY 2 Shorts (20-28s, ~65-80 words, single narrated "content" scene starting at 0.0s, last line loops into first line, keep each short's "hook" title and "hookStyle").

Return ONLY valid JSON:
{
  "critiqueSummary": {
    "scores": { "hook": 7, "clarity": 8, "pacing": 6, "originality": 7, "technicalAccuracy": 9 },
    "weakest": "pacing",
    "note": "one sentence describing the fix applied"
  },
  "script": { ...full rewritten script object with title, description, tags, scenes, shorts... }
}

DRAFT SCRIPT:
${JSON.stringify({ title: draft.title, description: draft.description, tags: draft.tags, scenes: draft.scenes, shorts: draft.shorts })}`;

    try {
      const raw = await this.gemini.generateText(prompt, {
        model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
        allowedModels: [process.env.GEMINI_MODEL || "gemini-3.8-flash", "gemini-3.6-flash", "gemini-helium"],
        feature: "script_critique_rewrite",
        temperature: 0.45,
        topP: 0.9,
        maxAttempts: 2,
        timeoutMs: 100_000,
        deadlineAt: Date.now() + 240_000,
      });
      const cleaned = this.fixCommonJsonIssues(
        raw.trim().replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/\s*```$/, "").trim()
      );
      const parsed = JSON.parse(cleaned) as { critiqueSummary?: ScriptCritiqueSummary; script?: unknown };
      if (!parsed || !parsed.script || typeof parsed.script !== "object") {
        console.warn("[ScriptCritique] Missing rewritten script payload; keeping initial draft.");
        return draft;
      }
      const rewritten = this.parseScriptResponse(JSON.stringify(parsed.script), videoIdea, renderMethod, hookStyles);
      if (rewritten.scenes.length === 0) return draft;
      return {
        ...rewritten,
        format,
        critiqueSummary: parsed.critiqueSummary,
      };
    } catch (err) {
      console.warn("[ScriptCritique] Critique/rewrite call failed; keeping initial draft:", err);
      return draft;
    }
  }

  private buildScriptPrompt(
    videoIdea: string,
    duration: number,
    renderMethod: "code" | "ai",
    seriesContext?: SeriesContext,
    channelGenre?: string,
    channelGenrePrompt?: string,
    hookStyles: ShortHookStyle[] = pickShortHookStyles(0, 2),
    extra?: {
      creatorNotes?: string;
      retentionFeedback?: string;
      format?: VideoFormat;
      evidenceDossier?: EvidenceSource[];
      curiosityAngle?: string;
      suggestedAngles?: string[];
      skipCritique?: boolean;
    }
  ): string {
    const storytellerPersona = getStorytellerPersona(channelGenre, channelGenrePrompt);
    const format = normalizeVideoFormat(extra?.format);
    const fmtDef = getFormatDefinition(format);
    const special = isSpecialFormat(format);

    if (renderMethod === "ai") {
      const creatorNotesBlock = extra?.creatorNotes?.trim()
        ? `\n========================\nCREATOR NOTES (BUILD THE SCRIPT AROUND THIS FIRST-HAND PERSPECTIVE)\n========================\n${extra.creatorNotes.trim().slice(0, 1500)}\nWeave this opinion/experience directly into the cold open, trade-offs, and closing rule of thumb. Do NOT invent extra personal stories beyond what is written here.\n`
        : "";
      const dossierText = formatEvidenceDossierForPrompt(extra?.evidenceDossier, 6000);
      const evidenceBlock = dossierText
        ? `\n========================\nEVIDENCE DOSSIER (REAL PRIMARY SOURCES — GROUND FACTS, DATES & DEBATE HERE)\n========================\n${dossierText}\nCite details, dates, quotes, and competing community viewpoints from these sources naturally (e.g., "According to the postmortem...", "Engineers debating this pointed out..."). Do NOT invent metrics, dates, quotes, or outages absent from this dossier.\n`
        : "";
      const angleBlock = (extra?.curiosityAngle || extra?.suggestedAngles?.length)
        ? `\nEDITORIAL ANGLE: ${extra?.curiosityAngle || ""}${extra?.suggestedAngles?.length ? ` | Angles: ${extra.suggestedAngles.slice(0, 3).join("; ")}` : ""}\n`
        : "";
      const retentionBlock = extra?.retentionFeedback?.trim()
        ? `\n========================\nSELF-LEARNING FEEDBACK (AUDIENCE RETENTION, PAST CRITIQUE PATTERNS & VIEWER NOTES)\n========================\n${extra.retentionFeedback.trim().slice(0, 1500)}\n`
        : "";
      const formatBlock = special && fmtDef.scriptDirective
        ? `\n========================\n${fmtDef.scriptDirective}\n========================\n`
        : "";
      const bodyStructureLine = special
        ? `- Follow the ${fmtDef.label} arc above across **${fmtDef.sceneCountMin}-${fmtDef.sceneCountMax} total scenes**. Each scene advances the story with a payoff or turn leading into the next question.`
        : `- Body = 3 or 4 "levels" (~90 s each) broken into **6-9 total scenes** (~55-85 s each). NEVER merge the entire video into 4 scenes. Each level ends with a clear payoff AND opens the next concrete question that pulls the viewer forward.`;
      const lengthLine = special
        ? `- Length follows the story: aim for **${fmtDef.targetMinutes} total** (MINIMUM **${fmtDef.minWords} words**, target **${fmtDef.targetWords} spoken words** at ~150 WPM). Set baseDuration = Math.round(wordCount / 2.5). ZERO padding, ZERO filler recaps, ZERO goodbye speech ("thanks for watching, like and subscribe"). End sharply on the final concrete takeaway.`
        : `- Length follows the story: aim for **7-10 minutes total** (MINIMUM **1,100 words**, target **1,150-1,400 spoken words** at ~150 WPM; **~160-200 words per scene** across 7-8 scenes). Set baseDuration = Math.round(wordCount / 2.5). ZERO padding, ZERO filler recaps, ZERO goodbye speech ("thanks for watching, like and subscribe"). End sharply on the final concrete rule of thumb.`;
      const defaultSceneTheme = fmtDef.sceneTheme;

      return `${storytellerPersona}

Write a retention-engineered YouTube script about:
"${videoIdea}"

Visuals are generated separately as custom AI HTML from each scene's narration. Do NOT output canvas "actions" arrays or drawing instructions. Return ONLY valid JSON matching the schema below.
${formatBlock}${angleBlock}${evidenceBlock}${creatorNotesBlock}${retentionBlock}${buildSeriesContextPrompt(seriesContext)}

========================
LONG-FORM STRUCTURE (${fmtDef.targetMinutes.toUpperCase()}, ${fmtDef.sceneCountMin}-${fmtDef.sceneCountMax} SCENES)
========================
- 0-5 s (cold open): Open directly on the concrete failure, outage, question, or surprising result in exact terms. NO greeting, NO channel intro, NO textbook definition.
- 5-15 s (promise): Tell the viewer plainly what they will be able to spot, understand, or evaluate by the end.
- First real payoff by 45 s: Do NOT stall or tease endlessly — deliver a real, usable insight inside the first 45 seconds.
${bodyStructureLine}
${lengthLine}
- EDITORIAL HONESTY (MANDATORY): Sound like a sharp, honest researcher checking primary sources — NOT a fake eyewitness. Unless explicitly written in CREATOR NOTES, NEVER invent first-person stories ("last week in production I...", "when I debugged this outage..."). Highlight real trade-offs, dissenting takes, and uncertainty ("it depends", "the source doesn't measure X") instead of sounding like an omniscient textbook.
- Never invent fake benchmarks, fabricated studies, or unverified latency numbers. Use sound reasoning or clearly labeled illustrative examples.
- NEVER claim a specific video duration inside narration (no "over the next seven minutes", "in this 8-minute video", etc.) because actual TTS runtime varies. Say "in this video" or jump straight into the mechanism.
- Give each scene a short "sceneTitle" (3-7 words, used for YouTube chapters).
- Use "sceneTheme": "${defaultSceneTheme}" on every scene to match this show's visual identity.
- Keep narration clean for TTS (avoid [PAUSE] tags, emojis, or stage directions).

========================
SHORTS RULES (EXACTLY 2 SHORTS PER VIDEO)
========================
- Generate EXACTLY 2 Shorts (20-28 seconds each, one crisp idea, ~65-80 spoken words at ~170 WPM — do NOT exceed 80 words).
- Voice starts at 0.0 s — NO silent hook scene inside "scenes". Each Short has EXACTLY 1 scene: { "id": "content", "baseDuration": 20-28, "holdDuration": 0.3, "narration": "...", "sceneTheme": "${defaultSceneTheme}" }.
- First frame is already composed and moving (voice opens immediately with tension).
- The LAST spoken line MUST loop naturally and grammatically/conceptually back into the FIRST line so replays feel seamless.
- Keep the "hook" field on each Short as its punchy YouTube title (<= 100 chars).
- Do NOT force "YOU/YOUR + 4 words". Use the assigned hook style for each Short:
  - Short 1 ("short-1"): hookStyle = "${hookStyles[0]}" — ${HOOK_STYLE_DESCRIPTIONS[hookStyles[0]]}
  - Short 2 ("short-2"): hookStyle = "${hookStyles[1]}" — ${HOOK_STYLE_DESCRIPTIONS[hookStyles[1]]}
- Include "instagramCaption": 3-4 short paste-ready paragraphs separated by \\n\\n, plus a final paragraph with 3-5 relevant hashtags (no #fyp, #viral, #explorepage).

========================
REQUIRED JSON SCHEMA
========================
{
  "title": "High-CTR YouTube title (<= 100 chars, ideal 50-70 chars)",
  "description": "2-3 sentence YouTube description",
  "tags": ["tag1", "tag2", "tag3"],
  "scenes": [
    {
      "id": "scene-1",
      "sceneTitle": "3-7 word chapter title",
      "sceneTheme": "${defaultSceneTheme}",
      "baseDuration": 45,
      "holdDuration": 0.5,
      "narration": "Cold open in 0-5s, promise in 5-15s, first payoff by 45s..."
    }
  ],
  "shorts": [
    {
      "id": "short-1",
      "hook": "Short YouTube title (<= 100 chars)",
      "hookStyle": "${hookStyles[0]}",
      "instagramCaption": "Line 1...\\n\\nContext...\\n\\n#Tag1 #Tag2 #Tag3",
      "scenes": [
        {
          "id": "content",
          "sceneTheme": "${defaultSceneTheme}",
          "baseDuration": 22,
          "holdDuration": 0.3,
          "narration": "Voice starts at 0.0s... last line loops naturally into the first line."
        }
      ]
    }
  ]
}`;
    }

    const aiRenderOverride = "";

    return `${storytellerPersona}

Create content for a ${duration}-minute YouTube video about:
"${videoIdea}"

Return ONLY valid JSON in the exact format below.
This output feeds an automated video rendering pipeline.
${aiRenderOverride}
${buildSeriesContextPrompt(seriesContext)}

========================
DESIGN PHILOSOPHY
========================

The visual style is PROFESSIONAL STORYTELLING - think Stripe, Linear, Notion docs, but structured around discovery.
- Curious, clean, intentional
- Layout-first thinking (margins, hierarchy, breathing room)
- Minimal color palette (warm neutrals with indigo accent)
- Slow, predictable animations (fade in, subtle scale, gentle slide)
- NO flashy effects, NO particles, NO glows

========================
THEME COLORS (Built-in)
========================

The renderer automatically applies this palette - you usually don't need to specify colors:
- Background: warm white (#FAFAF9)
- Surface/boxes: stone (#F5F5F4) with subtle border
- Text primary: zinc-900 (#18181B)
- Text secondary: zinc-600 (#52525B)
- Text muted: zinc-400 (#A1A1AA)
- Accent: indigo (#6366F1) - use sparingly for emphasis
- Accent soft: indigo-100 (#E0E7FF) - for highlighted boxes
- Warning: amber (#F59E0B) - for callouts/constraints
- Warning soft: amber-100 (#FEF3C7) - for warning boxes
- Connectors: zinc-400 (#A1A1AA)

IMPORTANT: Omit fill/stroke to use smart defaults. Only specify colors for:
- Accent boxes (fill: "#E0E7FF", stroke: "#A5B4FC")
- Warning boxes (fill: "#FEF3C7", stroke: "#F59E0B")
- Emphasized text (fill: "#6366F1")

========================
REQUIRED OUTPUT FORMAT
========================

{
  "title": "Compelling, high-CTR YouTube title (STRICTLY <= 100 characters, recommended 50-70 chars for mobile)",
  "description": "2-3 sentence YouTube description",
  "tags": ["tag1", "tag2", "tag3"],

  "scenes": [
    {
      "id": "scene-1",
      "sceneTitle": "Brief descriptive title for this section (3-7 words)",
      "sceneTheme": "light",
      "baseDuration": 20.0,
      "holdDuration": 2.0,
      "narration": "Full narration text for this scene, matching the duration.",
      "actions": [
        { "t": 0.5, "op": "text", "x": 640, "y": 80, "value": "Scene Title", "size": "title" },
        { "t": 1.0, "op": "text", "x": 640, "y": 130, "value": "Subtitle or context", "size": "subtitle" },
        { "t": 2.0, "op": "rect", "x": 200, "y": 250, "w": 280, "h": 140, "r": 16 },
        { "t": 2.5, "op": "text", "x": 340, "y": 300, "value": "Component A", "size": "body" },
        { "t": 3.0, "op": "line", "x1": 490, "y1": 320, "x2": 590, "y2": 320, "arrow": true }
      ]
    }
  ],

  "shorts": [
    {
      "id": "short-1",
      "hook": "Why databases round-trip on every read?",
      "instagramCaption": "Your cache hit rate can quietly multiply database load.\\n\\nUnderstanding this one concept can save your production database from buckling under pressure.\\n\\nSave this before tuning your next production cache.\\n\\n#SoftwareEngineering #Databases #Caching",
      "scenes": [
        {
          "id": "hook",
          "sceneTheme": "dark",
          "baseDuration": 1.2,
          "holdDuration": 0.0,
          "narration": "",
          "actions": [
            { "t": 0.0, "op": "rect", "x": 260, "y": 300, "w": 200, "h": 100, "fill": "#E0E7FF", "r": 12 },
            { "t": 0.0, "op": "text", "x": 360, "y": 340, "value": "CACHE", "size": "body" },
            { "t": 0.1, "op": "ellipse", "cx": 360, "cy": 150, "rx": 20, "ry": 20, "fill": "#F59E0B" },
            { "t": 0.1, "op": "transform", "targetId": "request", "duration": 0.3, "cy": 250, "ease": "easeInQuad" },
            { "t": 0.45, "op": "line", "x1": 360, "y1": 400, "x2": 360, "y2": 500, "arrow": true, "stroke": "#EF4444", "strokeWidth": 3 },
            { "t": 0.5, "op": "rect", "x": 260, "y": 550, "w": 200, "h": 120, "stroke": "#3B82F6", "strokeWidth": 3 },
            { "t": 0.5, "op": "text", "x": 360, "y": 600, "value": "DATABASE", "size": "body" },
            { "t": 0.35, "op": "text", "x": 360, "y": 850, "value": "YOUR CACHE MISS COSTS", "size": "title", "fontWeight": "bold" }
          ]
        },
        {
          "id": "content",
          "sceneTheme": "dark",
          "baseDuration": 10.0,
          "holdDuration": 0.5,
          "narration": "Cache misses force expensive database round-trips. Every miss adds latency and load. That's why cache hit rates matter so much.",
          "actions": [
            { "t": 0.3, "op": "rect", "x": 160, "y": 400, "w": 400, "h": 300, "fill": "#F5F5F4", "r": 12 },
            { "t": 0.5, "op": "text", "x": 360, "y": 200, "value": "Cache Hit Rate", "size": "title" },
            { "t": 1.0, "op": "text", "x": 360, "y": 500, "value": "99%", "size": "title", "fill": "#10B981" },
            { "t": 1.5, "op": "text", "x": 360, "y": 600, "value": "vs", "size": "body" },
            { "t": 2.0, "op": "text", "x": 360, "y": 700, "value": "90%", "size": "title", "fill": "#EF4444" }
          ]
        }
      ]
    }
  ]
}

========================
CANVAS SIZE
========================
- Long-form: 1920x1080 (center content around x=960)
- Shorts: 1080x1920 (center content around x=540, more vertical space)

========================
TEXT SIZE SYSTEM
========================

Use the "size" property instead of "fontSize" for responsive scaling:
- "title": Main headings (auto-scaled: 48px long-form, 56px shorts)
- "subtitle": Secondary headings (32px / 36px)
- "body": Box labels, descriptions (22px / 26px)
- "label": Small annotations, notes (16px / 18px)

The renderer automatically adjusts sizes for shorts vs long-form.
Only use explicit fontSize if you need a specific pixel size.

========================
SCENE RULES (MAIN VIDEO)
========================

- TOTAL VIDEO DURATION TARGET: STRICTLY ${duration} MINUTES (~${duration * 60} seconds total duration across all scenes, minimum 400 seconds).
- EXACT SCENE COUNT: Generate exactly 7 to 8 scenes (MUST NOT be fewer than 7 scenes). Each scene is a distinct chapter in the story progression.
- TOTAL NARRATION WORDS: Across all long-form scenes combined, narration MUST total between 1,050 and 1,250 words.
- PER-SCENE NARRATION: Each scene's narration MUST contain 140 to 165 words (do not write brief or summarized scenes).
- calculate baseDuration according to narration: baseDuration = Math.round(narration word count / 2.05). Each scene baseDuration MUST accurately reflect natural spoken narration pacing (typically 65.0 to 78.0 seconds for 140-165 words).
- holdDuration: 2.0 seconds per scene.
- narration length MUST match baseDuration + holdDuration.
- The long-form video MUST follow this 7-8 scene story-first structure:
  1. Scene 1: Unexpected Problem & High-Stakes Hook (~55-60s)
  2. Scene 2: Why Common Intuition & Quick Fixes Fail (~55-60s)
  3. Scene 3: Hidden Architectural Mechanism & Internal Dynamics (~55-65s)
  4. Scene 4: Deep Dive / Core Bottleneck & Failure Under Pressure (~55-65s)
  5. Scene 5: Real-World Catastrophe & Production Outage Consequences (~55-60s)
  6. Scene 6: Architectural Solution & Robust Engineering Pattern (~55-65s)
  7. Scene 7: Production Trade-offs, Edge Cases & Guardrails (~55-60s)
  8. Scene 8: Resolution, Senior Engineering Takeaways & Rule of Thumb (~50-60s)
- each scene MUST contain at least 4 actions and at most 35 actions
- each scene MUST include at least 1 non-text shape (rect/ellipse/path/line)
- each scene MUST include at least 1 connector or spatial relationship cue (line/path)
- avoid text-only scenes except intro/outro emphasis moments
- each scene MUST have a "sceneTitle" field: short descriptive title (3-7 words)
- sceneTitle should capture the key concept/topic of that scene section
- sceneTitle will be used for YouTube chapter timestamps
- Start with tension, not definitions, historical background, or textbook explanations
- The intro must create an unanswered question that is not resolved immediately
- Delay key reveals so the viewer feels discovery unfolding over time
- Every 30-45 seconds, introduce at least one surprise, contradiction, question, consequence, or reveal
- all action.t < baseDuration
- actions should be evenly distributed across the duration
- leave visual breathing room (margins of ~100px from edges)
- position text INSIDE or BELOW boxes, not overlapping edges

VISUAL DENSITY DISTRIBUTION (MANDATORY):
- At least 1 sparse scene: 4-8 actions, high whitespace, one key message
- At least 1 medium scene: 9-16 actions, standard explainer layout
- At least 1 dense scene: 17-30 actions, comparison or multi-step system view
- Do not keep all scenes at the same complexity level

========================
LAYOUT PRINCIPLES
========================

- Horizontal flow: left-to-right for processes/steps
- Vertical hierarchy: title at top, content in middle, notes at bottom
- Consistent spacing: ~40-60px gaps between elements
- Boxes should be 200-300px wide, 100-160px tall
- Keep text centered within boxes (text x = box x + box w/2)
- Use r: 12-20 for rounded corners (modern look)

SCENE THEME VARIATION (OPTIONAL BUT RECOMMENDED):
- sceneTheme can be "light", "dark", or omitted (auto)
- Use "dark" for deep-dive technical scenes (code internals, low-level architecture, debugging)
- Use "light" for overview, summary, or conceptual framing scenes
- Avoid setting the same theme for every scene

LAYOUT VARIETY REQUIREMENTS (MANDATORY):
- Across the full video, include at least one scene for each pattern:
  1) Left-to-right process flow (3+ connected nodes)
  2) Two-column comparison (before/after or good/bad)
  3) Single focal callout card with supporting annotation
- Use clear alignment grids; avoid random floating placement
- Keep safe area: 8% inset from all edges for primary text and key nodes
- Accent usage rule: highlight exactly one primary concept per scene with accent color

TEXT HIERARCHY RULES (MANDATORY):
- Every scene should start with a visible heading or anchor label by t <= 1.2s
- Use title/subtitle/body/label tiers intentionally; avoid using only one text size
- No paragraph blocks longer than 10 words per text action; split into chunks
- If two text actions overlap in time, keep at least 28px vertical separation

ANIMATION STAGING RULES (MANDATORY):
- Do not drop all elements at t=0; stagger entries by 0.25-0.60s
- Reveal order should be: structure first, labels second, emphasis third
- At least one scene must include a 3-step causal chain with distinct timings
- Keep animation semantic: movement must explain relationships, not decorate
- Reserve typewriter-style reveals for key takeaway lines only

========================
CONNECTOR RULES
========================

Lines automatically curve with playful variants. Control with:
- arrow: true - adds arrowhead at endpoint
- dashed: true - makes line dashed (for optional/async flows)
- curve: 0-3 - explicit curve type (0=arc up, 1=arc down, 2=S-curve, 3=wave)

If curve is omitted, a consistent random curve is auto-selected per line.
Connectors default to zinc-400 color - usually no need to specify stroke.

========================
NARRATION RULES
========================

- Conversational YouTube storyteller tone for engineers
- Keep technical accuracy, but favor curiosity, tension, and narrative progression over calm explanation
- Never open with a definition, historical background, or textbook-style summary
- Use open loops in the intro and delay the answer until the script has established the problem
- [PAUSE=1.5s] - timed silence (max 2 seconds)
- ... - natural thinking hesitation
- [excited] - prosody/tone shift

========================
SHORTS RULES (CRITICAL)
========================

- Generate EXACTLY 3 shorts (minimum 3 shorts, maximum 5 shorts)
- Every short MUST include an "instagramCaption" string written specifically for publishing the corresponding video as an Instagram Reel.
- The caption must be 3-4 paragraphs long, each containing 1-4 sentences. Use standard JSON newlines (\\n\\n) to separate paragraphs.
- The caption must accurately match that short's hook and narration, open with a compelling human-readable line, add useful context or a natural call to action, and be ready to paste without editing.
- Do not use markdown, labels such as "Caption:", fake quotations, or engagement bait.
- The hashtags MUST be placed in their own final paragraph at the very end (making the total 4-5 paragraphs including the hashtag paragraph).
- Use NO MORE THAN 5 hashtags in that last paragraph. Prefer 3-5 highly relevant hashtags over generic tags.
- Never include #fyp, #viral, #explorepage, or unrelated trending hashtags.
- Each short is divided into TWO phases:
  1. HOOK SCENE (0.8-1.5 seconds): Silent visual-only scroll-stopper
  2. CONTENT SCENE (8-12 seconds): Narrated explanation with visuals

========================
HOOK SCENE REQUIREMENTS (CRITICAL)
========================

The FIRST scene in EVERY short MUST be a HOOK SCENE with these EXACT properties:

{
  "id": "hook",
  "baseDuration": 1.2,    // Between 0.8-1.5 seconds ONLY (prefer 1.0-1.5s)
  "holdDuration": 0.0,    // MUST be 0.0
  "narration": "",        // MUST be EMPTY string
  "actions": [...]        // Visual animation actions ONLY
}

HOOK SCENE ANIMATION RULES (MANDATORY):
1. First action at t ≤ 0.1s (instant motion to grab attention)
2. Visible change by t ≤ 0.2s (immediate visual impact)
3. Hook text appears by t ≤ 0.3s (as text action in actions array)
4. Total duration 0.8-1.5s MAXIMUM (never exceed 1.5s)
5. ≤ 8 actions total (ultra-simple and digestible)
6. Strong visual contrast at final frame

SINGLE-MOTION CLARITY RULE (CRITICAL):
- Show EXACTLY ONE object/element as the focus
- Show EXACTLY ONE motion/transformation
- Show EXACTLY ONE clear consequence/result
- Pattern: [object appears] → [motion/change] → [consequence]
- Example: queue → fills up → turns red + "FULL"
- Example: request → misses cache → falls to database
- Example: token bucket → depletes → blocks request
- NO multiple diagrams competing for attention
- NO complex multi-step sequences
- NO abstract metaphors that require interpretation

PACING GUIDELINES (CRITICAL):
- Ultra-fast YES, but crystal clear
- Space actions with 0.15-0.25s gaps minimum
- Show cause → effect → result in simple progression
- Maximum 2-3 visual elements total (including text)
- Viewer must grasp the tension in <1 second
- Scroll-worthy = immediate understanding + emotional hook
- If viewer needs to replay to understand, it's TOO COMPLEX
- Clarity and speed trump sophistication

HOOK SCENE VISUAL CONTENT:

**CRITICAL: The visual hook MUST be directly related to the video topic.**

The examples below are INSPIRATION ONLY - do NOT blindly copy them.
CREATE a topic-specific mechanical behavior that represents YOUR specific concept.

Example system behaviors (adapt to your topic):
  * Request missing cache → falling to database (for caching topics)
  * Single write → splitting into retries (for retry logic topics)
  * Memory container → filling to overflow (for memory/buffer topics)
  * Two values → diverging then converging (for consistency topics)
  * Queue → growing rapidly (for queue/backpressure topics)
  * Disk write → delayed persistence (for durability topics)
  * Token bucket → depleting on requests (for rate limiting topics)
  * Rate limiter → blocking excess requests (for API throttling topics)
  * Circuit breaker → opening under load (for resilience topics)
  * Network packet → timing out (for network/latency topics)
  * Lock → blocking concurrent access (for concurrency topics)

The hook animation must:
- Represent the ACTUAL system behavior from YOUR video topic
- Be immediately recognizable as related to the concept
- Show cause-and-effect of the specific technical problem/pattern
- NOT be randomly chosen - must connect to the video content

- Use ONLY primitives: line, rect, ellipse, path, text, transform
- NO cinematic effects (zoom, pulse, glow, shake)
- NO particles, logos, symbols, metaphors
- NO generic animations that could apply to any topic
- Everything must be concrete, mechanical, and topic-specific

FORBIDDEN IN HOOK SCENE (NEVER DO THESE):
- Generic text zoom-in
- Abstract particles/sparkles
- Pulsing/glowing effects
- Decorative motion without meaning
- Symbolic representations
- Metaphorical animations
- Multiple objects moving simultaneously
- Scene transitions or multi-part sequences
- Slow cinematic build-up
- Complex diagrams with many components
- Anything requiring >1 second to comprehend
- Narration or audio cues (hook must work silently)

**HOOK TEXT REQUIREMENTS (MANDATORY):**
- Hook scene MUST include a text action that displays attention-grabbing text
- Text MUST start with "YOU" or "YOUR" (direct address to viewer - non-negotiable)
- Text MUST be ≤ 4 words maximum (brevity = impact)
- Text must directly address the viewer in second-person POV
- Text MUST include a concrete technical noun from the video topic
- Text MUST relate to the SAME system behavior shown in hook animation
- Text should:
  - Be specific to the technical concept being explained
  - Include the actual subject matter (e.g., database, clock, cache, API, server, token, React, CSS)
  - Make a direct claim about that technical element
  - Create immediate tension or realization
  - NO vague phrases allowed
  - NO generic statements like "YOU ARE DOING THIS WRONG", "YOU SHOULD STOP", "THIS IS BAD"
  - NO abstract or filler words like "this", "that", "thing"
  - NO questions - use direct assertions only
  - NO metaphors or indirect language

- Examples of CORRECT hook text (4 words max, specific + technical noun):
  - "YOUR DATABASE LIED" (3 words - data consistency)
  - "YOUR CLOCK DRIFTED" (3 words - distributed time sync)
  - "YOUR CACHE STALE" (3 words - caching invalidation)
  - "YOUR API LEAKED" (3 words - API security)
  - "YOU LOST DATA" (3 words - data loss)
  - "YOUR REQUEST BLOCKED" (3 words - rate limiting)
  - "YOUR TOKENS EXPIRED" (3 words - auth security)
  - "YOUR QUEUE FULL" (3 words - backpressure)

- Examples of INCORRECT hook text (DO NOT USE):
  - "YOU'RE DOING THIS WRONG" (too vague, no technical noun)
  - "YOU SHOULD STOP THIS" (too generic, no specificity)
  - "THIS IS BAD" (not POV, no technical noun)
  - "YOUR CODE IS BROKEN" (too generic, "code" is not specific enough)
  - "This system is broken" (not POV, not starting with YOU/YOUR)
  - "Everyone makes this mistake" (third-person)

- Hook text appears as a text action in the actions array by t ≤ 0.4s (large, centered, readable)

========================
CONTENT SCENE (SECOND SCENE IN SHORTS)
========================

After the hook scene, the SECOND scene is the content scene:

{
  "id": "content",
  "baseDuration": 10.0,   // 8-12 seconds
  "holdDuration": 0.5,
  "narration": "Full narration explaining the concept...",
  "actions": [...]        // Supporting visuals
}

CONTENT SCENE RULES:
- Narration starts here (NOT in hook scene)
- Visual motion at t ≤ 0.5s
- Text at t ≤ 0.8s
- Strong hook in first sentence of narration
- End with visual punchline (bold text, freeze, contrast)
- Must be standalone and replayable

========================
ALLOWED ACTION OPS
========================

"line": { t, op: "line", x1, y1, x2, y2 }
  - Optional: stroke, strokeWidth, dashed, arrow, curve (0-3)
  - Curves automatically applied if curve omitted

"rect": { t, op: "rect", x, y, w, h }
  - Optional: r (corner radius, default 12), stroke, strokeWidth, fill
  - Defaults to theme.surface with subtle border
  - For accent: fill: "#E0E7FF", stroke: "#A5B4FC"
  - For warning: fill: "#FEF3C7", stroke: "#F59E0B"

"ellipse": { t, op: "ellipse", cx, cy, rx, ry }
  - Optional: stroke, strokeWidth, fill
  - Same fill defaults as rect

"path": { t, op: "path", d }
  - SVG path string for complex shapes
  - Optional: stroke, strokeWidth, fill, dashed

"text": { t, op: "text", x, y, value }
  - Optional: size ("title"|"subtitle"|"body"|"label"), fontSize, fontWeight, fill, align
  - Defaults: size="body", align="center", fill=theme.textPrimary
  - For emphasis: fill: "#6366F1" (accent)
  - For secondary: fill: "#52525B" (textSecondary)

"codeBlock": { t, op: "codeBlock", x, y, w, h, lines, language }
  - lines is an array of code lines, e.g. ["const cache = new Map()", "return cache.get(key)"]
  - language is REQUIRED - use "javascript", "typescript", "python", "java", "go", "rust", "cpp", "c", "php", "ruby", or "sql"
  - Optional: theme ("light"|"dark"), fontSize, showLineNumbers, highlightLine, cursor
  - Use for technical/code explanation scenes, not decorative filler

"progressBar": { t, op: "progressBar", x, y, w, h, value }
  - Optional: max (default 100), label, fill, trackFill, stroke, strokeWidth, r
  - Use to show percentages, utilization, completion, queue growth

"badge": { t, op: "badge", x, y, value }
  - Optional: style ("neutral"|"accent"|"warning"|"success"|"danger"), icon, fontSize
  - Use for labels/tags/status chips like "CACHE HIT", "P95", "CRITICAL"

"icon": { t, op: "icon", x, y, name }
  - Optional: size, stroke, strokeWidth, fill
  - Supported names: check, cross, warning, info, arrowRight, arrowLeft, arrowUp, arrowDown, plus, minus, clock, database, server, cpu, lock, unlock, cloud, bug, chartUp, chartDown

"table": { t, op: "table", x, y, w, h, headers, rows }
  - headers: ["Metric", "Before", "After"]
  - rows: [["Latency", "180ms", "42ms"], ["Error Rate", "2.1%", "0.2%"]]
  - Optional: striped, headerFill, gridStroke, textColor, fontSize, align
  - Use for explicit comparisons and benchmark scenes

"numberCounter": { t, op: "numberCounter", x, y, from, to }
  - Optional: prefix, suffix, decimals, size/fontSize, fontWeight, fill, align
  - Use for KPI or cost counters, e.g. from 0 to 99 with suffix "%"

"highlight": { t, op: "highlight", x, y, w, h }
  - Optional: style ("underline"|"box"), fill, opacity, r
  - Use to emphasize critical terms or key result regions

"group": { t, op: "group", children: [...] }
  - Groups multiple actions

"transform": { t, op: "transform", translate: [dx, dy], children: [...] }
  - Transforms children by offset

========================
STRICT RULES
========================

- NO HTML, JavaScript, or CSS
- Primitives ONLY (rect, ellipse, line, text, path, codeBlock, progressBar, badge, icon, table, numberCounter, highlight, group, transform)
- Max 50 actions per scene/short
- Do not reuse identical layouts across consecutive scenes
- At least 70% of scenes must include both text and non-text primitives
- Return ONLY raw JSON - no markdown, no comments
- Escape quotes properly
- Coordinates must fit canvas (1920x1080 or 1080x1920)

If the format is violated, the output will be rejected.
`;
  }

  private parseScriptResponse(
    response: string,
    videoIdea: string,
    renderMethod: "code" | "ai" = "ai",
    hookStyles: ShortHookStyle[] = pickShortHookStyles(0, 2)
  ): VideoScript {
    try {
      let cleanResponse = response.trim();

      // Remove markdown code blocks
      cleanResponse = cleanResponse.replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/\s*```$/, "").trim();

      // Log for debugging
      console.log("📝 Attempting to parse JSON, length:", cleanResponse.length);

      // Try to fix common JSON issues
      cleanResponse = this.fixCommonJsonIssues(cleanResponse);

      let parsed;
      try {
        parsed = JSON.parse(cleanResponse);
      } catch (parseError: any) {
        console.error("❌ Initial JSON parse failed:", parseError.message);

        // Try to extract position of error and fix
        const errorMatch = parseError.message.match(/position (\d+)/);
        if (errorMatch) {
          const errorPos = parseInt(errorMatch[1]);
          console.log(`🔍 Error at position ${errorPos}`);
          console.log(`📝 Context: ...${cleanResponse.substring(Math.max(0, errorPos - 50), errorPos + 50)}...`);

          // Try to fix by truncating at last valid closing brace before error
          const beforeError = cleanResponse.substring(0, errorPos);
          const lastValidClosing = Math.max(
            beforeError.lastIndexOf('"}'),
            beforeError.lastIndexOf('"]')
          );

          if (lastValidClosing > 0) {
            console.log("🔧 Attempting to salvage JSON by truncating...");
            // Try to properly close the JSON
            let salvaged = cleanResponse.substring(0, lastValidClosing + 2);

            // Check if we're inside an array or object
            const openBraces = (salvaged.match(/{/g) || []).length;
            const closeBraces = (salvaged.match(/}/g) || []).length;
            const openBrackets = (salvaged.match(/\[/g) || []).length;
            const closeBrackets = (salvaged.match(/\]/g) || []).length;

            // Close any open arrays
            for (let i = 0; i < openBrackets - closeBrackets; i++) {
              salvaged += ']';
            }

            // Close any open objects
            for (let i = 0; i < openBraces - closeBraces; i++) {
              salvaged += '}';
            }

            console.log("🔧 Salvaged JSON length:", salvaged.length);
            parsed = JSON.parse(salvaged);
          } else {
            throw parseError; // Can't salvage, re-throw
          }
        } else {
          throw parseError;
        }
      }

      const narration = parsed.scenes.map((scene: any) => scene.narration).join(" ");

      const script: VideoScript = {
        title: formatYouTubeTitle(parsed.title || videoIdea, 100),
        description: parsed.description || "",
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
        narration: this.preprocessNarration(narration),
        scenes: Array.isArray(parsed.scenes)
          ? parsed.scenes.map((scene: any, idx: number) => {
              const narrationText = this.preprocessNarration(scene.narration || "");
              const wordCount = narrationText.trim().split(/\s+/).filter(Boolean).length;
              const rate = renderMethod === "ai" ? 2.5 : 2.05;
              const calculatedDuration = Math.round((wordCount / rate) * 10) / 10;
              // If baseDuration is missing or drastically smaller than spoken narration, align with spoken narration
              const baseDuration = (typeof scene.baseDuration === "number" && scene.baseDuration >= calculatedDuration * 0.85)
                ? scene.baseDuration
                : Math.max(calculatedDuration, 15);
              return {
                ...scene,
                narration: narrationText,
                id: scene.id || `scene-${idx + 1}`,
                actions: Array.isArray(scene.actions) ? scene.actions : [],
                baseDuration,
                holdDuration: typeof scene.holdDuration === "number" ? scene.holdDuration : (renderMethod === "ai" ? 0.5 : 2.0),
              };
            })
          : [],
        shorts: Array.isArray(parsed.shorts)
          ? parsed.shorts.slice(0, renderMethod === "ai" ? 2 : 5).map((short: any, idx: number) => ({
              ...short,
              id: short.id || `short-${idx + 1}`,
              hook: short.hook ? formatYouTubeTitle(short.hook, 100) : short.hook,
              hookStyle: SHORT_HOOK_STYLES.includes(short.hookStyle)
                ? short.hookStyle
                : hookStyles[idx % hookStyles.length],
              instagramCaption: this.normalizeInstagramCaption(short.instagramCaption),
              scenes: Array.isArray(short.scenes)
                ? short.scenes.map((sc: any, scIdx: number) => ({
                    ...sc,
                    id: sc.id || (scIdx === 0 ? "content" : `scene-${scIdx + 1}`),
                    actions: Array.isArray(sc.actions) ? sc.actions : [],
                  }))
                : [],
            }))
          : [],
      };

      if (renderMethod === "ai") {
        // AI-mode Shorts start voicing at 0.0s with NO silent hook scene and 1 single scene.
        return {
          ...script,
          shorts: script.shorts.slice(0, 2).map(short => {
            const narratedScenes = short.scenes.filter(scene => scene.narration?.trim() && scene.id !== "hook");
            const singleScene = narratedScenes.length > 0
              ? [{
                  ...narratedScenes[0],
                  id: "content",
                  narration: narratedScenes.map(s => s.narration.trim()).join(" "),
                  actions: [],
                }]
              : short.scenes.slice(0, 1).map(sc => ({ ...sc, actions: [] }));
            return {
              ...short,
              scenes: singleScene,
            };
          }),
        };
      }

      return script;
    } catch (error) {
      console.error("❌ Error parsing script response:", error);
      console.error("📝 Response length:", response.length);
      console.error("📝 First 200 chars:", response.substring(0, 200));
      console.error("📝 Last 200 chars:", response.substring(Math.max(0, response.length - 200)));

      throw new Error(`Failed to parse generated script: ${error instanceof Error ? error.message : 'Invalid format'}`);
    }
  }

  /**
   * Keep generated Reel captions paste-ready and enforce the product limit even
   * when the model returns too many hashtags.
   */
  private normalizeInstagramCaption(value: unknown): string {
    if (typeof value !== "string") return "";

    let hashtagCount = 0;
    return value
      .trim()
      .replace(/(^|\s)(#[\p{L}\p{N}_]+)/gu, (match, prefix: string, hashtag: string) => {
        hashtagCount += 1;
        return hashtagCount <= 5 ? `${prefix}${hashtag}` : "";
      })
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /**
   * Preprocess narration to clean up [PAUSE] markers and sanitize text
   * Replaces [PAUSE] with natural pauses and removes unwanted characters
   */
  private preprocessNarration(narration: string): string {
    // Step 1: Remove markdown formatting
    let processed = narration.replace(/\[PAUSE[^\]]*\]/gi, ' ');
    processed = processed.replace(/\*\*([^*]+)\*\*/g, '$1'); // Bold
    processed = processed.replace(/\*([^*]+)\*/g, '$1'); // Italic
    // Only strip markdown emphasis underscores outside identifiers (preserve SO_REUSEPORT, inet_csk_accept, etc.).
    processed = processed.replace(/(?<![A-Za-z0-9])__([^_\n]+)__(?![A-Za-z0-9])/g, '$1'); // Underline
    processed = processed.replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, '$1'); // Underline alt

    // Step 2: Remove hashtags
    processed = processed.replace(/#\w+/g, '');

    // Step 3: Clean up multiple punctuation marks
    processed = processed.replace(/[!?]{2,}/g, '!'); // Multiple exclamation/question marks
    processed = processed.replace(/\.{2,}/g, '.'); // Multiple periods (except ellipsis)
    processed = processed.replace(/,\s*,+/g, ','); // Multiple commas

    // Step 4: Fix spacing around punctuation
    processed = processed.replace(/\s+([,.!?;:])/g, '$1'); // Remove space before punctuation
    processed = processed.replace(/([,.!?;:])\s*([,.!?;:])/g, '$1 '); // Fix multiple punctuation
    processed = processed.replace(/,\s*\./g, '.'); // Comma before period

    // Step 5: Clean up quotes
    processed = processed.replace(/[""](?=\s|$)/g, ''); // Remove standalone quotes
    processed = processed.replace(/[""]/g, '"'); // Normalize curly quotes

    // Step 6: Remove URLs
    processed = processed.replace(/https?:\/\/[^\s]+/g, '');

    // Step 7: Remove special characters that TTS might struggle with
    processed = processed.replace(/[<>{}|\\^~`]/g, '');

    // Step 8: Normalize whitespace
    processed = processed.replace(/\s+/g, ' '); // Multiple spaces to single
    processed = processed.replace(/\n\s*\n\s*\n+/g, '\n\n'); // Max 2 newlines
    processed = processed.trim();

    // Step 9: Ensure sentences end with proper punctuation
    processed = processed.replace(/([a-zA-Z0-9])\s*\n/g, '$1.\n');

    // Step 10: Remove any remaining control characters
    processed = processed.replace(/[\x00-\x1F\x7F]/g, '');

    return processed;
  }

  /**
   * Fix common JSON formatting issues from LLM output
   */
  private fixCommonJsonIssues(json: string): string {
    let fixed = json;

    // Remove any text before the first {
    const firstBrace = fixed.indexOf('{');
    if (firstBrace > 0) {
      fixed = fixed.substring(firstBrace);
    }

    // Remove any text after the last }
    const lastBrace = fixed.lastIndexOf('}');
    if (lastBrace > 0 && lastBrace < fixed.length - 1) {
      fixed = fixed.substring(0, lastBrace + 1);
    }

    // Fix common escape issues in narration
    // Replace unescaped newlines in strings with spaces
    fixed = fixed.replace(/("\w+"\s*:\s*"[^"]*)\n([^"]*")/g, '$1 $2');

    // Fix trailing commas before closing braces/brackets
    fixed = fixed.replace(/,(\s*[}\]])/g, '$1');

    return fixed;
  }

  async refineNarration(
    script: VideoScript,
    feedback: string
  ): Promise<string> {
    const prompt = `You are refining a YouTube video narration.

CURRENT SCRIPT:
Title: ${script.title}
Narration: ${script.narration}

FEEDBACK: ${feedback}

Generate an improved version of the narration that addresses the feedback while maintaining the conversational tone and structure. Keep it 800-1200 words.

Return only the improved narration text, no additional formatting.`;

    try {
      const response = await this.gemini.generateText(prompt, {
        feature: "script_refine",
        temperature: 0.7,
        maxOutputTokens: 2048,
      });

      return response.trim();
    } catch (error) {
      console.error("Error refining narration:", error);
      throw new Error("Failed to refine narration");
    }
  }
}

export default ScriptGenerationService;
