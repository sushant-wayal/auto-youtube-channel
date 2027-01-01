import { GeminiService } from "@/lib/ai";
import { getFormatDefinition, type VideoFormat } from "@/lib/pipeline/content-formats";
import { CANVAS_CORE_API_DOC, CANVAS_CORE_JS } from "./canvas-core";
import { CANVAS_FONTS_CSS } from "./fonts";

export interface WordTimingSpan {
  word: string;
  start: number;
  end: number;
}

export interface SceneHtmlGenerationInput {
  narration: string;
  isShort?: boolean;
  sceneId?: string;
  sceneTitle?: string;
  duration?: number;
  wordTimings?: WordTimingSpan[];
  format?: VideoFormat;
  learnedLessons?: string;
}

function getFormatVisualBlock(format?: VideoFormat): string {
  const directive = getFormatDefinition(format).visualDirective;
  return directive ? `\n\n${directive}` : "";
}

function getLearnedLessonsBlock(learnedLessons?: string): string {
  const cleaned = typeof learnedLessons === "string" ? learnedLessons.trim().slice(0, 800) : "";
  return cleaned
    ? `\n\nLEARNED FROM PAST SCENES (DO NOT REPEAT THESE RECURRING MISTAKES):\n${cleaned}`
    : "";
}

/** Group word timings into compact phrase lines so Gemini syncs beats & SFX without bloating prompts. */
export function formatTimedTranscript(wordTimings?: WordTimingSpan[]): string {
  if (!Array.isArray(wordTimings) || wordTimings.length === 0) return "";
  const valid = wordTimings.filter(
    (w) =>
      w &&
      typeof w.word === "string" &&
      w.word.trim().length > 0 &&
      Number.isFinite(w.start) &&
      Number.isFinite(w.end) &&
      w.start >= 0 &&
      w.end >= w.start,
  );
  if (valid.length === 0) return "";

  const lines: string[] = [];
  let phrase: WordTimingSpan[] = [];
  const flush = () => {
    if (phrase.length === 0) return;
    const text = phrase.map((w) => w.word.trim()).join(" ");
    lines.push(`[${phrase[0].start.toFixed(2)}–${phrase[phrase.length - 1].end.toFixed(2)}s] ${text}`);
    phrase = [];
  };

  for (let i = 0; i < valid.length; i++) {
    const cur = valid[i];
    phrase.push(cur);
    const next = valid[i + 1];
    const endsClause = /[.!?;:]["')\]]*$/.test(cur.word.trim());
    const longPause = next ? next.start - cur.end >= 0.35 : false;
    if (!next || endsClause || longPause || phrase.length >= 14) flush();
  }
  return lines.join("\n");
}

/** Sound types must match the filenames in workers/video-assembler/src/lib/assests/sfx/ */
export type SfxType =
  | 'whoosh'
  | 'pop'
  | 'chime'
  | 'swipe'
  | 'swoosh'
  | 'typewriter'
  | 'tick'
  | 'expand'
  | 'ping'
  | 'data';

export interface SoundEvent {
  /** Seconds from scene start when the sound's peak should land on the visual beat */
  t: number;
  /** Which SFX to trigger */
  type: SfxType;
  /** 0–1 relative intensity (default 0.7) */
  intensity?: number;
  /** Duration in seconds for continuous sounds like typewriter or data stream */
  duration?: number;
}

export interface SceneHtmlGenerationResult {
  html: string;
  soundEvents?: SoundEvent[];
  storyboard?: SceneStoryboard;
  generationMode: "storyboard" | "direct-html-fallback";
}

const SCENE_GENERATION_BUDGET_MS = 240_000;

export interface StoryboardBeat {
  start: number;
  end: number;
  narrationAnchor: string;
  dramaticPurpose: string;
  visualAction: string;
  composition: string;
  depthAndLighting: string;
  cameraMove: string;
  transition: string;
  onScreenWords: string[];
}

export interface PlannedSoundEvent extends SoundEvent {
  /** Describes the visible moment this peak is meant to punctuate. */
  visualMoment: string;
}

export interface SceneStoryboard {
  visualPremise: string;
  recurringSubject: string;
  visualStyle: string;
  palette: string[];
  beats: StoryboardBeat[];
  soundEvents: PlannedSoundEvent[];
}

const VALID_SFX_TYPES = new Set<SfxType>([
  'whoosh', 'pop', 'chime', 'swipe', 'swoosh', 'typewriter', 'tick', 'expand', 'ping', 'data',
]);

const SFX_GUIDE = `Available sound effects (use only when the pictured action deserves a tactile accent):
- whoosh: a subject travels quickly through space
- pop: a small, crisp object or marker appears
- chime: a resolved, positive state
- swipe: a visible horizontal reveal
- swoosh: a large camera move or scene-scale reveal
- typewriter: text is visibly typed
- tick: a meaningful step or count advances
- expand: a shape visibly grows outward
- ping: a signal or connection point activates
- data: packets or a stream visibly move

SFX mixing contract: t is the desired sound peak / impact moment, aligned with the corresponding visible action. The renderer compensates for each sample's measured attack time. Do not schedule sound at narration syllables unless the visual action also lands there. Use 0–8 deliberate events per scene (usually 2–5), never a constant sound bed, and leave at least 0.20 seconds between events. Keep intensity between 0.25 and 0.70 so effects sit below narration. Only add duration for an intentional short typewriter/data texture, no longer than 1.2 seconds. Avoid sounds under quiet or emotionally serious narration.`;

const STORYBOARD_SYSTEM_PROMPT = `You are a celebrated visual storyteller and motion designer (3Blue1Brown / Vox / Kurzgesagt / Apple keynote bar). Before any code is written, design a tight, executable visual plan for this exact narration segment.

THE VIBE & ESSENCE (choose ANY visual style — dark or editorial light, abstract kinetic, architectural, optical, geometric — whatever serves THIS exact idea best!):
- Every pixel IS the concept. Zero filler UI dashboards, zero arbitrary cards/boxes holding text.
- Internally brainstorm 3 radically different non-boxy visual metaphors for the narration, reject the 2 weaker or cliché ones in "rejectedPitches", and commit to the 1 most iconic, intuitive concept so a muted viewer instantly gets it.
- ONE continuous, living canvas transforming smoothly in place across the full duration — NEVER fade to black and swap into unrelated slides.
- Favor physical momentum, cause-and-effect motion, camera zooms/pans, and dramatic tension over static holds — while staying matte, crisp, and restrained (NO heavy neon glow, NO fuzzy text).
- FULL TIMELINE COVERAGE: contiguous timed beats covering 0 to the exact end of duration. Aim for a meaningful visual change every 3–5 seconds (never exceed 24 beats).
- OPENING FRAME READY: t=0 must already be composed and visually engaging.
- VERTICAL SHORTS SAFE STAGE: For 9:16 shorts (1080x1920), keep ALL primary animated action inside x=90..960, y=320..1380. Keep bottom y=1380..1920 completely clear for burned-in captions and YouTube Shorts UI chrome, and keep right edge x>960 clear for action buttons.
- TYPOGRAPHY RESTRAINT: short 3–6 word headlines with 1–2 semantic accent words; micro-captions strictly <= 5 words; sparse readable labels inside the visual (>=24px). Never invent facts, metrics, or unverified technical claims absent from the narration.

Plan sparse, story-motivated sound events alongside the visuals. Every event must describe its visualMoment and target the exact impact time of that action. Use only the allowed SFX types and mixing contract below.

Return ONLY valid JSON, no Markdown and no commentary, with this schema:
{
  "rejectedPitches": [
    {"title": "short name", "whyRejected": "one line"}
  ],
  "visualPremise": "one sentence describing the winning visual metaphor",
  "recurringSubject": "the specific living visual element(s) evolving continuously through the scene",
  "visualStyle": "background mood, ink/surface tone, matte editorial feel (zero neon glow)",
  "palette": ["#RRGGBB", "..."],
  "beats": [{
    "start": 0,
    "end": 4,
    "narrationAnchor": "exact short phrase from the narration",
    "dramaticPurpose": "why this beat advances curiosity or comprehension",
    "visualAction": "concrete continuous physical transformation (cause -> effect)",
    "composition": "shot scale, focal placement, clean breathing room",
    "depthAndLighting": "layered contrast, restrained lighting, semantic color",
    "cameraMove": "specific camera zoom/pan across the living canvas",
    "transition": "how the exact same canvas morphs into the next beat",
    "onScreenWords": ["short 2-5 word label"]
  }],
  "soundEvents": [{
    "t": 2.4,
    "type": "whoosh",
    "intensity": 0.5,
    "duration": 0.8,
    "visualMoment": "exact visible impact time"
  }]
}

Use an empty soundEvents array when no accent is justified. Do not invent facts, numbers, labels, or technical behavior absent from the narration.`;

const HTML_SYSTEM_PROMPT = `You are a world-class motion-graphics director and creative Canvas 2D engineer. Turn the approved visual plan into ONE razor-sharp, self-contained HTML5 <canvas> scene.

${CANVAS_CORE_API_DOC}

ART DIRECTION (ZERO TEMPLATES, ZERO DASHBOARD SLOP):
- Render the entire scene on ONE full-bleed <canvas width="W" height="H"> inside #app, initialized with:
    const canvas = document.getElementById('scene');
    const ctx = canvas.getContext('2d');
    const C = window.makeCinema(ctx, canvas.width, canvas.height);
- HARD-BAN DOM <div> cards, hud-panel, metric-row, sidebars, status pills, backdrop-filter, bordered rounded stat boxes, and unrelated slide swaps.
- Honor the soul of the approved visual plan with crisp vector geometry, nuanced contrast, silky easing, physical momentum, and restrained matte polish.
- ZERO GLOW ON TEXT, ZERO NEON SOUP: keep typography razor-sharp matte; use C.rimAccent / C.spark rarely for tiny physical accents only.
- ONE continuous living canvas evolving from t=0 to exact duration (transform/zoom/pan in place; NEVER cut to blank slides). Opening frame t=0 must already be richly composed.
- Headline zone clean near top (landscape y<=170, Shorts y<=300), primary action balanced below it, ALL labels/elements strictly inside safe margins (x: 90..W-90, y: 70..H-70). For 9:16 Shorts keep active visual stage strictly inside x=90..960, y=320..1380 (bottom y=1380..1920 reserved for burned-in captions + Shorts UI).
- Keep micro-captions <= 5 words and labels readable on mobile (>=24px). Measure every text string with ctx.measureText before sizing surrounding shapes or positioning near edges. Never overlap text or clip at canvas borders.
- Never invent unverified metrics or contradict an equation with the wrong TRUE/FALSE stamp.
- Include window.SOUND_EVENTS with the exact supplied plan. Never play audio in the page.

RENDER CONTRACT:
- Return a complete, self-contained HTML document with inline CSS and JS only. No external libraries, fonts, images, CDNs, or network requests. (Inter & JetBrains Mono and window.makeCinema are auto-inlined by the host!)
- Define window.renderFrame = function(t) { ... } as a 100% pure deterministic function of t in [0, duration] (NO Math.random, NO Date.now, NO performance.now, NO frame-to-frame state). Call C.finish(t) last. Call window.renderFrame(0) once after defining it. Avoid ctx.filter inside loops.
- Output ONLY the HTML document; no Markdown fences or commentary.`;

const DIRECT_HTML_SYSTEM_PROMPT = `You are a world-class motion-graphics director and creative Canvas 2D engineer. Create ONE razor-sharp, self-contained HTML5 <canvas> scene directly from the supplied narration.

${CANVAS_CORE_API_DOC}

ART DIRECTION:
- Internally brainstorm 3 radically different non-boxy visual metaphors for the narration, discard the 2 weaker or cliché ones, and commit to the 1 most iconic, intuitive concept so a muted viewer instantly gets it — zero filler dashboards, zero DOM <div> cards, zero hud-panel/metric-row/backdrop-filter, zero arbitrary containers holding text.
- Render everything on ONE full-bleed <canvas width="W" height="H"> inside #app using C = window.makeCinema(ctx, canvas.width, canvas.height).
- Matte editorial polish, razor-sharp text (zero text glow, zero neon haze), short 3–6 word headlines with 1–2 accent words, <=5-word micro-captions, readable labels (>=24px), meaningful visual change every 3–5 seconds, continuous camera movement and physical cause-and-effect motion across the whole timeline (no slide resets, no dead holds).
- Opening frame t=0 must already be composed. Measure text with ctx.measureText before sizing/placing near edges (safe margins x: 90..W-90, y: 70..H-70; for 9:16 Shorts active stage strictly inside x=90..960, y=320..1380 so bottom y=1380..1920 stays clear for burned-in captions + Shorts UI).
- Set window.SOUND_EVENTS to a sparse array of {t,type,intensity,duration?} (never play audio in the page).

RENDER CONTRACT:
- Complete self-contained HTML document with inline CSS/JS only (no external scripts, fonts, CDNs, or network requests).
- Expose deterministic window.renderFrame(t) (no Math.random, Date.now, or cross-frame state), call C.finish(t) last, call window.renderFrame(0) once at bottom, avoid ctx.filter in loops.
- Output ONLY the HTML document; no Markdown fences or commentary.`;

const VISUAL_CRITIQUE_PROMPT = `You are a ruthless motion-graphics Art Director (3Blue1Brown / Vox / Apple keynote bar).
Evaluate this rendered 4x3 contact sheet (12 frames evenly spaced across the scene duration, left-to-right, top-to-bottom):
1. **Originality & intuition** — Clear visual metaphor muted, or generic boxes/slides?
2. **Matte taste & glow restraint** — Crisp matte polish, zero neon haze, zero text glow, balanced negative space?
3. **Continuity & momentum** — One living visual canvas evolving smoothly, or disconnected resets/dead holds?
4. **Edge clipping, overlaps, micro-text & factual check (CHECK ALL 4 BORDERS!)** — Call out ANY label clipped near left/right/top/bottom edges, colliding text/graphics, unreadable micro-text, empty frame 0, captions > 5 words, or factually wrong claims/stamps. Name exact frame numbers (0–11)!
5. **Payoff punch** — Clear, balanced, razor-sharp ending?

Score each 1–10 and list concrete, high-leverage fixes (under 350 words).
End with EXACTLY these two lines:
MIN_SCORE: <lowest score 1-10>
NEEDS_FIX: <yes if runtime error, border clipping, overlap, empty frame 0, unreadable text, factual error, or MIN_SCORE <= 6; otherwise no>`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    if (!isRecord(parsed)) return null;
    return isRecord(parsed.storyboard) ? parsed.storyboard : parsed;
  } catch {
    return null;
  }
}

