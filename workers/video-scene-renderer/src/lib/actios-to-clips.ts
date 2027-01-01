import path from "path";
import fs from "fs";
import Redis from "ioredis";

import { SceneHtmlRenderer } from "./scene-rendring/action-flow-to-html";
import { HtmlToVideoService } from "./scene-rendring/htmlToVideoService";
import { acquireSceneHtmlTicket } from "./scene-html-ticket-queue";
import { ActionIR, SceneIR } from "../types";
import CloudinaryService from '../../../../shared/services/cloudinary-service';
import type { WordTiming } from '../../../../shared/services/scene-timings-store';
import type { SoundEvent } from '../../../../workers/video-assembler/src/lib/assests/sfx-mixer';
import type { VideoFormat } from '../../../../shared/services/content-formats';
import {
  buildVisualLessonsText,
  extractSceneIssueTags,
  loadSceneFeedbackEvents,
  parseCritiqueMinScore,
  recordSceneFeedbackEvent,
  sanitizeErrorSignature,
} from '../../../../shared/services/feedback-loop';

export const SCENE_AUDIO_PAD_SECONDS = 0.05;

export interface SceneRenderProgressEvent {
  type:
    | 'scene_cached'
    | 'scene_start'
    | 'ticket_wait'
    | 'ai_html'
    | 'render_prep'
    | 'frames'
    | 'encode'
    | 'upload'
    | 'scene_done'
    | 'scene_failed';
  sceneIndex: number;
  totalScenes: number;
  sceneId: string;
  frame?: number;
  totalFrames?: number;
  encodeRatio?: number;
  uploadRatio?: number;
  url?: string;
  timing?: number;
  animationStopTime?: number;
  soundEvents?: SoundEvent[];
  fromCheckpoint?: boolean;
  error?: string;
}

/**
 * Inject a deterministic, frame-accurate word-by-word caption overlay for 9:16 Shorts.
 * Attached inside #app at bottom 20% (y ~1420-1536) clear of Shorts UI chrome & right buttons.
 */
