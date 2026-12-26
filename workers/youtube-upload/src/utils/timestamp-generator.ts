/**
 * Timestamp Generator Utility
 * Generates YouTube chapter timestamps from scene data
 */

/**
 * Format seconds to YouTube timestamp format (MM:SS or HH:MM:SS)
 * @param seconds Total seconds
 * @returns Formatted timestamp string
 */
export function formatTimestamp(seconds: number): string {
    const totalSeconds = Math.floor(seconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;

    if (hours > 0) {
        return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Generate YouTube chapter timestamps from scene titles and durations
 * @param sceneTitles Array of chapter/scene titles
 * @param sceneDurations Array of scene durations in seconds (actual from assembly)
 * @param options Optional configuration
 * @param options.introTitle Title for intro section (if intro exists)
 * @param options.introDuration Duration of intro in seconds (default: 8)
 * @param options.outroTitle Title for outro section (if outro exists)
 * @param options.outroDuration Duration of outro in seconds (default: 8)
 * @returns Formatted timestamp string for YouTube description
 */
export function generateTimestamps(
    sceneTitles: string[],
    sceneDurations: number[],
    options?: {
        introTitle?: string;
        introDuration?: number;
        outroTitle?: string;
        outroDuration?: number;
    }
): string {
    if (sceneTitles.length === 0 || sceneDurations.length === 0) {
        return '';
    }

    if (sceneTitles.length !== sceneDurations.length) {
        console.warn(`Warning: sceneTitles (${sceneTitles.length}) and sceneDurations (${sceneDurations.length}) length mismatch`);
        // Use minimum length to avoid errors
        const minLength = Math.min(sceneTitles.length, sceneDurations.length);
        sceneTitles = sceneTitles.slice(0, minLength);
        sceneDurations = sceneDurations.slice(0, minLength);
    }

    const hasIntro = Boolean(options?.introTitle && options?.introDuration && options.introDuration > 0);
    const hasOutro = Boolean(options?.outroTitle && options?.outroDuration && options.outroDuration > 0);
    const minLen = Math.min(sceneTitles.length, sceneDurations.length);

    // Build raw chapters, then enforce YouTube rules: starts at 0:00, >= 10s each, >= 3 total.
    const raw: Array<{ start: number; duration: number; title: string }> = [];
    let cursor = 0;

    if (hasIntro) {
        const dur = options!.introDuration!;
        raw.push({ start: cursor, duration: dur, title: options!.introTitle! });
        cursor += dur;
    }

    for (let i = 0; i < minLen; i++) {
        const dur = Math.max(0, Number(sceneDurations[i]) || 0);
        raw.push({ start: cursor, duration: dur, title: sceneTitles[i] });
        cursor += dur;
    }

    if (hasOutro) {
        raw.push({ start: cursor, duration: options!.outroDuration!, title: options!.outroTitle! });
    }

    // Merge chapters shorter than 10s into the preceding chapter (or next if index 0).
    const chapters: Array<{ start: number; duration: number; title: string }> = [];
    for (const ch of raw) {
        if (ch.duration < 10 && chapters.length > 0) {
            chapters[chapters.length - 1].duration += ch.duration;
        } else {
            chapters.push({ ...ch });
        }
    }
    if (chapters.length > 1 && chapters[0].duration < 10) {
        chapters[1].start = 0;
        chapters[1].duration += chapters[0].duration;
        chapters.shift();
    }

    if (chapters.length < 3) {
        console.warn('Need at least 3 chapters (>= 10s each) for YouTube timestamps');
        return '';
    }

    chapters[0].start = 0;
    return chapters.map(ch => `${formatTimestamp(ch.start)} - ${ch.title}`).join('\n');
}

/**
 * Validate if timestamp generation is viable
 * @param sceneTitles Scene titles array
 * @param sceneDurations Scene durations array
 * @param hasIntro Whether video has intro
 * @param hasOutro Whether video has outro
 * @returns true if can generate valid timestamps
 */
export function canGenerateTimestamps(
    sceneTitles: string[],
    sceneDurations: number[],
    hasIntro: boolean = false,
    hasOutro: boolean = false
): boolean {
    // Need at least 3 total chapters (scenes + intro + outro)
    const totalChapters = sceneTitles.length + (hasIntro ? 1 : 0) + (hasOutro ? 1 : 0);

    if (totalChapters < 3) {
        return false;
    }

    if (sceneDurations.length < sceneTitles.length) {
        return false;
    }

    // Check if any duration is too short (< 10 seconds per YouTube requirement)
    const hasTooShortScene = sceneDurations.some(d => d < 10);
    if (hasTooShortScene) {
        console.warn('Some scenes are < 10 seconds, which may not meet YouTube chapter requirements');
        // Still allow, YouTube will just warn
    }

    return true;
}