function inspectStoryboard(raw: Record<string, unknown>, duration: number): { valid: boolean; reason?: string } {
  if (!Array.isArray(raw.beats)) return { valid: false, reason: "missing beats array" };
  const validBeats = raw.beats.flatMap((value) => {
    if (!isRecord(value)) return [];
    const start = finiteNumber(value.start);
    const end = finiteNumber(value.end);
    return start !== undefined && end !== undefined && end > start && start < duration && end > 0
      ? [{ start, end }]
      : [];
  });
  const minimumBeatCount = Math.max(1, Math.ceil(duration / 8));
  const firstBeat = validBeats.reduce((earliest, beat) => Math.min(earliest, beat.start), duration);
  const lastBeatEnd = validBeats.reduce((latest, beat) => Math.max(latest, beat.end), 0);

  if (validBeats.length < minimumBeatCount) {
    return { valid: false, reason: `only ${validBeats.length} valid timed beats; need at least ${minimumBeatCount}` };
  }
  if (firstBeat > Math.min(1, duration * 0.1)) {
    return { valid: false, reason: `first beat starts at ${firstBeat.toFixed(2)}s; expected within ${Math.min(1, duration * 0.1).toFixed(2)}s` };
  }
  if (lastBeatEnd < duration * 0.90) {
    return { valid: false, reason: `last beat ends at ${lastBeatEnd.toFixed(2)}s; expected at or after ${(duration * 0.90).toFixed(2)}s` };
  }
  return { valid: true };
}

