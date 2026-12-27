# Repository Agent Instructions

## Serenity Mobile App Versioning

Baseline: `mobile-app/serenity` is versioned at **`2.11.2`** (Serenity Studio redesign `63aff9d` = `2.0.0`, then 1 SemVer bump per mobile-affecting change/commit).

- **Always bump the version in the same change/commit** whenever a change affects the Serenity mobile app — either under `mobile-app/serenity/**` or in backend/shared code consumed by the mobile app (APIs, push notifications, or live progress updates).
- Before bumping, read and follow the [serenity-versioning](.agents/skills/serenity-versioning/SKILL.md) skill for exact SemVer classification, the 4 files to keep in sync, and the `runtimeVersion` OTA safety rule.
- **Do not bump** for `docs`, `chore`, `ci`, `build`, `assets`-only, lockfile syncs, tests, `motioncraft-landing/**`, or web/worker-only changes with zero mobile impact.
- **Do not bump `runtimeVersion` / `expo_runtime_version`** on JS/TS/UI-only or backend-only changes — only when native binary code, config plugins, `android/`, permissions, or native dependencies change (otherwise EAS OTA stops reaching installed APKs).

## Vercel 300s Single-Responsibility Rule

Every Vercel serverless API route has a **300-second hard timeout**.

- **Do not club multiple Gemini calls or slow multi-step operations into one Vercel HTTP request.**
- Give each individual call a **single responsibility** (for example: separate `storyboard`, `html`, `direct-html`, `critique`, and `fix` calls on `/api/generate-scene-html`; separate `draft` and `critique` calls on `/api/generate-script`) so each step gets its own full 300-second window and retries/fallbacks do not starve one another.
- Keep cross-step orchestration and ticket acquisition/release inside the long-running GitHub Actions worker, never inside a single Vercel request.
