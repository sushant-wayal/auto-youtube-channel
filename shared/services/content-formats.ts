/**
 * Shared content format registry, queue item helpers, 3-bucket balancing,
 * and research-grounding types for the automated YouTube pipeline.
 *
 * NOTE: Keep synced with website/lib/pipeline/content-formats.ts
 * (Vercel deploys website/ independently and cannot import from ../shared).
 */

export type SpecialFormat =
    | 'postmortem'
    | 'origin_story'
    | 'field_notes'
    | 'viewer_mailbag';

export type VideoFormat = 'standalone' | SpecialFormat;

export type ContentBucket = 'standalone' | 'series' | 'format';

export const SPECIAL_FORMATS: readonly SpecialFormat[] = [
    'postmortem',
    'origin_story',
    'field_notes',
    'viewer_mailbag',
] as const;

export const CONTENT_BUCKETS: readonly ContentBucket[] = [
    'standalone',
    'series',
    'format',
] as const;

/** 2-week cooldown to prevent repeating the same research source across videos. */
export const RESEARCH_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;

export interface EvidenceSource {
    url: string;
    title: string;
    sourceType: 'postmortem' | 'rfc' | 'docs' | 'hn' | 'reddit' | 'paper' | 'comment' | 'blog';
    excerpt: string;
    publishedAt?: string;
    author?: string;
    comments?: string[];
}

export interface QueueIdeaItem {
    topic: string;
    contentType?: ContentBucket;
    isSeries?: boolean;
    format?: VideoFormat;
    curiosityAngle?: string;
    suggestedAngles?: string[];
    reasoning?: string;
    sourceUrls?: string[];
    evidenceDossier?: EvidenceSource[];
    researchKeys?: string[];
    creatorNotes?: string;
    seriesContext?: {
        seriesId: string;
        seriesTitle: string;
        learningGoal?: string;
        episodeId: string;
        topic: string;
        learningObjective?: string;
    };
}

export interface FormatDefinition {
    id: VideoFormat;
    label: string;
    badge: string;
    sceneTheme: 'dark' | 'light' | 'auto';
    accentColor: string;
    /** Subtle F5-TTS long-form cadence override (undefined = use F5_SPEED_LONGFORM env). */
    speedLong?: number;
    sceneCountMin: number;
    sceneCountMax: number;
    targetMinutes: string;
    minWords: number;
    targetWords: string;
    scriptDirective: string;
    visualDirective: string;
    thumbnail: {
        mode: 'dark' | 'light' | 'archival';
        accentHex: string;
        secondaryHex: string;
        showTag: string;
        preferredArchetype: 'code_terminal_bug' | 'split_comparison' | 'metric_showdown' | 'cinematic_focal_hero';
        guidance: string;
    };
}