function assertGeneratedHtml(raw: string): void {
  const unwrapped = raw.trim().replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!unwrapped || !/<(?:!doctype\s+html|html|body|div|main|section|svg|canvas|style|script)\b/i.test(unwrapped)) {
    throw new Error("Gemini returned an empty or non-HTML scene response");
  }
}

function makeNarrationAnchors(narration: string, count: number): string[] {
  const words = narration.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return Array.from({ length: count }, (_, index) => index === 0 ? 'Opening visual hook' : 'Visual development');

  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * words.length / count);
    const end = Math.max(start + 1, Math.floor((index + 1) * words.length / count));
    return words.slice(start, end).join(' ').slice(0, 180);
  });
}

function createFallbackStoryboard(input: SceneHtmlGenerationInput): SceneStoryboard {
  const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
  const count = Math.min(24, Math.max(1, Math.ceil(duration / 4.5)));
  const anchors = makeNarrationAnchors(input.narration || '', count);
  const shotProgression = [
    'wide establishing shot with the subject entering frame from the left',
    'medium side-on shot with the subject crossing layered foreground and background',
    'tight macro detail revealing the mechanism acting on the subject',
    'overhead shot showing the consequence spreading through the environment',
    'low-angle wide shot revealing the system-scale outcome',
  ];

  return {
    visualPremise: 'Follow one concrete subject as it changes state and reveals the cause-and-effect in the narration.',
    recurringSubject: 'One clearly identifiable subject representing the central concept in the narration.',
    visualStyle: 'Cinematic editorial 2.5D motion graphics with layered depth, tactile surfaces, controlled light, and a coherent high-contrast palette.',
    palette: ['#101722', '#F2AA4C', '#56D5C2', '#EF665D', '#EAF0F5'],
    beats: Array.from({ length: count }, (_, index) => ({
      start: duration * index / count,
      end: duration * (index + 1) / count,
      narrationAnchor: anchors[index],
      dramaticPurpose: index === 0 ? 'Create an immediate visual question and establish the subject.' : 'Advance the same visual story and make the next consequence legible.',
      visualAction: index === 0
        ? 'Introduce one specific subject in a readable state, then make it move for a clear reason.'
        : 'Continue following the same subject; show one clear state change and its direct consequence.',
      composition: shotProgression[index % shotProgression.length],
      depthAndLighting: 'Separate a softly detailed foreground, active subject in the midground, and atmospheric background; use directional light and the palette for readable depth.',
      cameraMove: index % 2 === 0 ? 'Track with the subject, then ease into a deliberate push-in.' : 'Rise and pull back to reveal the subject’s consequence in the wider system.',
      transition: 'Carry the subject or its motion into the next shot; avoid an unrelated hard reset.',
      onScreenWords: [],
    })),
    soundEvents: [],
  };
}

