import path from "path";
import fs from "fs";
import Redis from "ioredis";

import { SceneHtmlRenderer } from "./scene-rendring/action-flow-to-html";
import { HtmlToVideoService } from "./scene-rendring/htmlToVideoService";
import { runHtmlQualityGate } from "./scene-rendring/html-quality-gate";
import { acquireSceneHtmlTicket } from "./scene-html-ticket-queue";
import { ActionIR, SceneIR } from "../types";
import CloudinaryService from '../../../../shared/services/cloudinary-service';
import type { SoundEvent } from '../../../../workers/video-assembler/src/lib/assests/sfx-mixer';
import type { WordTiming } from '../../../../shared/services/scene-timings-store';
import { loadVideoStoryboard, saveVideoStoryboard, type StoredVideoStoryboard } from '../../../../shared/services/storyboard-store';
import { estimateRunQuota } from '../../../../shared/config/llm-models';
import type { BenchmarkResult } from '../../../../shared/services/proof-engine';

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
  private proofResult?: BenchmarkResult | null;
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
      proofResult?: BenchmarkResult | null;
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
    this.proofResult = options?.proofResult;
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

      let videoStoryboard: StoredVideoStoryboard | null = null;
      if (this.renderMethod === "ai") {
        if (!this.isShort) {
          const est = estimateRunQuota({ longFormScenes: this.scenes.length });
          console.error(`🧮 Pre-flight quota estimate: 3.8-flash=${est.flash38Calls}/15, 3.6-flash=${est.flash36Calls}/20, flash-lite=${est.flashLiteCalls}/500`);
          if (!est.withinBudget) console.warn(`⚠️ ${est.warning}`);
        }
        videoStoryboard = await this.ensureVideoStoryboard();
      }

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
            const isFinalScene = i === this.scenes.length - 1;
            const sceneBoard = videoStoryboard?.scenes.find(s => s.sceneId === scene.id) ?? videoStoryboard?.scenes[i];
            const generated = await this.generateAiSceneHtml(
              scene,
              duration,
              i,
              this.wordTimingsByScene?.[i],
              videoStoryboard,
              sceneBoard,
              isFinalScene,
            );
            html = generated.html;
            animationStopTime = generated.animationStopTime;
            plannedSoundEvents = generated.soundEvents;

            const contactSheetPath = path.resolve(
              process.env.CONTACT_SHEETS_DIR || "contact-sheets",
              this.jobId,
              `${scene.id}.png`,
            );
            let gate = await runHtmlQualityGate({
              html,
              width,
              height,
              duration,
              isShort: this.isShort,
              contactSheetPath,
              sceneLabel: `${this.jobId}/${scene.id}`,
            });

            if (!gate.ok) {
              console.warn(`[QualityGate] Scene ${scene.id} failed initial check (${gate.errors.join("; ")}); sending 1 repair call...`);
              const repaired = await this.generateAiSceneHtml(
                scene,
                duration,
                i,
                this.wordTimingsByScene?.[i],
                videoStoryboard,
                sceneBoard,
                isFinalScene,
                { previousHtml: html, repairErrors: gate.errors },
              );
              html = repaired.html;
              gate = await runHtmlQualityGate({
                html,
                width,
                height,
                duration,
                isShort: this.isShort,
                contactSheetPath,
                sceneLabel: `${this.jobId}/${scene.id} (repaired)`,
              });
              if (!gate.ok) {
                throw new Error(
                  `Quality gate failed for ${scene.id} after 1 repair attempt: ${gate.errors.join(" | ")} (contact sheet: ${contactSheetPath})`,
                );
              }
              console.error(`✅ [QualityGate] Scene ${scene.id} passed after 1 repair call.`);
            }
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
          await redis.expire(cacheKey, 259200); // 72h retention for quota-pause reruns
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
    if (this.isShort) return;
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
    if (this.isShort) return;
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

  private async ensureVideoStoryboard(): Promise<StoredVideoStoryboard | null> {
    const cached = await loadVideoStoryboard(this.jobId).catch(() => null);
    if (cached) {
      console.error(`♻️ Reusing cached video-wide storyboard for ${this.jobId}`);
      return cached;
    }

    const releaseTicket = await acquireSceneHtmlTicket(`${this.jobId}/storyboard`);
    try {
      const res = await fetch(`${this.websiteDomain}/api/generate-storyboard`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoId: this.jobId,
          isShort: this.isShort,
          scenes: this.scenes.map((s, idx) => ({
            id: s.id,
            sceneTitle: s.sceneTitle,
            narration: s.narration || "",
            duration: (() => {
              const m = this.measuredDurations?.[idx];
              const d = (typeof m === "number" && Number.isFinite(m) && m > 0)
                ? m + SCENE_AUDIO_PAD_SECONDS
                : s.baseDuration + (s.holdDuration ?? 0);
              return Math.min(d, 120);
            })(),
          })),
        }),
        signal: AbortSignal.timeout(270_000),
      });
      if (!res.ok) {
        console.warn(`[Storyboard] /api/generate-storyboard failed (${res.status}); falling back to per-scene generation.`);
        return null;
      }
      const data = await res.json() as { storyboard?: StoredVideoStoryboard };
      if (!data.storyboard) return null;
      await saveVideoStoryboard(this.jobId, data.storyboard).catch(() => {});
      return data.storyboard;
    } catch (err) {
      console.warn("[Storyboard] Video-wide storyboard call failed; falling back to per-scene generation:", err);
      return null;
    } finally {
      await releaseTicket();
    }
  }

  private async generateAiSceneHtml(
    scene: SceneIR,
    duration: number,
    sceneIndex: number,
    wordTimings?: WordTiming[],
    videoStoryboard?: StoredVideoStoryboard | null,
    sceneBoard?: StoredVideoStoryboard["scenes"][number],
    isFinalScene?: boolean,
    repair?: { previousHtml: string; repairErrors: string[] },
  ): Promise<{ html: string; animationStopTime: number; soundEvents?: SoundEvent[] }> {
    // Keep the FIFO wait in the long-running renderer worker, not inside a
    // five-minute Vercel request. The website's project limiter still reserves
    // a slot for each actual Gemini call (direction, HTML, or direct fallback).
    await this.onProgress?.({
      type: 'ticket_wait',
      sceneIndex,
      totalScenes: this.scenes.length,
      sceneId: scene.id,
    });
    const releaseTicket = await acquireSceneHtmlTicket(`${this.jobId}/${scene.id}${repair ? "/repair" : ""}`);
    let response: Response;
    try {
      await this.onProgress?.({
        type: 'ai_html',
        sceneIndex,
        totalScenes: this.scenes.length,
        sceneId: scene.id,
      });
      response = await fetch(`${this.websiteDomain}/api/generate-scene-html`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sceneId: scene.id,
          sceneTitle: scene.sceneTitle,
          narration: scene.narration || "",
          duration,
          isShort: this.isShort,
          isFinalScene: Boolean(isFinalScene),
          allowEmptyNarration: true,
          ...(this.proofResult ? { proofResult: this.proofResult } : {}),
          ...(wordTimings && wordTimings.length > 0 ? { wordTimings } : {}),
          ...(sceneBoard ? { videoStoryboard: sceneBoard } : {}),
          ...(videoStoryboard ? {
            videoPalette: videoStoryboard.palette,
            videoRecurringSubject: videoStoryboard.recurringSubject,
            videoVisualStyle: videoStoryboard.visualStyle,
          } : {}),
          ...(repair ? { previousHtml: repair.previousHtml, repairErrors: repair.repairErrors } : {}),
        }),
        signal: AbortSignal.timeout(270_000),
      });
    } finally {
      await releaseTicket();
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(`AI scene HTML generation failed (${response.status}): ${errorBody || response.statusText}`);
    }

    const data = await response.json() as {
      html?: string;
      soundEvents?: SoundEvent[];
      error?: string;
      generationMode?: "video-storyboard" | "storyboard" | "direct-html-fallback" | "repair";
    };
    if (!data.html) {
      throw new Error(data.error || "AI scene HTML generation returned no HTML");
    }

    if (data.generationMode === "direct-html-fallback") {
      console.warn(`[SceneRender] Scene ${scene.id} used Gemini's direct HTML fallback after storyboard generation failed.`);
    }

    return {
      html: data.html,
      soundEvents: data.soundEvents,
      // AI scenes often render a long looping/timeline visual. Let assembly
      // choose the final length from narration audio instead of visual length.
      animationStopTime: -1,
    };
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
