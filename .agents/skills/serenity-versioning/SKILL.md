---
name: serenity-versioning
description: >-
  Bumps and verifies the Serenity mobile app SemVer version in
  mobile-app/serenity after each mobile-affecting change or commit. Use when
  modifying files under mobile-app/serenity/**, changing backend/shared APIs or
  push/live-update logic consumed by Serenity, or preparing a commit/release.
---

# Serenity Mobile App Versioning

Keep `mobile-app/serenity` versioned accurately on every mobile-affecting commit instead of backfilling versions later.

**Baseline:** `2.11.2` (`63aff9d` Serenity Studio redesign = `2.0.0`; each subsequent mobile-affecting commit = 1 SemVer bump, including post-`aa1e698` backend fixes `bd5e3e7` and `e9c80d6`).

## 1. Decide If a Bump Is Required

Bump **once per commit** (not once per edited file) when the change touches:

- **Direct mobile code:** `mobile-app/serenity/**` (excluding `README.md`, `design/**`, lockfiles, and pure config/asset chores with no runtime change).
- **Backend/shared surfaces consumed by Serenity** (verified against `mobile-app/serenity/services/api.ts` and `livePipelineNotification.ts`):
  - `website/app/api/ideas-queue/**`
  - `website/app/api/shorts-publish-time/**`
  - `website/app/api/schedule-times/**`
  - `website/app/api/push-token/**`
  - `website/app/api/test-notification/**`
  - `website/app/api/pipeline-status/**`
  - `website/app/api/pipeline-live-update/**`
  - `website/app/api/rerun-failed-jobs/**`
  - `website/app/api/settings/**`
  - `website/app/api/thumbnail/**`
  - `website/app/api/series/**`
  - `website/app/api/comments/**` and `website/app/api/cron/auto-comment-reply/**`
  - `website/lib/pipeline-progress/**` and `shared/progress/**`

**Skip bumping** for `docs`, `chore`, `ci`, `build`, lockfile-only syncs, test-only changes, `motioncraft-landing/**`, or web/worker-only features with no mobile impact (e.g., `/dashboard/llm-usage`).

## 2. Choose the SemVer Bump

Classify by the **actual diff**, not just the commit message prefix. If a single commit mixes change types, apply the highest impact once (`MAJOR > MINOR > PATCH`).

| Bump | Rule | Examples |
| --- | --- | --- |
| **MAJOR** (`X+1.0.0`) | Breaking platform/account shift or full redesign explicitly treated as a major release by the user | Studio redesign (`63aff9d`), public multi-tenant / BYOK launch |
| **MINOR** (`X.Y+1.0`) | New user-facing mobile feature or capability | New screen/tab, new control, new notification mode |
| **PATCH** (`X.Y.Z+1`) | Bug fix, layout/overflow fix, perf tweak, revert, or backend/shared fix affecting mobile behavior | Fix stale state, rerun 403 fix, live-update delta tweak |

## 3. Update the Exact Files

Always update these **3** version fields together to the same new `X.Y.Z`:

1. `mobile-app/serenity/app.json` → `expo.version`
2. `mobile-app/serenity/package.json` → `version`
3. `mobile-app/serenity/android/app/build.gradle` → `defaultConfig.versionName`

Update these **2** runtime-version fields **only when the native binary surface changes** (new/changed Kotlin/Java/ObjC/Swift code, `mobile-app/serenity/plugins/**`, `android/**` config, permissions, native npm dependencies, Expo SDK upgrades, or native icon/splash prebuild changes):

4. `mobile-app/serenity/app.json` → `expo.runtimeVersion` (match `X.Y.Z`)
5. `mobile-app/serenity/android/app/src/main/res/values/strings.xml` → `expo_runtime_version` (match `X.Y.Z`)

Why: `.github/workflows/serenity-ota-update.yml` publishes JS OTA updates on every push to `main` touching `mobile-app/serenity/**`. Keeping `runtimeVersion` pinned for JS-only and backend-only bumps lets existing APKs continue receiving OTAs.

Do **not**:
- Manually bump `versionCode` in `build.gradle` (`eas.json` uses `appVersionSource: "remote"` with `autoIncrement: true`).
- Hand-edit `package-lock.json` just for the package version string.

## 4. Verify

Run this check from the repository root after bumping:

```powershell
node -e "const fs=require('fs');const app=JSON.parse(fs.readFileSync('mobile-app/serenity/app.json','utf8')).expo;const pkg=JSON.parse(fs.readFileSync('mobile-app/serenity/package.json','utf8'));const g=fs.readFileSync('mobile-app/serenity/android/app/build.gradle','utf8').match(/versionName\s+\x22([^\x22]+)\x22/);const s=fs.readFileSync('mobile-app/serenity/android/app/src/main/res/values/strings.xml','utf8').match(/expo_runtime_version\x22>([^<]+)</);const vn=g&&g[1],rv=s&&s[1];console.log({version:app.version,pkg:pkg.version,versionName:vn,runtimeVersion:app.runtimeVersion,stringsRuntime:rv});if(app.version!==pkg.version||app.version!==vn||app.runtimeVersion!==rv)process.exit(1);"
```

Confirm:
- `version`, `pkg`, and `versionName` all match the new `X.Y.Z`.
- `runtimeVersion` and `stringsRuntime` match each other (equal to `X.Y.Z` for native changes, or unchanged from the last native build for JS/backend-only changes).

## 5. Commit Note

- Include the new version in the commit message or summary, e.g. `fix(pipeline): ... (v2.11.3)`.
- If `runtimeVersion` was bumped, explicitly tell the user a **new EAS native build** is required before future OTA updates will reach installed devices.