export const FORMAT_REGISTRY: Record<VideoFormat, FormatDefinition> = {
    standalone: {
        id: 'standalone',
        label: 'Standalone Deep Dive',
        badge: 'DEEP DIVE',
        sceneTheme: 'dark',
        accentColor: '#6366F1',
        speedLong: undefined,
        sceneCountMin: 6,
        sceneCountMax: 9,
        targetMinutes: '7-10 minutes',
        minWords: 1100,
        targetWords: '1,150-1,400',
        scriptDirective: '',
        visualDirective: '',
        thumbnail: {
            mode: 'dark',
            accentHex: '#00F0FF',
            secondaryHex: '#FF2A6D',
            showTag: '',
            preferredArchetype: 'cinematic_focal_hero',
            guidance: '',
        },
    },
    postmortem: {
        id: 'postmortem',
        label: 'Incident Autopsy',
        badge: 'AUTOPSY',
        sceneTheme: 'dark',
        accentColor: '#F59E0B',
        speedLong: 1.13,
        sceneCountMin: 7,
        sceneCountMax: 9,
        targetMinutes: '8-11 minutes',
        minWords: 1150,
        targetWords: '1,250-1,600',
        scriptDirective: `SHOW FORMAT: INCIDENT AUTOPSY (forensic documentary — like Mayday / Air Crash Investigation for engineering).
- Ground EVERY timestamp, system name, blast radius, and root cause strictly in the supplied EVIDENCE DOSSIER. Never invent outage minutes, revenue losses, or log lines.
- Arc: (1) Cold open at the exact breaking symptom/timestamp, (2) Brief stakes & promise of the failure chain, (3) System context before T-0, (4) The trigger & misleading early signals, (5) Why the first mitigation failed or delayed recovery, (6) Exact root-cause mechanism, (7) Recovery & lasting engineering guardrail.
- Voice: calm, precise forensic investigator reviewing the public incident report and community debate ("According to the report...", "Engineers on Hacker News flagged..."). NEVER pretend you personally witnessed or debugged the outage.
- Shorts angle: compact outage timeline / single fatal mistake micro-story looping back to the breaking moment.`,
        visualDirective: `SHOW VISUAL IDENTITY — INCIDENT AUTOPSY:
- Mood: dark forensic slate (#0B1018 to #121822) with crisp amber (#F59E0B) warnings and restrained crimson (#EF4444) fault markers; zero neon glow haze.
- Recurring visual grammar: a persistent horizontal or top incident timeline/clock advancing through real timestamps, signal/propagation flow diagrams, fault isolation paths, and clean monospace log/event strips when supported by the narration.
- Use matte high-contrast typography and calm, deliberate forensic motion (tracing failure paths, pausing briefly on the trigger node).`,
        thumbnail: {
            mode: 'dark',
            accentHex: '#F59E0B',
            secondaryHex: '#EF4444',
            showTag: 'AUTOPSY',
            preferredArchetype: 'code_terminal_bug',
            guidance: 'Forensic incident autopsy feel: amber/red fault alert, high-contrast incident stakes, clean dark slate background. Include a real system name or outage cue if supported by the script.',
        },
    },
    origin_story: {
        id: 'origin_story',
        label: 'Origin Story',
        badge: 'ORIGIN',
        sceneTheme: 'light',
        accentColor: '#B45309',
        speedLong: 1.08,
        sceneCountMin: 8,
        sceneCountMax: 10,
        targetMinutes: '9-13 minutes',
        minWords: 1250,
        targetWords: '1,350-1,800',
        scriptDirective: `SHOW FORMAT: ORIGIN STORY (archival mini-documentary — like Vox / Computerphile history).
- Ground EVERY year, author, RFC/spec, rival option, and historical quote strictly in the supplied EVIDENCE DOSSIER. If a date or motive is debated or uncertain, say so plainly.
- Arc: (1) Cold open on the strange quirk or design choice people still hit today, (2) Promise: how a real historical constraint locked us into it, (3) Jump back to the era & problem space, (4) The competing ideas / early prototypes, (5) The fateful decision or shortcut that won, (6) Unexpected ripple effects across modern systems, (7) Why it still survives (and what finally replaces or wraps it).
- Voice: curious documentary historian explaining trade-offs sympathetically — judge decisions by the constraints of their era, not hindsight snark. NEVER invent fake historical quotes or first-person anecdotes.`,
        visualDirective: `SHOW VISUAL IDENTITY — ORIGIN STORY (LIGHT ARCHIVAL EDITORIAL):
- Mood: WARM EDITORIAL LIGHT canvas — aged paper/parchment base (#F5F0E6 to #EDE4D3), deep espresso ink (#1F1A17), muted slate (#57534E), archival ochre/rust (#B45309) and forest teal (#0F766E) accents. Do NOT use a dark cyber background!
- Recurring visual grammar: drafting-table blueprint lines, horizontal era timelines with year ticks, subtle paper-grain feel (no heavy noise), clean architectural evolution sketches transforming smoothly across eras.
- Crisp matte editorial typography, generous warm negative space, unhurried documentary camera pans.`,
        thumbnail: {
            mode: 'archival',
            accentHex: '#B45309',
            secondaryHex: '#1F1A17',
            showTag: 'ORIGIN',
            preferredArchetype: 'cinematic_focal_hero',
            guidance: 'Warm archival paper/cream editorial thumbnail contrasting with dark tech thumbnails! Deep ink typography, ochre/rust accent, historical blueprint or era feel.',
        },
    },
    field_notes: {
        id: 'field_notes',
        label: 'Field Notes',
        badge: 'FIELD NOTES',
        sceneTheme: 'dark',
        accentColor: '#06B6D4',
        speedLong: 1.2,
        sceneCountMin: 4,
        sceneCountMax: 6,
        targetMinutes: '4-6 minutes',
        minWords: 750,
        targetWords: '800-1,100',
        scriptDirective: `SHOW FORMAT: FIELD NOTES (crisp weekly engineering dispatch — 3 real stories from the EVIDENCE DOSSIER).
- Cover EXACTLY the 3 real stories supplied in the EVIDENCE DOSSIER. Never invent extra news items, release versions, or reactions.
- Arc: (1) Tight 1-line cold open teasing the sharpest tension across the 3 stories (scene-1 covers intro + Story 1 or dedicated crisp Story 1 after a 1-sentence lead-in — voice starts immediately!), (2) Story 1: what happened + why engineers are debating it + the catch, (3) Story 2: same crisp rhythm with distinct angle, (4) Story 3: same crisp rhythm, (5) Short wrap-up: the single thread or thing worth watching next.
- Voice: brisk, skeptical newsroom editor reading actual primary links and community threads ("The thread on Hacker News split straight down the middle...", "Critics pointed out..."). NEVER fabricate personal testing or fake first-person reactions.
- Keep narration tight and punchy with zero filler transitions. Shorts angle: pull the 2 sharpest single stories as standalone 20-28s dispatches.`,
        visualDirective: `SHOW VISUAL IDENTITY — FIELD NOTES (EDITORIAL BROADCAST DISPATCH):
- Mood: crisp deep-charcoal editorial (#0F1419) with clean paper-white (#F4F4F5) typography, sharp cyan (#06B6D4) section rules, and distinct color-coded chapter markers per story (cyan #06B6D4, coral #F97316, lime #84CC16).
- Recurring visual grammar: magazine masthead rules, thin hairline dividers, bold story index numerals (01 / 02 / 03) integrated cleanly onto the canvas (no boxed DOM cards!), rapid kinetic wipe/slide transitions between visual diagrams.
- High-energy editorial broadcast feel while staying matte and razor-sharp.`,
        thumbnail: {
            mode: 'dark',
            accentHex: '#06B6D4',
            secondaryHex: '#F97316',
            showTag: 'FIELD NOTES',
            preferredArchetype: 'split_comparison',
            guidance: 'Modern magazine dispatch feel: sharp cyan + white typography, crisp editorial layout highlighting the sharpest story or tension from this week.',
        },
    },
    viewer_mailbag: {
        id: 'viewer_mailbag',
        label: 'Viewer Mailbag',
        badge: 'MAILBAG',
        sceneTheme: 'light',
        accentColor: '#059669',
        speedLong: 1.14,
        sceneCountMin: 5,
        sceneCountMax: 7,
        targetMinutes: '5-7 minutes',
        minWords: 850,
        targetWords: '900-1,250',
        scriptDirective: `SHOW FORMAT: VIEWER MAILBAG ("You Asked, We Checked" — answering a real viewer comment/critique/correction from the channel).
- Open directly by reading or paraphrasing the REAL viewer comment from the EVIDENCE DOSSIER and crediting the viewer's handle accurately (never alter the meaning or invent a different commenter!).
- Arc: (1) Cold open with the sharp question or pushback from the viewer, (2) Promise: let's check what the primary docs/evidence actually say, (3) Break down the intuitive assumption behind the question, (4) Test it against the supplied primary sources (concede plainly if the viewer caught a real flaw or nuance in a previous video!), (5) Practical takeaway / edge cases, (6) Closing rule of thumb + genuine invitation for the next tough question or correction.
- Voice: humble, transparent researcher checking the receipts in public. NEVER get defensive, never invent fake anecdotes, and never fabricate facts outside the EVIDENCE DOSSIER.`,
        visualDirective: `SHOW VISUAL IDENTITY — VIEWER MAILBAG (CLEAN LIGHT STUDIO):
- Mood: bright clean studio canvas (#F8FAFC to #EEF2F6) with charcoal ink (#0F172A), emerald (#059669) verified/check accents, and soft slate (#64748B) quote styling.
- Recurring visual grammar: stylized quote/callout line (canvas-drawn, NOT heavy DOM cards) introducing the viewer's question on open, evolving into side-by-side "Assumption vs Evidence" diagrams and clean check/nuance indicators.
- Approachable, bright, editorial contrast compared to dark technical videos.`,
        thumbnail: {
            mode: 'light',
            accentHex: '#059669',
            secondaryHex: '#0F172A',
            showTag: 'MAILBAG',
            preferredArchetype: 'split_comparison',
            guidance: 'Clean bright light-background thumbnail (#F8FAFC) with bold dark ink and emerald accent, evoking a sharp viewer question answered with real evidence.',
        },
    },
};

