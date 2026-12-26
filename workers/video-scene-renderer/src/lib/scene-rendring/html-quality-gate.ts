import fs from "fs";
import path from "path";
import puppeteer, { type Page } from "puppeteer";
import { buildMinimalChromeEnv } from "./htmlToVideoService";

export interface QualityGateOptions {
  html: string;
  width: number;
  height: number;
  duration: number;
  isShort?: boolean;
  contactSheetPath?: string;
  sceneLabel?: string;
}

export interface QualityGateSample {
  t: number;
  blank: boolean;
  stdDev: number;
  diffFromPrev: number | null;
  issues: string[];
}

export interface QualityGateResult {
  ok: boolean;
  errors: string[];
  missingCues: string[];
  samples: QualityGateSample[];
  maxStaticStretchSec: number;
  contactSheetPath?: string;
}

function buildSampleTimes(duration: number): number[] {
  const safeDur = Math.max(0.5, duration);
  const step = Math.min(2.5, Math.max(1.0, safeDur / 12));
  const times: number[] = [];
  for (let t = 0; t < safeDur - 0.05; t += step) {
    times.push(Number(t.toFixed(2)));
  }
  const end = Number(Math.max(0, safeDur - 0.05).toFixed(2));
  if (times.length === 0 || Math.abs(times[times.length - 1] - end) > 0.25) {
    times.push(end);
  }
  return times;
}

async function analyzeImagePixels(
  helperPage: Page,
  base64Png: string,
  prevBase64Png: string | null,
  sampleW: number,
  sampleH: number,
): Promise<{ stdDev: number; diffFromPrev: number | null }> {
  return helperPage.evaluate(
    async (b64: string, prevB64: string | null, w: number, h: number) => {
      const decode = [] as Uint8ClampedArray[];
      for (const src of prevB64 ? [b64, prevB64] : [b64]) {
        const pixels = await new Promise<Uint8ClampedArray>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement("canvas");
            c.width = w;
            c.height = h;
            const ctx = c.getContext("2d");
            if (!ctx) return reject(new Error("no 2d context"));
            ctx.drawImage(img, 0, 0, w, h);
            resolve(ctx.getImageData(0, 0, w, h).data);
          };
          img.onerror = () => reject(new Error("failed to decode screenshot"));
          img.src = "data:image/png;base64," + src;
        });
        decode.push(pixels);
      }
      const cur = decode[0];
      const count = w * h;
      let sum = 0;
      let sumSq = 0;
      for (let i = 0; i < cur.length; i += 4) {
        const lum = 0.2126 * cur[i] + 0.7152 * cur[i + 1] + 0.0722 * cur[i + 2];
        sum += lum;
        sumSq += lum * lum;
      }
      const mean = sum / count;
      const variance = Math.max(0, sumSq / count - mean * mean);
      const stdDev = Math.sqrt(variance);
      let diffFromPrev: number | null = null;
      if (decode.length === 2) {
        const prev = decode[1];
        let diffSum = 0;
        for (let i = 0; i < cur.length; i += 4) {
          diffSum += Math.abs(cur[i] - prev[i]) + Math.abs(cur[i + 1] - prev[i + 1]) + Math.abs(cur[i + 2] - prev[i + 2]);
        }
        diffFromPrev = diffSum / (count * 3);
      }
      return { stdDev, diffFromPrev };
    },
    base64Png,
    prevBase64Png,
    sampleW,
    sampleH,
  );
}

async function renderContactSheetPng(
  helperPage: Page,
  tiles: Array<{ t: number; base64: string; ok: boolean }>,
  tileW: number,
  tileH: number,
  title: string,
): Promise<Buffer> {
  const cols = Math.min(4, Math.max(1, tiles.length));
  const rows = Math.ceil(tiles.length / cols);
  const pad = 16;
  const headerH = 44;
  const labelH = 26;
  const outW = cols * tileW + (cols + 1) * pad;
  const outH = headerH + rows * (tileH + labelH + pad) + pad;

  const dataUrl = await helperPage.evaluate(
    async (
      items: Array<{ t: number; base64: string; ok: boolean }>,
      tw: number,
      th: number,
      cCount: number,
      canvasW: number,
      canvasH: number,
      p: number,
      hh: number,
      lh: number,
      hdrTitle: string,
    ) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvasW;
      canvas.height = canvasH;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#0F172A";
      ctx.fillRect(0, 0, canvasW, canvasH);
      ctx.fillStyle = "#F8FAFC";
      ctx.font = "bold 20px sans-serif";
      ctx.fillText(hdrTitle, p, 29);

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const col = i % cCount;
        const row = Math.floor(i / cCount);
        const x = p + col * (tw + p);
        const y = hh + row * (th + lh + p);
        const img = new Image();
        await new Promise<void>((res, rej) => {
          img.onload = () => res();
          img.onerror = () => rej(new Error("tile decode failed"));
          img.src = "data:image/png;base64," + item.base64;
        });
        ctx.drawImage(img, x, y, tw, th);
        ctx.strokeStyle = item.ok ? "#22C55E" : "#EF4444";
        ctx.lineWidth = 3;
        ctx.strokeRect(x, y, tw, th);
        ctx.fillStyle = item.ok ? "#94A3B8" : "#FCA5A5";
        ctx.font = "14px monospace";
        ctx.fillText(`t=${item.t.toFixed(1)}s ${item.ok ? "OK" : "FAIL"}`, x + 4, y + th + 18);
      }
      return canvas.toDataURL("image/png");
    },
    tiles,
    tileW,
    tileH,
    cols,
    outW,
    outH,
    pad,
    headerH,
    labelH,
    title,
  );

  return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
}