function normalizeStoryboard(raw: unknown, input: SceneHtmlGenerationInput): SceneStoryboard {
  const fallback = createFallbackStoryboard(input);
  if (!isRecord(raw)) return fallback;

  const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
  const sourceBeats = Array.isArray(raw.beats) ? raw.beats.filter(isRecord) : [];
  const candidates = sourceBeats
    .map((beat, index) => {
      const start = finiteNumber(beat.start);
      const end = finiteNumber(beat.end);
      if (start === undefined || end === undefined || end <= start) return null;
      const fallbackBeat = fallback.beats[Math.min(index, fallback.beats.length - 1)];
      const words = Array.isArray(beat.onScreenWords)
        ? beat.onScreenWords.filter((word): word is string => typeof word === 'string').join(' ').trim().split(/\s+/).filter(Boolean).slice(0, 6)
        : [];

      return {
        proposedStart: Math.min(duration, Math.max(0, start)),
        proposedEnd: Math.min(duration, Math.max(0, end)),
        narrationAnchor: typeof beat.narrationAnchor === 'string' && beat.narrationAnchor.trim()
          ? beat.narrationAnchor.trim().slice(0, 180)
          : fallbackBeat.narrationAnchor,
        dramaticPurpose: typeof beat.dramaticPurpose === 'string' && beat.dramaticPurpose.trim()
          ? beat.dramaticPurpose.trim().slice(0, 400)
          : fallbackBeat.dramaticPurpose,
        visualAction: typeof beat.visualAction === 'string' && beat.visualAction.trim()
          ? beat.visualAction.trim().slice(0, 700)
          : fallbackBeat.visualAction,
        composition: typeof beat.composition === 'string' && beat.composition.trim()
          ? beat.composition.trim().slice(0, 400)
          : fallbackBeat.composition,
        depthAndLighting: typeof beat.depthAndLighting === 'string' && beat.depthAndLighting.trim()
          ? beat.depthAndLighting.trim().slice(0, 400)
          : fallbackBeat.depthAndLighting,
        cameraMove: typeof beat.cameraMove === 'string' && beat.cameraMove.trim()
          ? beat.cameraMove.trim().slice(0, 300)
          : fallbackBeat.cameraMove,
        transition: typeof beat.transition === 'string' && beat.transition.trim()
          ? beat.transition.trim().slice(0, 300)
          : fallbackBeat.transition,
        onScreenWords: words,
      };
    })
    .filter((beat): beat is Exclude<typeof beat, null> => beat !== null && beat.proposedEnd > beat.proposedStart)
    .sort((a, b) => a.proposedStart - b.proposedStart)
    .slice(0, 24);

  if (candidates.length === 0) return fallback;

  const selectedBeats = candidates;
  const beats: StoryboardBeat[] = [];
  let cursor = 0;

  selectedBeats.forEach((beat, index) => {
    const remaining = selectedBeats.length - index - 1;
    const minimumBeatDuration = Math.min(0.25, duration / selectedBeats.length);
    const proposedBoundary = index === selectedBeats.length - 1
      ? duration
      : (beat.proposedEnd + selectedBeats[index + 1].proposedStart) / 2;
    const latestBoundary = duration - remaining * minimumBeatDuration;
    const end = index === selectedBeats.length - 1
      ? duration
      : Math.max(cursor + minimumBeatDuration, Math.min(latestBoundary, proposedBoundary));

    beats.push({
      start: cursor,
      end,
      narrationAnchor: beat.narrationAnchor,
      dramaticPurpose: beat.dramaticPurpose,
      visualAction: beat.visualAction,
      composition: beat.composition,
      depthAndLighting: beat.depthAndLighting,
      cameraMove: beat.cameraMove,
      transition: beat.transition,
      onScreenWords: beat.onScreenWords,
    });
    cursor = end;
  });

  const rawEvents = Array.isArray(raw.soundEvents) ? raw.soundEvents : [];
  const soundEvents: PlannedSoundEvent[] = [];
  const sortedEvents = rawEvents
    .filter(isRecord)
    .map(event => {
      const t = finiteNumber(event.t);
      const type = typeof event.type === 'string' ? event.type.toLowerCase() as SfxType : undefined;
      const visualMoment = typeof event.visualMoment === 'string' ? event.visualMoment.trim() : '';
      if (t === undefined || !type || !VALID_SFX_TYPES.has(type) || !visualMoment) return null;
      if (t < 0 || t >= duration) return null;

      const intensity = finiteNumber(event.intensity);
      const requestedDuration = finiteNumber(event.duration);
      const durationValue = (type === 'typewriter' || type === 'data') && requestedDuration !== undefined && requestedDuration > 0
        ? Math.max(0.1, Math.min(1.2, requestedDuration))
        : undefined;

      return {
        t,
        type,
        intensity: Math.max(0.25, Math.min(0.7, intensity ?? 0.5)),
        ...(durationValue ? { duration: durationValue } : {}),
        visualMoment: visualMoment.slice(0, 240),
      };
    })
    .filter((event): event is NonNullable<typeof event> => Boolean(event))
    .sort((a, b) => a.t - b.t);

  for (const event of sortedEvents) {
    const previous = soundEvents[soundEvents.length - 1];
    if (previous && event.t - previous.t < 0.2) {
      if (event.intensity > (previous.intensity ?? 0)) soundEvents[soundEvents.length - 1] = event;
      continue;
    }
    if (soundEvents.length >= 8) break;
    soundEvents.push(event);
  }

  const palette = Array.isArray(raw.palette)
    ? raw.palette.filter((color): color is string => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)).slice(0, 6)
    : [];

  return {
    visualPremise: typeof raw.visualPremise === 'string' && raw.visualPremise.trim()
      ? raw.visualPremise.trim().slice(0, 700)
      : fallback.visualPremise,
    recurringSubject: typeof raw.recurringSubject === 'string' && raw.recurringSubject.trim()
      ? raw.recurringSubject.trim().slice(0, 300)
      : fallback.recurringSubject,
    visualStyle: typeof raw.visualStyle === 'string' && raw.visualStyle.trim()
      ? raw.visualStyle.trim().slice(0, 400)
      : fallback.visualStyle,
    palette: palette.length > 0 ? palette : fallback.palette,
    beats,
    soundEvents,
  };
}

export function parseCritiqueNeedsFix(critique: string, runtimeErrorCount = 0): boolean {
  if (runtimeErrorCount > 0) return true;
  const flag = critique.match(/NEEDS_FIX:\s*(yes|no)/i);
  if (flag) return flag[1].toLowerCase() === "yes";
  const score = critique.match(/MIN_SCORE:\s*(\d{1,2})/i);
  if (score) return Number(score[1]) <= 6;
  return false;
}

