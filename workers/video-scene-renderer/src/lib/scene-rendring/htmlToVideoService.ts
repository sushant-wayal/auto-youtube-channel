import fs from "fs";
import path from "path";
import puppeteer from "puppeteer";
import { spawn } from "child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import type { SoundEvent } from "../../../../video-assembler/src/lib/assests/sfx-mixer";

interface RenderOptions {
  html: string;
  width: number;
  height: number;
  fps: number;
  duration: number; // seconds
  output: string;   // .mp4
  /** Planned storyboard SFX; undefined preserves legacy extraction from HTML. */
  soundEvents?: SoundEvent[];
  onFrameProgress?: (frame: number, totalFrames: number) => void;
  onEncodeProgress?: (ratio: number) => void;
}

const VALID_SOUND_TYPES = new Set<SoundEvent["type"]>([
  "whoosh", "pop", "chime", "swipe", "swoosh", "typewriter", "tick", "expand", "ping", "data",
]);

function normalizeSoundEvents(raw: unknown, duration: number): SoundEvent[] {
  if (!Array.isArray(raw)) return [];

  const events = raw
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map(item => {
      const t = Number(item.t);
      const type = typeof item.type === "string" ? item.type.toLowerCase() as SoundEvent["type"] : undefined;
      if (!Number.isFinite(t) || t < 0 || t >= duration || !type || !VALID_SOUND_TYPES.has(type)) return null;

      const intensity = Number(item.intensity);
      const requestedDuration = Number(item.duration);
      const eventDuration = (type === "typewriter" || type === "data") && Number.isFinite(requestedDuration) && requestedDuration > 0
        ? Math.min(1.2, Math.max(0.1, requestedDuration))
        : undefined;

      return {
        t,
        type,
        intensity: Number.isFinite(intensity) ? Math.min(0.7, Math.max(0.25, intensity)) : 0.5,
        ...(eventDuration ? { duration: eventDuration } : {}),
      } satisfies SoundEvent;
    })
    .filter(event => event !== null) as SoundEvent[];

  events
    .sort((a, b) => a.t - b.t);

  const accepted: SoundEvent[] = [];
  for (const event of events) {
    const previous = accepted[accepted.length - 1];
    if (previous && event.t - previous.t < 0.2) {
      if ((event.intensity ?? 0) > (previous.intensity ?? 0)) accepted[accepted.length - 1] = event;
      continue;
    }
    if (accepted.length === 8) break;
    accepted.push(event);
  }
  return accepted;
}

function minimalBrowserEnv(): Record<string, string> {
  const keys = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA"];
  const env: Record<string, string> = {};
  for (const k of keys) {
    if (process.env[k]) env[k] = process.env[k] as string;
  }
  return env;
}