export async function runHtmlQualityGate(opts: QualityGateOptions): Promise<QualityGateResult> {
  const { html, width, height, duration } = opts;
  const isShort = Boolean(opts.isShort || height > width);
  const minFontPx = isShort ? 48 : 32;
  const sampleTimes = buildSampleTimes(duration);
  const sampleW = isShort ? 72 : 128;
  const sampleH = isShort ? 128 : 72;

  const browser = await puppeteer.launch({
    headless: true,
    env: buildMinimalChromeEnv(),
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const errors = new Set<string>();
  const pageErrors: string[] = [];
  const samples: QualityGateSample[] = [];
  const tiles: Array<{ t: number; base64: string; ok: boolean }> = [];
  let missingCues: string[] = [];
  let maxStaticStretchSec = 0;

  try {
    const helperPage = await browser.newPage();
    await helperPage.setContent("<!doctype html><html><body></body></html>");

    const page = await browser.newPage();
    await page.setViewport({ width, height });
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("data:") || url.startsWith("about:")) {
        void req.continue();
      } else {
        void req.abort("blockedbyclient");
      }
    });
    page.on("pageerror", (err: unknown) => {
      const msg = typeof err === "object" && err !== null && "message" in err
        ? String((err as { message: unknown }).message)
        : String(err);
      pageErrors.push(msg);
    });

    await page.setContent(html, { waitUntil: "load" });
    await page.waitForFunction(
      "typeof document === 'undefined' || !document.fonts || document.fonts.status === 'loaded'",
      { timeout: 10_000 },
    ).catch(() => {});

    if (pageErrors.length > 0) {
      errors.add(`JS load error: ${pageErrors.join(" | ")}`);
    }

    await page.addStyleTag({ content: `* { animation-play-state: paused !important; }` });
    await page.bringToFront();

    let prevBase64: string | null = null;
    let staticStartT: number | null = null;

    for (const t of sampleTimes) {
      const frameErrStart = pageErrors.length;
      const frameIssues: string[] = [];
      try {
        await page.evaluate((sec: number) => {
          // @ts-ignore
          if (typeof window.renderFrame === "function") window.renderFrame(sec);
        }, t);
      } catch (evalErr) {
        const msg = `JS error at t=${t}s: ${evalErr instanceof Error ? evalErr.message : String(evalErr)}`;
        frameIssues.push(msg);
        errors.add(msg);
      }

      if (pageErrors.length > frameErrStart) {
        const msg = `JS error at t=${t}s: ${pageErrors.slice(frameErrStart).join(" | ")}`;
        frameIssues.push(msg);
        errors.add(msg);
      }

      const domCheck = await page.evaluate(
        (vw: number, vh: number, minFont: number) => {
          const out: string[] = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          const textItems: Array<{ el: Element; text: string; rect: DOMRect }> = [];
          const seenEls = new Set<Element>();

          let node: Node | null;
          while ((node = walker.nextNode())) {
            const text = (node.nodeValue || "").trim();
            if (!text || !/[A-Za-z0-9]/.test(text)) continue;
            const el = node.parentElement;
            if (!el || seenEls.has(el)) continue;
            if (el.closest("#mk-captions,.mk-captions,script,style,noscript")) continue;

            const style = getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") < 0.08) {
              continue;
            }
            // Check effective ancestor opacity too
            let hidden = false;
            let anc: Element | null = el.parentElement;
            while (anc && anc !== document.body) {
              const ast = getComputedStyle(anc);
              if (ast.display === "none" || ast.visibility === "hidden" || parseFloat(ast.opacity || "1") < 0.08) {
                hidden = true;
                break;
              }
              anc = anc.parentElement;
            }
            if (hidden) continue;

            const rect = el.getBoundingClientRect();
            if (rect.width < 2 || rect.height < 2) continue;
            seenEls.add(el);

            const fontSize = parseFloat(style.fontSize || "0");
            if (fontSize > 0 && fontSize < minFont - 0.5) {
              out.push(`Small font ${fontSize.toFixed(1)}px < ${minFont}px on "${text.slice(0, 28)}"`);
            }

            if (rect.left < -4 || rect.top < -4 || rect.right > vw + 4 || rect.bottom > vh + 4) {
              out.push(`Off-screen text "${text.slice(0, 28)}"`);
            }

            // Overflow-hidden ancestor clipping check
            anc = el.parentElement;
            while (anc && anc !== document.documentElement) {
              const ast = getComputedStyle(anc);
              if (ast.overflow === "hidden" || ast.overflowX === "hidden" || ast.overflowY === "hidden") {
                const ar = anc.getBoundingClientRect();
                const ix = Math.max(0, Math.min(rect.right, ar.right) - Math.max(rect.left, ar.left));
                const iy = Math.max(0, Math.min(rect.bottom, ar.bottom) - Math.max(rect.top, ar.top));
                const area = rect.width * rect.height;
                if (
                  (area > 0 && (ix * iy) / area < 0.8) ||
                  (anc.classList.contains("mk-code") && anc.scrollWidth > anc.clientWidth + 6)
                ) {
                  out.push(`Clipped text "${text.slice(0, 28)}"`);
                  break;
                }
              }
              anc = anc.parentElement;
            }

            textItems.push({ el, text, rect });
          }

          // Text-on-text overlap check (skip ancestor/descendant pairs)
          for (let i = 0; i < textItems.length; i++) {
            for (let j = i + 1; j < textItems.length; j++) {
              const a = textItems[i];
              const b = textItems[j];
              if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
              const ix = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left));
              const iy = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top));
              const inter = ix * iy;
              if (inter <= 0) continue;
              const minArea = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
              if (minArea > 0 && inter / minArea > 0.25) {
                out.push(`Overlapping text "${a.text.slice(0, 20)}" & "${b.text.slice(0, 20)}"`);
              }
            }
          }

          return out.slice(0, 8);
        },
        width,
        height,
        minFontPx,
      );

      for (const issue of domCheck) {
        const msg = `t=${t}s: ${issue}`;
        frameIssues.push(msg);
        errors.add(issue);
      }

      const base64 = (await page.screenshot({ encoding: "base64" })) as string;
      const { stdDev, diffFromPrev } = await analyzeImagePixels(helperPage, base64, prevBase64, sampleW, sampleH);
      const blank = stdDev < 2.5;
      if (blank) {
        const msg = `Blank frame at t=${t}s (luminance stdDev=${stdDev.toFixed(2)})`;
        frameIssues.push(msg);
        errors.add(msg);
      }

      if (diffFromPrev !== null && diffFromPrev < 0.6) {
        if (staticStartT === null) staticStartT = sampleTimes[samples.length - 1];
        maxStaticStretchSec = Math.max(maxStaticStretchSec, t - staticStartT);
      } else {
        staticStartT = null;
      }

      samples.push({ t, blank, stdDev: Number(stdDev.toFixed(2)), diffFromPrev: diffFromPrev === null ? null : Number(diffFromPrev.toFixed(2)), issues: frameIssues });
      tiles.push({ t, base64, ok: frameIssues.length === 0 });
      prevBase64 = base64;
    }

    missingCues = await page.evaluate(() => {
      // @ts-ignore
      return Array.isArray(window.__MOTION_KIT_MISSING_CUES) ? window.__MOTION_KIT_MISSING_CUES : [];
    });
    for (const c of missingCues) {
      errors.add(`Unresolved MK.cue("${c}")`);
    }

    if (maxStaticStretchSec > 5.0) {
      errors.add(`Static stretch of ${maxStaticStretchSec.toFixed(1)}s (> 5.0s with no visible change)`);
    }

    if (opts.contactSheetPath && tiles.length > 0) {
      fs.mkdirSync(path.dirname(opts.contactSheetPath), { recursive: true });
      const tileW = isShort ? 180 : 320;
      const tileH = isShort ? 320 : 180;
      const title = `${opts.sceneLabel || "scene"} | ${errors.size === 0 ? "PASS" : `FAIL (${errors.size} issue(s))`} | maxStatic=${maxStaticStretchSec.toFixed(1)}s`;
      const png = await renderContactSheetPng(helperPage, tiles, tileW, tileH, title);
      fs.writeFileSync(opts.contactSheetPath, png);
    }
  } finally {
    await browser.close();
  }

  return {
    ok: errors.size === 0,
    errors: Array.from(errors),
    missingCues,
    samples,
    maxStaticStretchSec: Number(maxStaticStretchSec.toFixed(2)),
    contactSheetPath: opts.contactSheetPath,
  };
}