export function isSpecialFormat(format?: string | null): format is SpecialFormat {
    return typeof format === 'string' && (SPECIAL_FORMATS as readonly string[]).includes(format);
}

export function normalizeVideoFormat(format?: string | null): VideoFormat {
    return isSpecialFormat(format) ? format : 'standalone';
}

export function getFormatDefinition(format?: string | null): FormatDefinition {
    return FORMAT_REGISTRY[normalizeVideoFormat(format)];
}

/** Normalize a URL or identifier into a canonical 14-day cooldown dedupe key. */
export function canonicalizeResearchKey(input: string): string {
    const trimmed = (input || '').trim();
    if (!trimmed) return '';
    if (/^(url|hn|reddit|comment|entity):/i.test(trimmed)) {
        const idx = trimmed.indexOf(':');
        return `${trimmed.slice(0, idx).toLowerCase()}:${trimmed.slice(idx + 1).trim().toLowerCase()}`;
    }
    try {
        const u = new URL(trimmed);
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        const noiseParams = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'ref', 'source', 'fbclid', 'gclid', 'si']);
        const kept = new URLSearchParams();
        for (const [k, v] of u.searchParams.entries()) {
            if (!noiseParams.has(k.toLowerCase())) kept.append(k, v);
        }
        kept.sort();
        const qs = kept.toString();
        const pathname = u.pathname.replace(/\/+$/, '').toLowerCase() || '';
        return `url:${host}${pathname}${qs ? `?${qs}` : ''}`;
    } catch {
        const slug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
        return slug ? `entity:${slug}` : '';
    }
}