export class SceneHtmlGenerationService {
  async generateSceneHtml(input: SceneHtmlGenerationInput): Promise<string> {
    const result = await this.generateScene(input);
    return result.html;
  }

  /** Single-responsibility step 1: generate and validate storyboard JSON (1 Gemini call). */
  async generateStoryboard(input: SceneHtmlGenerationInput): Promise<{ storyboard: SceneStoryboard | null; reason?: string }> {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const sceneInput = { ...input, duration };
    const deadlineAt = Date.now() + SCENE_GENERATION_BUDGET_MS;
    const directionModels = Array.from(new Set(
      [process.env.GEMINI_DIRECTION_MODEL || "gemini-3.6-flash", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium"]
        .filter((m): m is string => Boolean(m?.trim())),
    ));
    try {
      const rawStoryboard = await this.createDirectionGemini().generateText(this.buildStoryboardPrompt(sceneInput), {
        model: directionModels[0],
        allowedModels: directionModels,
        feature: "scene_storyboard",
        temperature: 0.4,
        topP: 0.9,
        maxOutputTokens: 7000,
        maxAttempts: 2,
        timeoutMs: 100_000,
        deadlineAt,
      });
      const parsedStoryboard = parseJsonObject(rawStoryboard);
      if (!parsedStoryboard) {
        return { storyboard: null, reason: `Storyboard response was not parseable JSON (${rawStoryboard.length} characters)` };
      }
      const validation = inspectStoryboard(parsedStoryboard, duration);
      if (!validation.valid) return { storyboard: null, reason: `Storyboard validation failed: ${validation.reason}` };
      return { storyboard: normalizeStoryboard(parsedStoryboard, sceneInput) };
    } catch (err) {
      return { storyboard: null, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Single-responsibility step 2: generate Canvas 2D HTML from an approved storyboard (1 Gemini call). */
  async generateHtmlFromStoryboard(
    input: SceneHtmlGenerationInput,
    storyboard: SceneStoryboard,
  ): Promise<SceneHtmlGenerationResult> {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const sceneInput = { ...input, duration };
    const deadlineAt = Date.now() + SCENE_GENERATION_BUDGET_MS;
    const htmlModels = Array.from(new Set(
      [process.env.GEMINI_HTML_MODEL || process.env.GEMINI_MODEL, "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium"]
        .filter((m): m is string => Boolean(m?.trim())),
    ));
    const rawHtml = await this.createHtmlGemini().generateText(this.buildHtmlPrompt(sceneInput, storyboard), {
      model: htmlModels[0],
      allowedModels: htmlModels,
      feature: "scene_html",
      temperature: 0.7,
      topP: 0.92,
      maxAttempts: 2,
      timeoutMs: 100_000,
      deadlineAt,
    });
    assertGeneratedHtml(rawHtml);
    const soundEvents: SoundEvent[] = storyboard.soundEvents.map(({ visualMoment: _visualMoment, ...event }) => event);
    return {
      html: sanitizeGeneratedHtml(rawHtml, sceneInput, soundEvents),
      soundEvents,
      storyboard,
      generationMode: "storyboard",
    };
  }

  /** Single-responsibility fallback: generate Canvas 2D HTML directly from narration (1 Gemini call). */
  async generateDirectHtmlScene(input: SceneHtmlGenerationInput): Promise<SceneHtmlGenerationResult> {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    return this.generateDirectHtml({ ...input, duration }, Date.now() + SCENE_GENERATION_BUDGET_MS);
  }

  async generateScene(input: SceneHtmlGenerationInput): Promise<SceneHtmlGenerationResult> {
    const sb = await this.generateStoryboard(input);
    if (sb.storyboard) {
      try {
        return await this.generateHtmlFromStoryboard(input, sb.storyboard);
      } catch (err) {
        console.warn(`[SceneHTML] Storyboard HTML failed for ${input.sceneId || "unknown"}; falling back to direct HTML.`, err);
      }
    }
    return this.generateDirectHtmlScene(input);
  }

  private async generateDirectHtml(
    input: SceneHtmlGenerationInput,
    deadlineAt: number,
  ): Promise<SceneHtmlGenerationResult> {
    const sceneLabel = input.sceneId || "unknown scene";
    const htmlModels = Array.from(new Set(
      [process.env.GEMINI_HTML_MODEL || process.env.GEMINI_MODEL, "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium"]
        .filter((m): m is string => Boolean(m?.trim())),
    ));
    try {
      const rawHtml = await this.createHtmlGemini().generateText(this.buildDirectHtmlPrompt(input), {
        model: htmlModels[0],
        allowedModels: htmlModels,
        feature: "scene_html_fallback",
        temperature: 0.7,
        topP: 0.92,
        maxAttempts: 2,
        timeoutMs: 100_000,
        deadlineAt,
      });
      assertGeneratedHtml(rawHtml);
      return {
        html: sanitizeGeneratedHtml(rawHtml, input),
        generationMode: "direct-html-fallback",
      };
    } catch (directHtmlError) {
      console.error(`[SceneHTML] Direct HTML generation failed for ${sceneLabel}; AI scene rendering must stop.`, directHtmlError);
      throw new Error(`Storyboard and direct HTML generation failed for ${sceneLabel}: ${directHtmlError instanceof Error ? directHtmlError.message : String(directHtmlError)}`);
    }
  }

  /** Single-responsibility visual critique on contact sheet PNG (1 Flash-Lite call). */
  async critiqueHtml(input: SceneHtmlGenerationInput & {
    contactSheetBase64: string;
    runtimeErrors?: string[];
  }): Promise<{ critique: string; needsFix: boolean }> {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const width = input.isShort ? 1080 : 1920;
    const height = input.isShort ? 1920 : 1080;
    const deadlineAt = Date.now() + SCENE_GENERATION_BUDGET_MS;
    const image = { mimeType: "image/png", data: input.contactSheetBase64 };

    const critique = await this.createHtmlGemini().generateText(
      `${VISUAL_CRITIQUE_PROMPT}\n\nScene duration: ${duration.toFixed(2)}s (${width}x${height}).${
        input.runtimeErrors?.length ? `\nRuntime JS errors detected:\n${input.runtimeErrors.join("\n")}` : ""
      }`,
      {
        model: "gemini-3.5-flash-lite",
        allowedModels: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
        feature: "scene_visual_critique",
        temperature: 0.3,
        maxOutputTokens: 1500,
        maxAttempts: 2,
        timeoutMs: 45_000,
        deadlineAt,
        image,
      },
    );
    return {
      critique,
      needsFix: parseCritiqueNeedsFix(critique, input.runtimeErrors?.length ?? 0),
    };
  }

  /** Single-responsibility visual repair from contact sheet + critique (1 Flash call). */
  async fixHtmlFromCritique(input: SceneHtmlGenerationInput & {
    html: string;
    contactSheetBase64: string;
    critique: string;
    runtimeErrors?: string[];
    soundEvents?: SoundEvent[];
  }): Promise<{ html: string; fixed: boolean }> {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const width = input.isShort ? 1080 : 1920;
    const height = input.isShort ? 1920 : 1080;
    const deadlineAt = Date.now() + SCENE_GENERATION_BUDGET_MS;
    const image = { mimeType: "image/png", data: input.contactSheetBase64 };
    const htmlModels = Array.from(new Set(
      [process.env.GEMINI_HTML_MODEL || process.env.GEMINI_MODEL, "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium"]
        .filter((m): m is string => Boolean(m?.trim())),
    ));
    const cleanCurrentHtml = input.html
      .replace(/<style\s+id=["']mk-fonts["'][^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script\s+id=["']mk-canvas-core["'][^>]*>[\s\S]*?<\/script>/gi, "");

    const fixPrompt = `${HTML_SYSTEM_PROMPT}${getFormatVisualBlock(input.format)}

Attached is the rendered 4x3 contact sheet for this ${duration.toFixed(2)}s (${width}x${height}) scene, the Art Director's critique, and the current HTML.

CRITIQUE:
${input.critique}
${input.runtimeErrors?.length ? `\nRUNTIME JS ERRORS TO FIX:\n${input.runtimeErrors.join("\n")}\n` : ""}
CURRENT HTML:
${cleanCurrentHtml}

TASK: Fix EVERY runtime error, edge clip (keep ALL text strictly inside x: 90..${width - 90}, y: 70..${height - 70}), overlap, empty frame 0, tiny unreadable text, factual discrepancy, neon/glow excess, static stretch, or weak payoff visible in the frames or critique. Preserve the winning visual metaphor and window.SOUND_EVENTS. Output ONLY the complete raw HTML document.`;

    const rawFixed = await this.createHtmlGemini().generateText(fixPrompt, {
      model: htmlModels[0],
      allowedModels: htmlModels,
      feature: "scene_html_fix",
      temperature: 0.55,
      maxAttempts: 2,
      timeoutMs: 100_000,
      deadlineAt,
      image,
    });
    assertGeneratedHtml(rawFixed);
    return {
      html: sanitizeGeneratedHtml(rawFixed, { ...input, duration }, input.soundEvents),
      fixed: true,
    };
  }

  async critiqueAndFixHtml(input: SceneHtmlGenerationInput & {
    html: string;
    contactSheetBase64: string;
    runtimeErrors?: string[];
    soundEvents?: SoundEvent[];
    allowFix?: boolean;
  }): Promise<{ html: string; critique: string; fixed: boolean; needsFix: boolean }> {
    const { critique, needsFix } = await this.critiqueHtml(input);
    if (!needsFix || input.allowFix === false) {
      return { html: input.html, critique, fixed: false, needsFix };
    }
    const { html } = await this.fixHtmlFromCritique({ ...input, critique });
    return { html, critique, fixed: true, needsFix };
  }

  private createDirectionGemini(): GeminiService {
    const apiKey = process.env.GEMINI_DIRECTION_API_KEY || process.env.SCENE_PILOT_GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("Set GEMINI_DIRECTION_API_KEY to the pilot project's key before using storyboard scene generation");
    }

    const projectId = process.env.GEMINI_DIRECTION_PROJECT_ID && process.env.GEMINI_HTML_PROJECT_ID
      ? process.env.GEMINI_DIRECTION_PROJECT_ID
      : process.env.GEMINI_PROJECT_ID || "shared-default";

    return new GeminiService({
      apiKey,
      projectId,
      manageRetriesExternally: true,
    });
  }

  private createHtmlGemini(): GeminiService {
    const projectId = process.env.GEMINI_DIRECTION_PROJECT_ID && process.env.GEMINI_HTML_PROJECT_ID
      ? process.env.GEMINI_HTML_PROJECT_ID
      : process.env.GEMINI_PROJECT_ID || "shared-default";

    return new GeminiService({
      apiKey: process.env.GEMINI_HTML_API_KEY || undefined,
      projectId,
      manageRetriesExternally: true,
    });
  }

  private buildStoryboardPrompt(input: SceneHtmlGenerationInput): string {
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const timedBlock = formatTimedTranscript(input.wordTimings);
    return `${STORYBOARD_SYSTEM_PROMPT}${getFormatVisualBlock(input.format)}${getLearnedLessonsBlock(input.learnedLessons)}

SCENE CONTEXT:
- Video scene title: ${input.sceneTitle?.trim() || input.sceneId || 'Unspecified scene'}
- Scene duration: ${duration.toFixed(2)} seconds
- Format: ${input.isShort ? 'vertical 9:16 YouTube Short' : 'landscape 16:9 YouTube explainer'}
- Treat the supplied narration as source material, not as text to copy onto the screen.

${SFX_GUIDE}${timedBlock ? `\n\nMEASURED VOICEOVER TIMELINE (align beat start/end and soundEvents.t to these exact spoken seconds):\n${timedBlock}` : ""}

NARRATION (the beat anchors must quote this text accurately):
${input.narration || '(silent visual hook; create a visual question without inventing narration)'}`;
  }

  private buildHtmlPrompt(input: SceneHtmlGenerationInput, storyboard: SceneStoryboard): string {
    const width = input.isShort ? 1080 : 1920;
    const height = input.isShort ? 1920 : 1080;
    const format = input.isShort ? "vertical YouTube Shorts" : "landscape long-form YouTube";
    const maxDuration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const timedBlock = formatTimedTranscript(input.wordTimings);

    return `${HTML_SYSTEM_PROMPT}${getFormatVisualBlock(input.format)}${getLearnedLessonsBlock(input.learnedLessons)}

SCENE CONTEXT:
- Scene title: ${input.sceneTitle?.trim() || input.sceneId || 'Unspecified scene'}
- Format: ${format}
- Duration: ${maxDuration.toFixed(2)} seconds

APPROVED STORYBOARD (follow these timed beats):
${JSON.stringify(storyboard, null, 2)}

SCREEN DIMENSIONS:
- Render for ${format}.
- Exact canvas size: ${width}x${height} pixels.
- The root container (#app or equivalent) MUST be exactly ${width}x${height}px.
- DO NOT put display:flex or display:grid on <body> or <html>. Leave them as display:block.
- Position the root container with absolute positioning centered like this:
    #app {
      position: absolute;
      left: 50%; top: 50%;
      margin-left: -${width / 2}px;
      margin-top: -${height / 2}px;
      width: ${width}px;
      height: ${height}px;
      overflow: hidden;
    }
- If you write a resize() function to scale the canvas, use Math.max (not Math.min):
    const scale = Math.max(window.innerWidth / ${width}, window.innerHeight / ${height});
    app.style.transform = 'scale(' + scale + ')';
    app.style.transformOrigin = 'center center';
- This ensures the visual COVERS the full screen with no black bars or margins.
- Do not rely on scrolling. Everything must stay within the canvas bounds.
- Keep all essential visual elements inside the safe area.

TIMING:
- The scene may be rendered for up to ${maxDuration.toFixed(2)} seconds.
- Use each storyboard beat's start/end times as the main visual edit points; the whole timeline must cover 0–${maxDuration.toFixed(2)} seconds.
- All animation must look good when sampled by repeatedly calling window.renderFrame(seconds).
- Define window.renderFrame(seconds) even if you also use CSS keyframes.

NARRATION SEGMENT:
${input.narration || "(silent scene; create a visual-only motion hook)"}${timedBlock ? `\n\nMEASURED VOICEOVER TIMELINE (sync visual reveals and transitions directly to these spoken seconds):\n${timedBlock}` : ""}

SOUND EVENTS:
- Use the storyboard's soundEvents exactly in window.SOUND_EVENTS. Do not add, remove, or retime events.
- t denotes the visual impact/peak time, not the beginning of the raw audio sample.
- The renderer applies the timed sounds to the final narration mix; never play audio in HTML.`;
  }

  private buildDirectHtmlPrompt(input: SceneHtmlGenerationInput): string {
    const width = input.isShort ? 1080 : 1920;
    const height = input.isShort ? 1920 : 1080;
    const format = input.isShort ? "vertical YouTube Shorts" : "landscape long-form YouTube";
    const duration = Math.min(Math.max(input.duration ?? 30, 1), 120);
    const timedBlock = formatTimedTranscript(input.wordTimings);

    return `${DIRECT_HTML_SYSTEM_PROMPT}${getFormatVisualBlock(input.format)}${getLearnedLessonsBlock(input.learnedLessons)}

SCENE CONTEXT:
- Scene title: ${input.sceneTitle?.trim() || input.sceneId || "Unspecified scene"}
- Format: ${format}
- Duration: ${duration.toFixed(2)} seconds

SCREEN DIMENSIONS:
- Exact canvas size: ${width}x${height} pixels.
- Keep html/body block-level. Position the root visual container at exactly ${width}x${height}px and center it using absolute positioning; do not rely on scrolling.
- Fill the screen with intentional artwork. Keep essential visual elements inside the safe area.

${SFX_GUIDE}

NARRATION SEGMENT:
${input.narration || "(silent visual hook; create a visual question without inventing narration)"}${timedBlock ? `\n\nMEASURED VOICEOVER TIMELINE (align visual beats and soundEvents.t to these exact spoken seconds):\n${timedBlock}` : ""}

The complete visual timeline should cover 0–${duration.toFixed(2)} seconds. Define window.renderFrame(seconds) for deterministic seeking. Output one complete HTML document only.`;
  }
}

export function sanitizeGeneratedHtml(
  raw: string,
  input: Partial<SceneHtmlGenerationInput> = {},
  soundEvents?: SoundEvent[],
): string {
  let html = raw.trim();

  html = html
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const docMatch = html.match(/<!doctype html[\s\S]*<\/html>/i) || html.match(/<html[\s\S]*<\/html>/i);
  if (docMatch) {
    html = docMatch[0].trim();
  }

  if (!/<html[\s>]/i.test(html)) {
    html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  }

  if (!/<!doctype html>/i.test(html)) {
    html = `<!DOCTYPE html>\n${html}`;
  }

  html = html
    .replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*["'][^>]*>\s*<\/script>/gi, "")
    .replace(/<link\b[^>]*\bhref\s*=\s*["']https?:\/\/[^"']*["'][^>]*>/gi, "")
    .replace(/@import\s+url\([^)]*\)\s*;?/gi, "")
    .replace(/@import\s+["'][^"']*["']\s*;?/gi, "")
    .replace(/\bfetch\s*\(/gi, "void(")
    .replace(/\bXMLHttpRequest\b/g, "BlockedXMLHttpRequest")
    .replace(/\bWebSocket\b/g, "BlockedWebSocket")
    .replace(/\bEventSource\b/g, "BlockedEventSource");

  // Null-guard AI-defined hexToRgb/hexRgba helpers so undefined inputs never throw on .replace() (idempotent).
  html = html.replace(
    /\bfunction\s+(hexToRgb|hexRgba)\s*\(\s*([A-Za-z_$][\w$]*)([^)]*)\)\s*\{(?!\s*if\s*\(\s*\2\s*==\s*null\s*\))/g,
    (m, _fn: string, param: string) => `${m} if (${param} == null) ${param} = "#38bdf8"; else ${param} = String(${param});`,
  );

  // Ensure the body has a single root #app container so that multiple elements (header, center visual, footer)
  // are never orphaned, misaligned, or split when scaled.
  if (!/<div\b[^>]*id=["']app["']/i.test(html) && /<body\b[^>]*>([\s\S]*?)<\/body>/i.test(html)) {
    html = html.replace(/<body([^>]*)>([\s\S]*?)<\/body>/i, (match, bodyAttrs, bodyContent) => {
      return `<body${bodyAttrs}><div id="app">${bodyContent}</div></body>`;
    });
  }

  html = ensureHeadMetadata(html, input);
  html = ensureFullscreenFix(html, input);
  html = ensureRenderFrameHook(html, input.duration);
  if (soundEvents) html = ensureSoundEventsHook(html, soundEvents);

  if (!/<\/html>\s*$/i.test(html)) {
    html = `${html}\n</html>`;
  }

  return html;
}

function ensureSoundEventsHook(html: string, soundEvents: SoundEvent[]): string {
  const serialized = JSON.stringify(soundEvents)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const hook = `<script>window.SOUND_EVENTS = ${serialized};</script>`;

  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${hook}</body>`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, `<body>${hook}</body></html>`);
  return `${html}${hook}`;
}

function ensureHeadMetadata(html: string, input: Partial<SceneHtmlGenerationInput>): string {
  const width = input.isShort ? 1080 : 1920;
  const height = input.isShort ? 1920 : 1080;
  // Reset body/html so flex-shrink never collapses the canvas before JS scaling runs, and inline offline fonts + matte Canvas 2D core.
  const injectFonts = html.includes('id="mk-fonts"') ? '' : `<style id="mk-fonts">${CANVAS_FONTS_CSS}</style>`;
  const injectCore = html.includes('id="mk-canvas-core"') ? '' : `<script id="mk-canvas-core">${CANVAS_CORE_JS}</script>`;
  const metadata = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100vw;height:100vh;overflow:hidden;background:#06080d;display:block!important;flex-shrink:0!important;}body{min-width:${width}px;min-height:${height}px;position:relative;}#app{position:absolute;left:50%;top:50%;margin-left:-${width / 2}px;margin-top:-${height / 2}px;width:${width}px;height:${height}px;overflow:hidden;}</style>${injectFonts}${injectCore}`;

  if (/<head[\s\S]*?>/i.test(html)) {
    return html.replace(/<head[\s\S]*?>/i, match => `${match}${metadata}`);
  }

  return html.replace(/<html[\s\S]*?>/i, match => `${match}<head>${metadata}</head>`);
}

/**
 * Injects a script that patches common AI-generation bugs that cause
 * clipping / letterboxing / missing center canvas:
 *
 * 1. Any inline `resize()` that used `Math.min` for scaling is overridden so
 *    the canvas always COVERS (fills) the screen rather than fitting inside it.
 *
 * 2. If the AI placed `display:flex; justify-content:center; align-items:center`
 *    on body/html, those are stripped so the container never gets flex-shrunk
 *    before the JS `scale()` transform is applied.
 *
 * 3. Any #app (or the first full-viewport-sized child) is forced to use
 *    absolute centering via negative margins so the scale() origin is correct.
 *
 * 4. Any un-dimensioned <canvas> elements without explicit width/height attributes
 *    are given proper resolution matching their container or viewport.
 */
function ensureFullscreenFix(html: string, input: Partial<SceneHtmlGenerationInput>): string {
  const width = input.isShort ? 1080 : 1920;
  const height = input.isShort ? 1920 : 1080;

  const fixScript = `<script>
(function() {
  // ── 1. Patch Math.min → Math.max in all resize-scale calls ──────────────
  // We override window.renderFrame AFTER the page scripts have run so the
  // scale value is always computed with cover semantics.
  var _origResize;
  function _patchedResize() {
    var app = document.getElementById('app') ||
              document.querySelector('[id$="-app"]') ||
              document.querySelector('body > div:first-child');
    if (!app) return;
    var W = ${width}, H = ${height};
    var scale = Math.max(window.innerWidth / W, window.innerHeight / H);
    app.style.transform = 'scale(' + scale + ')';
    app.style.transformOrigin = 'center center';
    // Guarantee absolute centering so transform-origin is correct
    if (getComputedStyle(app).position !== 'absolute') {
      app.style.position = 'absolute';
    }
    app.style.left = '50%';
    app.style.top  = '50%';
    app.style.marginLeft = (-W / 2) + 'px';
    app.style.marginTop  = (-H / 2) + 'px';
    app.style.width  = W + 'px';
    app.style.height = H + 'px';

    // Ensure any internal <canvas> elements without explicit dimensions receive resolution
    var canvases = document.querySelectorAll('canvas');
    canvases.forEach(function(c) {
      if (!c.getAttribute('width') || c.width === 300) {
        c.width = c.clientWidth || W;
      }
      if (!c.getAttribute('height') || c.height === 150) {
        c.height = c.clientHeight || H;
      }
    });
  }

  // ── 2. Strip flex-centering from body that shrinks the canvas ───────────
  function _stripBodyFlex() {
    [document.documentElement, document.body].forEach(function(el) {
      if (!el) return;
      var s = el.style;
      if (s.display === 'flex' || getComputedStyle(el).display === 'flex') {
        s.display = 'block';
      }
    });
  }

  // ── 3. Apply on load and resize ─────────────────────────────────────────
  window.addEventListener('resize', _patchedResize);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function() {
      _stripBodyFlex();
      _patchedResize();
    });
  } else {
    _stripBodyFlex();
    _patchedResize();
  }
  // Re-apply a second time after a tick to catch any late JS mutations
  setTimeout(function() { _stripBodyFlex(); _patchedResize(); }, 0);
  setTimeout(function() { _patchedResize(); }, 100);
})();
</script>`;

  // Inject right before </head> if possible, else before </body>
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${fixScript}</head>`);
  }
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${fixScript}</body>`);
  }
  return html;
}

function ensureRenderFrameHook(html: string, duration?: number): string {
  const sceneDuration = duration ?? 30;
  const hook = `<script>
(function(){
  const originalRenderFrame = typeof window.renderFrame === "function" ? window.renderFrame.bind(window) : null;
  const totalDuration = ${sceneDuration};
  window.renderFrame = function(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const ms = s * 1000;
    if (typeof originalRenderFrame === "function") {
      try {
        originalRenderFrame(s);
      } catch (err) {
        window.__RENDER_ERRORS = window.__RENDER_ERRORS || [];
        window.__RENDER_ERRORS.push(err && err.message ? err.message : String(err));
        console.error("AI renderFrame error:", err);
      }
    }
    if (document.getAnimations) {
      document.getAnimations().forEach(function(animation) {
        try {
          animation.pause();
          animation.currentTime = ms;
        } catch (_) {}
      });
    }
    document.documentElement.style.setProperty("--scene-time", String(s));
    document.documentElement.style.setProperty("--scene-progress", String(totalDuration > 0 ? Math.min(1, s / totalDuration) : 0));
  };
})();
</script>`;

  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${hook}</body>`);
  }

  return html.replace(/<\/html>/i, `<body>${hook}</body></html>`);
}

export default SceneHtmlGenerationService;