export function injectShortsCaptionsOverlay(html: string, wordTimings?: WordTiming[]): string {
  if (!Array.isArray(wordTimings) || wordTimings.length === 0) return html;
  const clean = wordTimings
    .filter(
      (w) =>
        w &&
        typeof w.word === "string" &&
        w.word.trim().length > 0 &&
        Number.isFinite(w.start) &&
        Number.isFinite(w.end) &&
        w.start >= 0 &&
        w.end >= w.start,
    )
    .map((w) => ({ word: w.word.trim(), start: w.start, end: w.end }));
  if (clean.length === 0) return html;

  const serialized = JSON.stringify(clean)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

  const overlay = `<script id="mk-shorts-captions-script">
(function(){
  if (document.getElementById("mk-shorts-captions")) return;
  var words = ${serialized};
  var chunks = [];
  var cur = [];
  for (var i = 0; i < words.length; i++) {
    cur.push(words[i]);
    var next = words[i + 1];
    var endsClause = /[.!?;:,]["')\\]]*$/.test(words[i].word);
    var pause = next ? (next.start - words[i].end) >= 0.3 : false;
    if (!next || cur.length >= 4 || endsClause || pause) {
      chunks.push({ start: cur[0].start, end: cur[cur.length - 1].end, words: cur });
      cur = [];
    }
  }
  var root = document.getElementById("app") || document.body;
  var box = document.createElement("div");
  box.id = "mk-shorts-captions";
  box.style.cssText = "position:absolute;left:50%;bottom:384px;transform:translateX(-50%);width:840px;text-align:center;pointer-events:none;z-index:9999;font-family:'Inter','Segoe UI',system-ui,sans-serif;font-weight:700;font-size:52px;line-height:1.18;letter-spacing:-0.5px;";
  var pill = document.createElement("span");
  pill.style.cssText = "display:inline-block;padding:12px 24px;border-radius:14px;background:rgba(6,8,13,0.78);color:#f8fafc;max-width:100%;word-wrap:break-word;";
  box.appendChild(pill);
  root.appendChild(box);

  function renderCaptions(sec) {
    var t = Math.max(0, Number(sec) || 0);
    var active = null;
    for (var c = 0; c < chunks.length; c++) {
      var ch = chunks[c];
      var nextStart = c + 1 < chunks.length ? chunks[c + 1].start : ch.end + 0.6;
      if (t >= ch.start - 0.04 && t < Math.min(ch.end + 0.45, nextStart)) {
        active = ch;
        break;
      }
    }
    if (!active) {
      box.style.visibility = "hidden";
      return;
    }
    box.style.visibility = "visible";
    while (pill.firstChild) pill.removeChild(pill.firstChild);
    for (var w = 0; w < active.words.length; w++) {
      if (w > 0) pill.appendChild(document.createTextNode(" "));
      var sp = document.createElement("span");
      var item = active.words[w];
      var isNow = t >= item.start - 0.03 && t <= item.end + 0.06;
      sp.textContent = item.word;
      sp.style.color = isNow ? "#facc15" : "#f8fafc";
      pill.appendChild(sp);
    }
  }

  var prevRender = typeof window.renderFrame === "function" ? window.renderFrame.bind(window) : null;
  window.renderFrame = function(sec) {
    if (prevRender) prevRender(sec);
    renderCaptions(sec);
  };
  renderCaptions(0);
})();
</script>`;

  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${overlay}</body>`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, `${overlay}</html>`);
  return `${html}${overlay}`;
}

export function isTransientSceneStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function isDailyQuotaError(status: number, bodyText: string): boolean {
  if (status !== 429) return false;
  const lower = (bodyText || "").toLowerCase();
  return (
    lower.includes("daily_quota_exhausted") ||
    lower.includes("generaterequestsperday") ||
    lower.includes("perday") ||
    lower.includes("requests per day")
  );
}

const SCENE_HTML_CACHE_TTL_SEC = 60 * 60 * 24 * 7;

export function sceneHtmlCacheKey(jobId: string, sceneId: string): string {
  return `pipeline:html:v1:${jobId}:${sceneId}`;
}

export class ClipsRenderService {
  private htmlRenderer;
  private videoRenderer;
  private cloudinaryService;
  private scenes: SceneIR[];
  private jobId: string;
  private renderMethod: "code" | "ai";
  private isShort: boolean;
  private websiteDomain: string;
  private measuredDurations?: Array<number | null | undefined>;
  private wordTimingsByScene?: Array<WordTiming[] | undefined>;
  private skipSharedSceneList: boolean;
  private format?: VideoFormat;
  private onProgress?: (event: SceneRenderProgressEvent) => void | Promise<void>;

  constructor(
    scenes: SceneIR[],
    jobId: string,
    options?: {
      renderMethod?: "code" | "ai";
      isShort?: boolean;
      websiteDomain?: string;
      measuredDurations?: Array<number | null | undefined>;
      wordTimingsByScene?: Array<WordTiming[] | undefined>;
      skipSharedSceneList?: boolean;
      format?: VideoFormat;
      onProgress?: (event: SceneRenderProgressEvent) => void | Promise<void>;
    }
  ) {
    this.scenes = scenes;
    this.jobId = jobId;
    this.renderMethod = options?.renderMethod || "code";
    this.isShort = options?.isShort === true;
    this.websiteDomain = options?.websiteDomain || "http://localhost:3000";
    this.measuredDurations = options?.measuredDurations;
    this.wordTimingsByScene = options?.wordTimingsByScene;
    this.skipSharedSceneList = options?.skipSharedSceneList === true;
    this.format = options?.format;
    this.onProgress = options?.onProgress;
    this.cloudinaryService = CloudinaryService.getInstance();
    this.htmlRenderer = new SceneHtmlRenderer();
    this.videoRenderer = new HtmlToVideoService();
  }

  async renderScenes(
    width: number,
    height: number,
    fps: number,
    outputDir: string
  ): Promise<{ urls: string[]; timings: number[]; animationStopTimes: number[]; perSceneSoundEvents: SoundEvent[][] }> {

    fs.mkdirSync(outputDir, { recursive: true });

    const urls: string[] = [];
    const timings: number[] = [];
    const animationStopTimes: number[] = [];
    const perSceneSoundEvents: SoundEvent[][] = [];

    const redis = new Redis(process.env.REDIS_URL!);

    try {
      await this.pruneStaleSceneUrls(redis);

      for (let i = 0; i < this.scenes.length; i++) {
        const scene = this.scenes[i];
        // Version the cache and include the render mode. Older AI runs could
        // cache code-rendered fallback clips under the same key as AI output.
        const cacheKey = `render_cache:v2:${this.renderMethod}:${this.jobId}:${scene.id}`;

        const cached = await redis.hgetall(cacheKey);
        if (cached && cached.url && cached.timing && cached.animationStopTime) {
          console.error(`🎬 Skipping scene ${i + 1} of ${this.scenes.length} (already rendered).`);
          urls.push(cached.url);
          timings.push(Number(cached.timing));
          animationStopTimes.push(Number(cached.animationStopTime));
          // Restore sound events from cache (stored as JSON string)
          let cachedEvents: SoundEvent[] = [];
          try {
            cachedEvents = cached.soundEvents
              ? JSON.parse(cached.soundEvents)
              : [];
            perSceneSoundEvents.push(cachedEvents);
          } catch {
            perSceneSoundEvents.push([]);
          }
          await this.recordSceneUrl(redis, scene.id, cached.url);
          await this.onProgress?.({
            type: 'scene_cached',
            sceneIndex: i,
            totalScenes: this.scenes.length,
            sceneId: scene.id,
            url: cached.url,
            timing: Number(cached.timing),
            animationStopTime: Number(cached.animationStopTime),
            soundEvents: cachedEvents,
            fromCheckpoint: true,
          });
          continue;
        }

        console.error(`🎬 Rendering scene ${i + 1} of ${this.scenes.length}...`);
        await this.onProgress?.({
          type: 'scene_start',
          sceneIndex: i,
          totalScenes: this.scenes.length,
          sceneId: scene.id,
        });

        try {
          const resolvedTheme = scene.sceneTheme && scene.sceneTheme !== "auto"
            ? scene.sceneTheme
            : (i % 2 === 0 ? "light" : "dark");

          const measuredAudio = this.measuredDurations?.[i];
          const sceneDuration = (typeof measuredAudio === "number" && Number.isFinite(measuredAudio) && measuredAudio > 0)
            ? measuredAudio + SCENE_AUDIO_PAD_SECONDS
            : scene.baseDuration + (scene.holdDuration ?? 0);
          let duration = this.renderMethod === "ai" ? Math.min(sceneDuration, 120) : sceneDuration;
          let html: string;
          let animationStopTime: number;
          let plannedSoundEvents: SoundEvent[] | undefined;

          if (this.renderMethod === "ai") {
            const generated = await this.generateAiSceneHtml(scene, duration, i, redis);
            html = this.isShort
              ? injectShortsCaptionsOverlay(generated.html, this.wordTimingsByScene?.[i])
              : generated.html;
            animationStopTime = generated.animationStopTime;
            plannedSoundEvents = generated.soundEvents;
          } else {
            const rendered = this.htmlRenderer.render({
                duration: scene.baseDuration,
                actions: this.getSceneActions(scene, width, height, resolvedTheme),
                sceneTheme: resolvedTheme,
            }, height, width);
            html = rendered.html;
            animationStopTime = rendered.animationStopTime;
          }

          await this.onProgress?.({
            type: 'render_prep',
            sceneIndex: i,
            totalScenes: this.scenes.length,
            sceneId: scene.id,
          });

          const outPath = path.join(
            outputDir,
            `scene_${String(i).padStart(3, "0")}.mp4`
          );

          const renderRes = await this.videoRenderer.render({
            html,
            width: width,
            height: height,
            fps: fps,
            duration,
            output: outPath,
            soundEvents: plannedSoundEvents,
            onFrameProgress: (frame, totalFrames) => {
              void this.onProgress?.({
                type: 'frames',
                sceneIndex: i,
                totalScenes: this.scenes.length,
                sceneId: scene.id,
                frame,
                totalFrames,
              });
            },
            onEncodeProgress: (encodeRatio) => {
              void this.onProgress?.({
                type: 'encode',
                sceneIndex: i,
                totalScenes: this.scenes.length,
                sceneId: scene.id,
                encodeRatio,
              });
            },
          });

          const soundEvents = renderRes?.soundEvents || [];

          await this.onProgress?.({
            type: 'upload',
            sceneIndex: i,
            totalScenes: this.scenes.length,
            sceneId: scene.id,
            uploadRatio: 0,
          });

          const result = await this.cloudinaryService.uploadVideo(
            outPath,
            "scenes",
            `${this.jobId}_scene_${scene.id}`,
            (uploadedBytes, totalBytes) => {
              const uploadRatio = totalBytes > 0 ? Math.min(1, uploadedBytes / totalBytes) : 0;
              void this.onProgress?.({
                type: 'upload',
                sceneIndex: i,
                totalScenes: this.scenes.length,
                sceneId: scene.id,
                uploadRatio,
              });
            }
          );

          fs.unlinkSync(outPath);

          urls.push(result.secureUrl);
          timings.push(duration);
          animationStopTimes.push(animationStopTime);
          perSceneSoundEvents.push(soundEvents);

          await redis.hset(cacheKey, {
            url: result.secureUrl,
            timing: duration,
            animationStopTime: animationStopTime,
            soundEvents: JSON.stringify(soundEvents),
          });
          await redis.expire(cacheKey, 86400); // 1 day expiration for safety
          await this.recordSceneUrl(redis, scene.id, result.secureUrl);

          await this.onProgress?.({
            type: 'scene_done',
            sceneIndex: i,
            totalScenes: this.scenes.length,
            sceneId: scene.id,
            url: result.secureUrl,
            timing: duration,
            animationStopTime,
            soundEvents,
            fromCheckpoint: false,
          });
        } catch (sceneErr) {
          await this.onProgress?.({
            type: 'scene_failed',
            sceneIndex: i,
            totalScenes: this.scenes.length,
            sceneId: scene.id,
            error: sceneErr instanceof Error ? sceneErr.message : String(sceneErr),
          });
          throw sceneErr;
        }
      }

      fs.rmSync(outputDir, { recursive: true, force: true });

      // Cleanup redis keys since all scenes rendered successfully
      const pipeline = redis.multi();
      for (const scene of this.scenes) {
        pipeline.del(`render_cache:v2:${this.renderMethod}:${this.jobId}:${scene.id}`);
      }
      await pipeline.exec();
    } finally {
      await redis.quit();
    }

    return { urls, timings, animationStopTimes, perSceneSoundEvents };
  }

  private async pruneStaleSceneUrls(redis: Redis): Promise<void> {
    if (this.isShort || this.skipSharedSceneList) return;
    const key = 'pipeline:status:sceneUrls';
    const existing = await redis.lrange(key, 0, -1);
    const currentRunUrls = existing.filter(u => u.includes(this.jobId));
    if (currentRunUrls.length === existing.length) return;
    await redis.del(key);
    if (currentRunUrls.length > 0) {
      await redis.rpush(key, ...currentRunUrls);
      await redis.expire(key, 86400 * 7);
    }
  }

  private async recordSceneUrl(redis: Redis, sceneId: string, url: string): Promise<void> {
    if (this.isShort || this.skipSharedSceneList) return;
    const key = 'pipeline:status:sceneUrls';
    const existing = await redis.lrange(key, 0, -1);
    if (existing.includes(url)) {
      await redis.expire(key, 86400 * 7);
      return;
    }
    // Match exact public_id boundary so e.g. scene-1 does not match scene-10
    const marker = `${this.jobId}_scene_${sceneId}`;
    const matchIdx = existing.findIndex(u => {
      const pos = u.indexOf(marker);
      if (pos === -1) return false;
      const next = u[pos + marker.length];
      return next === undefined || next === '.' || next === '?';
    });
    if (matchIdx !== -1) {
      await redis.lset(key, matchIdx, url);
    } else {
      await redis.rpush(key, url);
    }
    await redis.expire(key, 86400 * 7);
  }

  private async loadCachedSceneHtml(sceneId: string): Promise<{ html: string; soundEvents?: SoundEvent[] } | null> {
    if (!process.env.REDIS_URL) return null;
    const redis = new Redis(process.env.REDIS_URL);
    try {
      const raw = await redis.get(sceneHtmlCacheKey(this.jobId, sceneId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { html?: string; soundEvents?: SoundEvent[] };
      return parsed?.html ? { html: parsed.html, soundEvents: parsed.soundEvents } : null;
    } catch {
      return null;
    } finally {
      await redis.quit().catch(() => {});
    }
  }

  private async saveCachedSceneHtml(sceneId: string, html: string, soundEvents?: SoundEvent[]): Promise<void> {
    if (!process.env.REDIS_URL || !html) return;
    const redis = new Redis(process.env.REDIS_URL);
    try {
      await redis.set(
        sceneHtmlCacheKey(this.jobId, sceneId),
        JSON.stringify({ html, soundEvents }),
        "EX",
        SCENE_HTML_CACHE_TTL_SEC,
      );
    } catch {
      // Cache write failure is non-fatal.
    } finally {
      await redis.quit().catch(() => {});
    }
  }

  private async callSceneHtmlApi(ticketLabel: string, payload: Record<string, unknown>, maxTransientRetries = 0): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
      const releaseTicket = await acquireSceneHtmlTicket(attempt === 0 ? ticketLabel : `${ticketLabel}/retry-${attempt}`);
      let resp: Response;
      try {
        resp = await fetch(`${this.websiteDomain}/api/generate-scene-html`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(270_000),
        });
      } catch (err) {
        lastErr = err;
        if (attempt >= maxTransientRetries) throw err;
        const waitMs = 60_000;
        console.warn(`[SceneRender] Network error on ${ticketLabel}; retrying in ${waitMs / 1000}s (${attempt + 1}/${maxTransientRetries}).`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      } finally {
        await releaseTicket();
      }
      if (resp.ok) return resp;
      // Never retry daily-quota 429; fail fast so we stop burning RPD and queue time.
      const errPreview = resp.status === 429 ? await resp.clone().text().catch(() => "") : "";
      if (isDailyQuotaError(resp.status, errPreview)) return resp;
      if (!isTransientSceneStatus(resp.status) || attempt >= maxTransientRetries) return resp;
      const waitMs = 60_000;
      console.warn(`[SceneRender] Transient HTTP ${resp.status} on ${ticketLabel}; retrying in ${waitMs / 1000}s (${attempt + 1}/${maxTransientRetries}).`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
    throw lastErr instanceof Error ? lastErr : new Error(`Scene HTML request failed for ${ticketLabel}`);
  }

  private async generateAiSceneHtml(
    scene: SceneIR,
    duration: number,
    sceneIndex: number,
    redis?: Redis
  ): Promise<{ html: string; animationStopTime: number; soundEvents?: SoundEvent[] }> {
    // Reuse already-generated HTML from Redis so render/upload/critique errors never waste a Gemini call.
    const cachedHtml = await this.loadCachedSceneHtml(scene.id);
    if (cachedHtml) {
      console.error(`♻️ [SceneRender] Reusing cached HTML for ${scene.id} (0 Gemini calls spent).`);
      let finalHtml = cachedHtml.html;
      if (process.env.SCENE_VISUAL_CRITIQUE !== "0") {
        finalHtml = await this.runVisualCritiqueFix(scene, duration, finalHtml, cachedHtml.soundEvents, redis);
      }
      return {
        html: finalHtml,
        soundEvents: cachedHtml.soundEvents,
        animationStopTime: -1,
      };
    }

    let learnedLessons = "";
    if (redis) {
      try {
        const pastEvents = await loadSceneFeedbackEvents(redis, 80);
        learnedLessons = buildVisualLessonsText(pastEvents, 650);
        if (learnedLessons) {
          console.error(`🧠 [FeedbackLoop] Injecting ${learnedLessons.split('\n').length} learned visual rule(s) into ${scene.id}.`);
        }
      } catch {
        // Non-fatal: proceed without learned lessons.
      }
    }

    // One Vercel request = one Gemini call (300s hard timeout per request).
    // Default to 1-call direct-html to halve daily RPD usage; opt into 2-call storyboard with SCENE_USE_STORYBOARD=1.
    const useStoryboard = process.env.SCENE_USE_STORYBOARD === "1";
    await this.onProgress?.({
      type: 'ticket_wait',
      sceneIndex,
      totalScenes: this.scenes.length,
      sceneId: scene.id,
    });
    const basePayload = {
      sceneId: scene.id,
      sceneTitle: scene.sceneTitle,
      narration: scene.narration || "",
      duration,
      wordTimings: this.wordTimingsByScene?.[sceneIndex],
      isShort: this.isShort,
      allowEmptyNarration: true,
      ...(this.format ? { format: this.format } : {}),
      ...(learnedLessons ? { learnedLessons } : {}),
    };

    await this.onProgress?.({
      type: 'ai_html',
      sceneIndex,
      totalScenes: this.scenes.length,
      sceneId: scene.id,
    });

    let data: { html?: string; soundEvents?: SoundEvent[]; error?: string; generationMode?: "storyboard" | "direct-html-fallback" } | null = null;
    let htmlFatalFailure: { status: number; body: string } | null = null;
    let storyboardReady = false;
    if (useStoryboard) {
      try {
        const sbResp = await this.callSceneHtmlApi(`${this.jobId}/${scene.id}/storyboard`, {
          ...basePayload,
          mode: "storyboard",
        }, 0);
        if (sbResp.ok) {
          const sbData = await sbResp.json() as { storyboard?: Record<string, unknown> | null; reason?: string };
          if (sbData.storyboard) {
            storyboardReady = true;
            const htmlResp = await this.callSceneHtmlApi(`${this.jobId}/${scene.id}/html`, {
              ...basePayload,
              mode: "html",
              storyboard: sbData.storyboard,
            }, 1);
            if (htmlResp.ok) {
              const candidate = await htmlResp.json() as typeof data;
              if (candidate?.html) data = candidate;
            } else if (isTransientSceneStatus(htmlResp.status)) {
              htmlFatalFailure = { status: htmlResp.status, body: await htmlResp.text().catch(() => "") };
            } else {
              console.warn(`[SceneRender] Storyboard HTML HTTP ${htmlResp.status} for ${scene.id}; trying direct-html.`);
            }
          } else {
            console.warn(`[SceneRender] Storyboard unusable for ${scene.id} (${sbData.reason || "invalid"}); trying direct-html.`);
          }
        } else {
          const sbBody = await sbResp.text().catch(() => "");
          if (isDailyQuotaError(sbResp.status, sbBody)) {
            htmlFatalFailure = { status: sbResp.status, body: sbBody };
          } else {
            console.warn(`[SceneRender] Storyboard HTTP ${sbResp.status} for ${scene.id}; trying direct-html.`);
          }
        }
      } catch (err) {
        if (storyboardReady) throw err;
        console.warn(`[SceneRender] Storyboard step failed for ${scene.id}; trying direct-html.`, err);
      }
    }

    if (htmlFatalFailure) {
      throw new Error(`AI scene HTML generation failed (${htmlFatalFailure.status}): ${htmlFatalFailure.body}`);
    }

    if (!data?.html) {
      const directResp = await this.callSceneHtmlApi(`${this.jobId}/${scene.id}/direct-html`, {
        ...basePayload,
        mode: "direct-html",
      }, 1);
      if (!directResp.ok) {
        const errorBody = await directResp.text().catch(() => "");
        throw new Error(`AI scene HTML generation failed (${directResp.status}): ${errorBody || directResp.statusText}`);
      }
      data = await directResp.json() as typeof data;
    }

    if (!data?.html) {
      throw new Error(data?.error || "AI scene HTML generation returned no HTML");
    }

    // Persist HTML immediately before critique/render so no crash ever wastes a successful Gemini call.
    await this.saveCachedSceneHtml(scene.id, data.html, data.soundEvents);

    let finalHtml = data.html;
    if (process.env.SCENE_VISUAL_CRITIQUE !== "0") {
      finalHtml = await this.runVisualCritiqueFix(scene, duration, data.html, data.soundEvents, redis);
    }

    return {
      html: finalHtml,
      soundEvents: data.soundEvents,
      // AI scenes often render a long looping/timeline visual. Let assembly
      // choose the final length from narration audio instead of visual length.
      animationStopTime: -1,
    };
  }

  private visualFixesUsed = 0;

  /** Atomically reserve a per-video visual-fix slot in Redis so parallel matrix jobs share SCENE_MAX_VISUAL_FIXES. */
  private async reserveVisualFixSlot(maxFixes: number, redisClient?: Redis): Promise<boolean> {
    if (maxFixes <= 0) return false;
    if (!redisClient && !process.env.REDIS_URL) {
      if (this.visualFixesUsed >= maxFixes) return false;
      this.visualFixesUsed++;
      return true;
    }
    const ownsClient = !redisClient;
    const redis = redisClient || new Redis(process.env.REDIS_URL!);
    const key = `pipeline:render:${this.jobId}:visual-fixes`;
    try {
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, 86400 * 7);
      if (count > maxFixes) {
        await redis.decr(key);
        return false;
      }
      return true;
    } finally {
      if (ownsClient) await redis.quit();
    }
  }

  private async releaseVisualFixSlot(redisClient?: Redis): Promise<void> {
    if (!redisClient && !process.env.REDIS_URL) {
      this.visualFixesUsed = Math.max(0, this.visualFixesUsed - 1);
      return;
    }
    const ownsClient = !redisClient;
    const redis = redisClient || new Redis(process.env.REDIS_URL!);
    const key = `pipeline:render:${this.jobId}:visual-fixes`;
    try {
      const next = await redis.decr(key);
      if (next < 0) await redis.set(key, "0", "EX", 86400 * 7);
    } finally {
      if (ownsClient) await redis.quit();
    }
  }

  private async runVisualCritiqueFix(
    scene: SceneIR,
    duration: number,
    initialHtml: string,
    soundEvents?: SoundEvent[],
    redis?: Redis,
  ): Promise<string> {
    const width = this.isShort ? 1080 : 1920;
    const height = this.isShort ? 1920 : 1080;
    const parsedMax = Number(process.env.SCENE_MAX_VISUAL_FIXES);
    const maxFixes = Number.isFinite(parsedMax) && parsedMax >= 0 ? Math.floor(parsedMax) : 2;
    if (maxFixes <= 0) return initialHtml;

    const recordEvent = async (opts: {
      needsFix: boolean;
      critique: string;
      runtimeErrors: string[];
      fixApplied: boolean;
      fixReverted: boolean;
    }) => {
      if (!redis) return;
      try {
        await recordSceneFeedbackEvent(redis, {
          videoId: this.jobId,
          sceneId: scene.id,
          isShort: this.isShort,
          format: this.format,
          needsFix: opts.needsFix,
          minScore: parseCritiqueMinScore(opts.critique),
          tags: extractSceneIssueTags(opts.critique, opts.runtimeErrors),
          ...(opts.runtimeErrors[0] ? { runtimeError: sanitizeErrorSignature(opts.runtimeErrors[0]) } : {}),
          fixApplied: opts.fixApplied,
          fixReverted: opts.fixReverted,
          ts: Date.now(),
        });
      } catch {
        // Non-fatal: feedback telemetry must never fail rendering.
      }
    };

    let reserved = false;
    let keepSlot = false;
    try {
      const sheet = await this.videoRenderer.captureContactSheet({
        html: initialHtml,
        width,
        height,
        duration,
        savePath: path.resolve("contact-sheets", `${this.jobId}_${scene.id}.png`),
      });

      const basePayload = {
        sceneId: scene.id,
        sceneTitle: scene.sceneTitle,
        narration: scene.narration || "",
        duration,
        isShort: this.isShort,
        allowEmptyNarration: true,
        contactSheetBase64: sheet.base64Png,
        runtimeErrors: sheet.runtimeErrors,
      };

      // Step 1: skip Flash-Lite critique when a runtime JS error already demands a direct repair.
      const hasRuntimeError = sheet.runtimeErrors.length > 0;
      let critiqueText = "";
      if (hasRuntimeError) {
        critiqueText = `Fix these runtime JS errors without changing the visual concept:\n${sheet.runtimeErrors.join("\n")}`;
        console.warn(`[SceneRender] Runtime JS error detected for ${scene.id} (${sheet.runtimeErrors[0]}); bypassing critique and cosmetic fix cap.`);
      } else {
        const critiqueResp = await this.callSceneHtmlApi(`${this.jobId}/${scene.id}/critique`, {
          ...basePayload,
          mode: "critique",
        }, 1);
        if (!critiqueResp.ok) {
          console.warn(`[SceneRender] Visual critique skipped for ${scene.id} (HTTP ${critiqueResp.status}); using initial HTML.`);
          return initialHtml;
        }
        const critiqueData = await critiqueResp.json() as { critique?: string; needsFix?: boolean };
        if (!critiqueData.needsFix || !critiqueData.critique) {
          console.error(`ℹ️ Visual critique for scene ${scene.id}: passed, no Flash fix spent.`);
          await recordEvent({ needsFix: false, critique: critiqueData.critique || "", runtimeErrors: [], fixApplied: false, fixReverted: false });
          return initialHtml;
        }
        critiqueText = critiqueData.critique;
        reserved = await this.reserveVisualFixSlot(maxFixes, redis);
        if (!reserved) {
          console.error(`ℹ️ Visual critique for scene ${scene.id}: fix skipped (cap ${maxFixes} reached).`);
          await recordEvent({ needsFix: true, critique: critiqueText, runtimeErrors: [], fixApplied: false, fixReverted: false });
          return initialHtml;
        }
      }

      const fixResp = await this.callSceneHtmlApi(`${this.jobId}/${scene.id}/fix`, {
        ...basePayload,
        mode: "fix",
        html: initialHtml,
        critique: critiqueText,
        soundEvents,
      }, 1);
      if (!fixResp.ok) {
        console.warn(`[SceneRender] Visual fix skipped for ${scene.id} (HTTP ${fixResp.status}); using initial HTML.`);
        await recordEvent({ needsFix: true, critique: critiqueText, runtimeErrors: sheet.runtimeErrors, fixApplied: false, fixReverted: false });
        return initialHtml;
      }
      const fixed = await fixResp.json() as { html?: string; fixed?: boolean };
      if (!fixed.fixed || !fixed.html) {
        await recordEvent({ needsFix: true, critique: critiqueText, runtimeErrors: sheet.runtimeErrors, fixApplied: false, fixReverted: false });
        return initialHtml;
      }
      keepSlot = true;

      // Keep the original HTML if the rewrite introduces runtime JS errors.
      const check = await this.videoRenderer.captureContactSheet({
        html: fixed.html,
        width,
        height,
        duration,
        savePath: path.resolve("contact-sheets", `${this.jobId}_${scene.id}_fixed.png`),
      });
      if (check.runtimeErrors.length > 0 && sheet.runtimeErrors.length === 0) {
        console.warn(`[SceneRender] Visual fix introduced JS error for ${scene.id} (${check.runtimeErrors[0]}); keeping initial HTML.`);
        await recordEvent({ needsFix: true, critique: critiqueText, runtimeErrors: check.runtimeErrors, fixApplied: false, fixReverted: true });
        return initialHtml;
      }
      if (hasRuntimeError && check.runtimeErrors.length > 0) {
        console.warn(`[SceneRender] Runtime JS error still present after fix for ${scene.id} (${check.runtimeErrors[0]}).`);
      }
      await recordEvent({ needsFix: true, critique: critiqueText, runtimeErrors: sheet.runtimeErrors, fixApplied: true, fixReverted: false });
      await this.saveCachedSceneHtml(scene.id, fixed.html, soundEvents);
      console.error(`✨ Visual critique + fix applied for scene ${scene.id}.`);
      return fixed.html;
    } catch (err) {
      console.warn(`[SceneRender] Visual critique/fix failed for ${scene.id}; keeping initial HTML.`, err);
      return initialHtml;
    } finally {
      if (reserved && !keepSlot) await this.releaseVisualFixSlot(redis).catch(() => {});
    }
  }

  private getSceneActions(
    scene: SceneIR,
    width: number,
    height: number,
    theme: "light" | "dark",
  ): ActionIR[] {
    if (Array.isArray(scene.actions) && scene.actions.length > 0) return scene.actions;

    // Never render a content scene as only the subtle background grid. This is
    // an emergency fallback for malformed/older script data, not the normal art
    // direction; narration and title still produce a readable visual card.
    console.warn(`[SceneRender] Scene ${scene.id} has no fallback actions; generating a title-and-narration card.`);

    const dark = theme === "dark";
    const sourceTitle = scene.sceneTitle?.trim()
      || scene.narration?.trim().split(/[.!?]/, 1)[0]
      || "Key idea";
    const title = sourceTitle.replace(/\s+/g, " ").trim();
    const firstSentence = scene.narration?.trim().split(/(?<=[.!?])\s+/, 1)[0] || "";
    const description = firstSentence && firstSentence.toLowerCase() !== title.toLowerCase()
      ? firstSentence
      : scene.narration?.trim() || "A clear visual summary of this scene.";
    const maxChars = height > width ? 20 : 32;
    const wrap = (text: string, limit: number, maxLines: number): string[] => {
      const words = text.split(/\s+/).filter(Boolean);
      const lines: string[] = [];
      let line = "";
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word;
        if (candidate.length > limit && line) {
          lines.push(line);
          line = word;
          if (lines.length === maxLines) break;
        } else {
          line = candidate;
        }
      }
      if (line && lines.length < maxLines) lines.push(line);
      return lines.length ? lines : ["Key idea"];
    };

    const titleLines = wrap(title, maxChars, 2);
    const descriptionLines = wrap(description, maxChars + 8, 2);
    const titleSize = Math.round(Math.min(84, Math.max(48, Math.min(width, height) * 0.075)));
    const bodySize = Math.round(Math.min(40, Math.max(26, Math.min(width, height) * 0.035)));
    const cardY = height * 0.27;
    const titleStartY = height * (titleLines.length === 1 ? 0.41 : 0.37);
    const titleGap = titleSize * 1.18;
    const descriptionStartY = Math.max(height * 0.56, titleStartY + titleLines.length * titleGap + bodySize * 0.65);
    const textColor = dark ? "#F1F5F9" : "#18181B";
    const mutedColor = dark ? "#CBD5E1" : "#52525B";
    const actions: ActionIR[] = [
      {
        t: 0,
        op: "rect",
        x: width * 0.09,
        y: cardY,
        w: width * 0.82,
        h: height * 0.48,
        r: 28,
        fill: dark ? "#1E293B" : "#FFFFFF",
        stroke: dark ? "#475569" : "#E4E4E7",
        strokeWidth: 2,
      },
    ];

    titleLines.forEach((value, index) => actions.push({
      t: 0.2 + index * 0.12,
      op: "text",
      x: width / 2,
      y: titleStartY + index * titleGap,
      value,
      fontSize: titleSize,
      fontWeight: 700,
      fill: textColor,
      align: "center",
      baseline: "middle",
      typewriter: false,
    }));

    actions.push({
      t: 0.5,
      op: "line",
      x1: width * 0.34,
      y1: descriptionStartY - bodySize * 0.85,
      x2: width * 0.66,
      y2: descriptionStartY - bodySize * 0.85,
      stroke: dark ? "#818CF8" : "#6366F1",
      strokeWidth: 4,
    });

    descriptionLines.forEach((value, index) => actions.push({
      t: 0.65 + index * 0.12,
      op: "text",
      x: width / 2,
      y: descriptionStartY + index * bodySize * 1.25,
      value,
      fontSize: bodySize,
      fill: mutedColor,
      align: "center",
      baseline: "middle",
      typewriter: false,
    }));

    return actions;
  }
}