/** Parse a Redis video:ideas entry (supports legacy plain strings, legacy series JSON, and structured QueueIdeaItem). */
export function parseQueueIdeaItem(raw: string): QueueIdeaItem {
    if (!raw || typeof raw !== 'string') return { topic: '' };
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            const topic = typeof parsed.topic === 'string'
                ? parsed.topic
                : typeof parsed.idea === 'string'
                    ? parsed.idea
                    : '';
            if (topic) {
                const format = normalizeVideoFormat(parsed.format);
                const hasSeries = Boolean(parsed.isSeries || parsed.seriesContext);
                const contentType: ContentBucket =
                    parsed.contentType === 'series' || parsed.contentType === 'format' || parsed.contentType === 'standalone'
                        ? parsed.contentType
                        : hasSeries
                            ? 'series'
                            : isSpecialFormat(parsed.format)
                                ? 'format'
                                : 'standalone';
                return {
                    topic,
                    contentType,
                    isSeries: hasSeries,
                    format,
                    curiosityAngle: typeof parsed.curiosityAngle === 'string' ? parsed.curiosityAngle : undefined,
                    suggestedAngles: Array.isArray(parsed.suggestedAngles) ? parsed.suggestedAngles.filter((s: unknown) => typeof s === 'string') : undefined,
                    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : undefined,
                    sourceUrls: Array.isArray(parsed.sourceUrls) ? parsed.sourceUrls.filter((s: unknown) => typeof s === 'string') : undefined,
                    evidenceDossier: Array.isArray(parsed.evidenceDossier) ? parsed.evidenceDossier as EvidenceSource[] : undefined,
                    researchKeys: Array.isArray(parsed.researchKeys) ? parsed.researchKeys.filter((s: unknown) => typeof s === 'string') : undefined,
                    creatorNotes: typeof parsed.creatorNotes === 'string' && parsed.creatorNotes.trim() ? parsed.creatorNotes.trim() : undefined,
                    seriesContext: parsed.seriesContext,
                };
            }
        }
    } catch {
        // Plain text legacy idea string.
    }
    return { topic: raw, contentType: 'standalone', format: 'standalone' };
}