export class HtmlToVideoService {
  async render(opts: RenderOptions): Promise<{ soundEvents: SoundEvent[] }> {
    const { html, width, height, fps, duration, output, soundEvents: plannedSoundEvents } = opts;

    const totalFrames = Math.ceil(duration * fps);
    const framesDir = path.resolve(".frames_tmp");

    fs.rmSync(framesDir, { recursive: true, force: true });
    fs.mkdirSync(framesDir, { recursive: true });

    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      env: minimalBrowserEnv(),
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width, height });
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const u = req.url();
        if (u.startsWith("data:") || u.startsWith("about:") || u.startsWith("blob:")) req.continue();
        else req.abort();
      });
      // Attach before setContent so load-time errors are captured cleanly instead of throwing inside an event handler.
      page.on("pageerror", (err: unknown) => {
        const message = typeof err === "object" && err !== null && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
        pageErrors.push(message);
      });

      await page.setContent(html, { waitUntil: "load" });
      await page.waitForFunction(
        "typeof document === 'undefined' || !document.fonts || document.fonts.status === 'loaded'"
      );

      // Freeze CSS keyframes so they do not auto-play on wall-clock time
      await page.addStyleTag({
        content: `* { animation-play-state: paused !important; }`
      });

      await page.evaluate(() => {
        // @ts-ignore
        if (typeof window.renderFrame !== "function") {
          // @ts-ignore
          window.renderFrame = () => { };
        }
      });

      // Extract sound events embedded in HTML by Gemini (window.SOUND_EVENTS)
      const embeddedSoundEvents = await page.evaluate(() => {
        // @ts-ignore
        const raw = window.SOUND_EVENTS;
        if (!Array.isArray(raw)) return [];
        return raw;
      }).catch(() => []);
      const soundEvents = plannedSoundEvents !== undefined
        ? normalizeSoundEvents(plannedSoundEvents, duration)
        : normalizeSoundEvents(embeddedSoundEvents, duration);

      console.error(`🎥 Starting frame rendering: ${totalFrames} frames at ${fps} fps (found ${soundEvents.length} SFX events)`);

      for (let frame = 0; frame < totalFrames; frame++) {
        const time = frame / fps;

        await page.evaluate((t: number) => {
          // @ts-ignore
          window.renderFrame(t);

          // Force Web Animations API seeking to exact millisecond t * 1000
          // @ts-ignore
          if (typeof document !== 'undefined' && document.getAnimations) {
            // @ts-ignore
            document.getAnimations().forEach((anim: any) => {
              try {
                anim.pause();
                anim.currentTime = t * 1000;
              } catch (e) {}
            });
          }
        }, time);

        if (pageErrors.length > 0) {
          throw new Error("Scene JS error: " + pageErrors[0]);
        }

        const framePath = path.join(
          framesDir,
          `frame_${String(frame).padStart(5, "0")}.png`
        );

        await page.screenshot({ path: framePath });
        opts.onFrameProgress?.(frame + 1, totalFrames);
      }

      const renderErrors = await page.evaluate(() => (window as any).__RENDER_ERRORS || []).catch(() => []);
      if (pageErrors.length > 0 || (Array.isArray(renderErrors) && renderErrors.length > 0)) {
        throw new Error("Scene JS error: " + [...pageErrors, ...renderErrors][0]);
      }

      await browser.close();
      await this.encodeVideo(framesDir, fps, output, duration, opts.onEncodeProgress);
      fs.rmSync(framesDir, { recursive: true, force: true });
      return { soundEvents };
    } catch (err) {
      await browser.close().catch(() => {});
      fs.rmSync(framesDir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Sample 12 frames (4x3 PNG contact sheet) and collect JS/render errors without doing a full render. */
  async captureContactSheet(opts: {
    html: string;
    width: number;
    height: number;
    duration: number;
    savePath?: string;
  }): Promise<{ base64Png: string; runtimeErrors: string[] }> {
    const { html, width, height, duration, savePath } = opts;
    const sheetDir = path.resolve(`.sheet_tmp_${Date.now()}`);
    const outSheet = path.join(sheetDir, "sheet.png");
    fs.mkdirSync(sheetDir, { recursive: true });

    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      env: minimalBrowserEnv(),
    });
    const runtimeErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width, height });
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const u = req.url();
        if (u.startsWith("data:") || u.startsWith("about:") || u.startsWith("blob:")) req.continue();
        else req.abort();
      });
      page.on("pageerror", (err: unknown) => {
        const msg = typeof err === "object" && err !== null && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
        runtimeErrors.push(msg);
      });
      await page.setContent(html, { waitUntil: "load" });
      await page.waitForFunction(
        "typeof document === 'undefined' || !document.fonts || document.fonts.status === 'loaded'"
      );
      await page.addStyleTag({ content: `* { animation-play-state: paused !important; }` });

      const count = 12;
      const cellW = height > width ? 270 : 480;
      const cellH = height > width ? 480 : 270;
      for (let i = 0; i < count; i++) {
        const t = (i / (count - 1)) * Math.max(0.05, duration - 0.05);
        await page.evaluate((sec: number) => {
          // @ts-ignore
          if (typeof window.renderFrame === "function") window.renderFrame(sec);
        }, t);
        await page.screenshot({ path: path.join(sheetDir, `s_${String(i).padStart(2, "0")}.png`), type: "png" });
      }
      const hookErrors = await page.evaluate(() => (window as any).__RENDER_ERRORS || []).catch(() => []);
      if (Array.isArray(hookErrors)) runtimeErrors.push(...hookErrors.map(String));

      await new Promise<void>((resolve, reject) => {
        const ff = spawn(ffmpegInstaller.path, [
          "-hide_banner", "-y",
          "-framerate", "1",
          "-i", path.join(sheetDir, "s_%02d.png"),
          "-vf", `scale=${cellW}:${cellH},tile=4x3`,
          "-frames:v", "1",
          outSheet,
        ], { stdio: "ignore" });
        ff.on("error", reject);
        ff.on("close", code => code === 0 ? resolve() : reject(new Error(`contact sheet ffmpeg exit ${code}`)));
      });
      if (savePath) {
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        fs.copyFileSync(outSheet, savePath);
      }
      return {
        base64Png: fs.readFileSync(outSheet).toString("base64"),
        runtimeErrors,
      };
    } finally {
      await browser.close().catch(() => {});
      fs.rmSync(sheetDir, { recursive: true, force: true });
    }
  }

  private encodeVideo(
    framesDir: string,
    fps: number,
    output: string,
    durationSec?: number,
    onEncodeProgress?: (ratio: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const ffmpegPath = ffmpegInstaller.path;

      const args = [
        "-y",

        // Input
        "-framerate", String(fps),
        "-i", path.join(framesDir, "frame_%05d.png"),

        // Encoding (safe for Railway free tier)
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "16",
        "-pix_fmt", "yuv420p",

        // Resource control
        "-threads", "1",         // IMPORTANT for free tier stability

        // Output flags
        "-movflags", "+faststart",
      ];

      if (onEncodeProgress) {
        args.push("-progress", "pipe:1", "-nostats");
      }
      args.push(output);

      const ffmpeg = spawn(ffmpegPath, args, {
        stdio: onEncodeProgress ? ["ignore", "pipe", "inherit"] : "inherit",
      });

      if (onEncodeProgress && ffmpeg.stdout && durationSec && durationSec > 0) {
        let buf = "";
        ffmpeg.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || "";
          for (const line of lines) {
            const match = line.match(/^out_time_(?:us|ms)=(\d+)/);
            if (match) {
              const rawVal = Number(match[1]);
              const elapsedSec = rawVal / 1_000_000;
              const ratio = Math.max(0, Math.min(1, elapsedSec / durationSec));
              onEncodeProgress(ratio);
            }
          }
        });
      }

      ffmpeg.on("error", reject);
      ffmpeg.on("close", code => {
        if (code === 0) {
          onEncodeProgress?.(1);
          resolve();
        } else {
          reject(new Error(`ffmpeg exited with code ${code}`));
        }
      });
    });
  }
}