export function classifyQueueBucket(item: QueueIdeaItem): ContentBucket {
    if (item.contentType === 'series' || item.isSeries || item.seriesContext) return 'series';
    if (item.contentType === 'format' || isSpecialFormat(item.format)) return 'format';
    return 'standalone';
}

/** Pick the next eligible bucket with the lowest rolling count to maintain approx equal distribution. */
export function pickNextBalancedBucket(
    counts: Record<ContentBucket, number>,
    eligible: ContentBucket[],
    lastBucket?: ContentBucket | null,
): ContentBucket | null {
    if (eligible.length === 0) return null;
    const priorityOrder: Record<ContentBucket, number> = {
        format: 0,
        series: 1,
        standalone: 2,
    };
    return [...eligible].sort((a, b) => {
        const diff = (counts[a] || 0) - (counts[b] || 0);
        if (diff !== 0) return diff;
        if (lastBucket) {
            const aIsLast = a === lastBucket ? 1 : 0;
            const bIsLast = b === lastBucket ? 1 : 0;
            if (aIsLast !== bIsLast) return aIsLast - bIsLast;
        }
        return priorityOrder[a] - priorityOrder[b];
    })[0];
}

/** Format fetched primary-source evidence cleanly for script draft & critique prompts. */
export function formatEvidenceDossierForPrompt(sources?: EvidenceSource[], maxChars: number = 6000): string {
    if (!Array.isArray(sources) || sources.length === 0) return '';
    const parts: string[] = [];
    let used = 0;
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src || (!src.excerpt?.trim() && (!src.comments || src.comments.length === 0))) continue;
        const header = [
            `SOURCE ${i + 1} [${src.sourceType.toUpperCase()}]: ${src.title || 'Untitled'}`,
            src.url ? `URL: ${src.url}` : '',
            src.author ? `Author/Handle: ${src.author}` : '',
            src.publishedAt ? `Date: ${src.publishedAt}` : '',
        ].filter(Boolean).join('\n');
        const commentsBlock = src.comments?.length
            ? `\nCommunity discussion / competing takes:\n${src.comments.slice(0, 5).map(c => `- ${c.slice(0, 320)}`).join('\n')}`
            : '';
        const block = `${header}\nExcerpt: ${(src.excerpt || '').slice(0, 1400)}${commentsBlock}`;
        if (used + block.length > maxChars && parts.length > 0) break;
        parts.push(block.slice(0, Math.max(0, maxChars - used)));
        used += block.length;
    }
    return parts.join('\n\n---\n\n');
}

/** Compact dossier payload for GitHub Actions SCRIPT_DATA env passing. */
export function compactEvidenceDossier(sources?: EvidenceSource[], maxSources = 4, maxExcerptChars = 650): EvidenceSource[] | undefined {
    if (!Array.isArray(sources) || sources.length === 0) return undefined;
    return sources.slice(0, maxSources).map(s => ({
        url: s.url,
        title: (s.title || '').slice(0, 140),
        sourceType: s.sourceType,
        excerpt: (s.excerpt || '').slice(0, maxExcerptChars),
        ...(s.publishedAt ? { publishedAt: s.publishedAt } : {}),
        ...(s.author ? { author: s.author.slice(0, 80) } : {}),
        ...(s.comments?.length ? { comments: s.comments.slice(0, 3).map(c => c.slice(0, 220)) } : {}),
    }));
}

/** Build a clean Sources block appended to YouTube video descriptions. */
export function buildSourcesDescriptionBlock(
    sources?: Array<{ url?: string; title?: string }>,
    sourceUrls?: string[],
): string {
    const seen = new Set<string>();
    const lines: string[] = [];
    const pushLink = (url?: string, title?: string) => {
        if (!url || !/^https?:\/\//i.test(url)) return;
        const key = canonicalizeResearchKey(url);
        if (!key || seen.has(key)) return;
        seen.add(key);
        const label = title?.trim() ? `${title.trim().slice(0, 75)}: ${url}` : url;
        lines.push(`- ${label}`);
    };
    if (Array.isArray(sources)) {
        for (const s of sources) pushLink(s?.url, s?.title);
    }
    if (Array.isArray(sourceUrls)) {
        for (const u of sourceUrls) pushLink(u);
    }
    if (lines.length === 0) return '';
    return `Sources & Further Reading:\n${lines.slice(0, 6).join('\n')}`;
}
