import { NextRequest, NextResponse } from 'next/server';
import Redis from 'ioredis';
import { sendLivePipelineUpdate } from '@/lib/pipeline-progress/live-notifier';

export const dynamic = 'force-dynamic';

function getRedisClient() {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) return null;
    return new Redis(redisUrl);
}

export async function POST(req: NextRequest) {
    const owner = process.env.GITHUB_OWNER || 'sushant-wayal';
    const repo = process.env.GITHUB_REPO || 'auto-youtube-channel';
    const githubToken = process.env.GITHUB_TOKEN;

    if (!githubToken) {
        return NextResponse.json(
            { ok: false, error: 'GITHUB_TOKEN is not configured in server environment' },
            { status: 500 }
        );
    }

    let targetRunId: string | number | null = null;

    try {
        const body = await req.json().catch(() => ({}));
        if (body && body.runId) {
            targetRunId = body.runId;
        }
    } catch {
        // Body parsing failed or empty
    }

    let redis: Redis | null = null;
    try {
        redis = getRedisClient();

        // 1. If runId wasn't provided in the request, try Redis active run or metadata
        if (!targetRunId && redis) {
            const activeRunId = await redis.get('pipeline:active_run_id');
            const savedRunId = activeRunId || (await redis.hget('pipeline:status:metadata', 'runId'));
            if (savedRunId) {
                targetRunId = savedRunId;
            }
        }

        const githubHeaders = {
            Authorization: `Bearer ${githubToken}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        };

        // 2. If still no runId, fetch the latest workflow run from GitHub API
        if (!targetRunId) {
            console.log('[rerun-failed-jobs] Fetching latest workflow run from GitHub Actions...');
            const runsResponse = await fetch(
                `https://api.github.com/repos/${owner}/${repo}/actions/workflows/main.yml/runs?per_page=1`,
                {
                    headers: githubHeaders,
                    cache: 'no-store',
                }
            );

            if (!runsResponse.ok) {
                const errText = await runsResponse.text();
                return NextResponse.json(
                    { ok: false, error: `GitHub API error fetching runs: ${runsResponse.status} ${errText}` },
                    { status: runsResponse.status }
                );
            }

            const runsData = await runsResponse.json();
            const latestRun = runsData.workflow_runs?.[0];
            if (!latestRun) {
                return NextResponse.json(
                    { ok: false, error: 'No workflow runs found on GitHub' },
                    { status: 404 }
                );
            }

            targetRunId = latestRun.id;
        }

        console.log(`[rerun-failed-jobs] Triggering rerun for run #${targetRunId}...`);

        const rerunUrl = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${targetRunId}/rerun-failed-jobs`;
        const runStatusUrl = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${targetRunId}`;
        const postRerun = () =>
            fetch(rerunUrl, {
                method: 'POST',
                headers: githubHeaders,
                body: JSON.stringify({ enable_debug_logging: false }),
            });

        // 3. Call GitHub API to rerun failed jobs; if GitHub returns 403 because the run
        // is still wrapping up (e.g. pipeline-summary), wait briefly and retry once completed.
        let rerunResponse = await postRerun();
        if (rerunResponse.status === 403) {
            const initialErr = await rerunResponse.json().catch(() => ({ message: rerunResponse.statusText }));
            const pollDeadline = Date.now() + 10_000;
            let lastRunStatus: string | null = null;
            let sawInProgress = false;
            let readyToRetry = false;

            while (Date.now() <= pollDeadline) {
                const statusRes = await fetch(runStatusUrl, { headers: githubHeaders, cache: 'no-store' });
                if (!statusRes.ok) break;
                const runData = await statusRes.json().catch(() => null);
                lastRunStatus = typeof runData?.status === 'string' ? runData.status : null;
                if (!lastRunStatus || lastRunStatus === 'completed') {
                    readyToRetry = lastRunStatus === 'completed' && sawInProgress;
                    break;
                }
                sawInProgress = true;
                const remainingMs = pollDeadline - Date.now();
                if (remainingMs <= 0) break;
                await new Promise(resolve => setTimeout(resolve, Math.min(2_000, remainingMs)));
            }

            if (readyToRetry) {
                rerunResponse = await postRerun();
            } else if (lastRunStatus && lastRunStatus !== 'completed') {
                return NextResponse.json(
                    {
                        ok: false,
                        retryable: true,
                        error: `Workflow run #${targetRunId} is still finishing on GitHub Actions (${lastRunStatus}). Please wait a few seconds and try again.`,
                    },
                    { status: 409 }
                );
            } else {
                console.error('[rerun-failed-jobs] GitHub API rerun failed:', initialErr);
                return NextResponse.json(
                    {
                        ok: false,
                        error: initialErr.message || `GitHub returned HTTP ${rerunResponse.status}`,
                    },
                    { status: rerunResponse.status }
                );
            }
        }

        if (!rerunResponse.ok) {
            const errData = await rerunResponse.json().catch(() => ({ message: rerunResponse.statusText }));
            console.error('[rerun-failed-jobs] GitHub API rerun failed:', errData);
            return NextResponse.json(
                {
                    ok: false,
                    error: errData.message || `GitHub returned HTTP ${rerunResponse.status}`,
                },
                { status: rerunResponse.status }
            );
        }

        // 4. Update Redis status to 'running' while preserving verified checkpoints & completed work
        if (redis) {
            const runIdStr = String(targetRunId);
            await redis.set('pipeline:active_run_id', runIdStr, 'EX', 60 * 60 * 24 * 7);
            await redis.set('pipeline:status:overall', 'running', 'EX', 60 * 60 * 24 * 7);

            const currentAttempt = parseInt((await redis.hget(`pipeline:run:${runIdStr}:meta`, 'attempt')) || '1', 10) || 1;
            await redis.del(`pipeline:live-notif:${runIdStr}`);
            // Keep meta.attempt aligned with GitHub's actual run_attempt rather than incrementing ahead of it;
            // advancing past currentAttempt here would make incoming runner updates drop as stale_attempt.
            await redis.hset(`pipeline:run:${runIdStr}:meta`, {
                overallStatus: 'running',
                updatedAt: new Date().toISOString(),
            });
            await redis.expire(`pipeline:run:${runIdStr}:meta`, 60 * 60 * 24 * 7);

            const nextAttempt = currentAttempt;

            // Reset failed/cancelled stages to 'running' (preserving verifiedPct & checkpoints),
            // and reset downstream blocked/skipped stages (except shortsProcessing with 0 shorts) back to 'pending'
            const runStages = await redis.hgetall(`pipeline:run:${runIdStr}:stages`);
            const jobsToDeleteFromLegacy: string[] = [];
            for (const [stageId, raw] of Object.entries(runStages)) {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed.status === 'failure' || parsed.status === 'cancelled') {
                        parsed.status = 'running';
                        parsed.attempt = nextAttempt;
                        parsed.seq = Date.now();
                        parsed.error = undefined;
                        parsed.phaseStartedAt = undefined;
                        parsed.expectedPhaseDurationMs = undefined;
                        parsed.currentActivity = `Retrying ${stageId} from last checkpoint...`;
                        parsed.heartbeatAt = new Date().toISOString();
                        parsed.updatedAt = parsed.heartbeatAt;
                        await redis.hset(`pipeline:run:${runIdStr}:stages`, stageId, JSON.stringify(parsed));
                    } else if (
                        parsed.status === 'blocked' ||
                        (parsed.status === 'skipped' && !(stageId === 'shortsProcessing' && (parsed.totalUnits ?? 0) === 0))
                    ) {
                        parsed.status = 'pending';
                        parsed.attempt = nextAttempt;
                        parsed.seq = Date.now();
                        parsed.verifiedPct = 0;
                        parsed.completedUnits = 0;
                        parsed.error = undefined;
                        parsed.phaseStartedAt = undefined;
                        parsed.expectedPhaseDurationMs = undefined;
                        parsed.completedAt = undefined;
                        parsed.currentPhase = 'pending';
                        parsed.currentActivity = 'Waiting for upstream stages';
                        parsed.updatedAt = new Date().toISOString();
                        await redis.hset(`pipeline:run:${runIdStr}:stages`, stageId, JSON.stringify(parsed));
                        jobsToDeleteFromLegacy.push(stageId);
                    }
                } catch {}
            }
            await redis.expire(`pipeline:run:${runIdStr}:stages`, 60 * 60 * 24 * 7);

            // Reset failed jobs to 'running' & clear downstream skipped jobs (keep voiceoverUrls & sceneUrls — checkpoints reuse them!)
            const existingJobs = await redis.hgetall('pipeline:status:jobs');
            for (const [jobName, jobStatus] of Object.entries(existingJobs)) {
                if (jobStatus === 'failure' || jobStatus === 'cancelled') {
                    await redis.hset('pipeline:status:jobs', jobName, 'running');
                } else if (
                    jobStatus === 'skipped' &&
                    (jobsToDeleteFromLegacy.includes(jobName) || ['assembleLongForm', 'uploadYoutube', 'linkShorts'].includes(jobName))
                ) {
                    await redis.hdel('pipeline:status:jobs', jobName);
                }
            }

            // Reset failed shorts in run-scoped hash while preserving verifiedPct/substeps
            const runShorts = await redis.hgetall(`pipeline:run:${runIdStr}:shorts`);
            for (const [idxStr, raw] of Object.entries(runShorts)) {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed.status === 'failure' || (!parsed.youtubeId && !parsed.videoUrl)) {
                        parsed.status = 'running';
                        parsed.attempt = nextAttempt;
                        parsed.seq = Date.now();
                        parsed.error = undefined;
                        parsed.errorRetryable = undefined;
                        parsed.currentActivity = `Retrying short #${Number(idxStr) + 1} from checkpoint...`;
                        parsed.heartbeatAt = new Date().toISOString();
                        parsed.updatedAt = parsed.heartbeatAt;
                        await redis.hset(`pipeline:run:${runIdStr}:shorts`, idxStr, JSON.stringify(parsed));
                    }
                } catch {}
            }

            // Reset failed shorts in legacy list
            const videoId = (await redis.hget(`pipeline:run:${runIdStr}:meta`, 'videoId')) || (await redis.hget('pipeline:status:metadata', 'videoId'));
            if (videoId) {
                const shortsKey = `pipeline:shorts:${videoId}`;
                const rawShorts = await redis.lrange(shortsKey, 0, -1);
                if (rawShorts.length > 0) {
                    let hasFailedShort = false;
                    const updatedShorts = rawShorts.map(raw => {
                        try {
                            const parsed = JSON.parse(raw);
                            if (parsed.status === 'failure' || (!parsed.youtubeId && !parsed.videoUrl)) {
                                hasFailedShort = true;
                                return JSON.stringify({
                                    ...parsed,
                                    status: 'running',
                                    error: undefined,
                                });
                            }
                            return raw;
                        } catch {
                            return raw;
                        }
                    });

                    if (hasFailedShort) {
                        await redis.del(shortsKey);
                        await redis.rpush(shortsKey, ...updatedShorts);
                        await redis.expire(shortsKey, 60 * 60 * 24 * 7);
                    }
                }
            }

            // Re-emit live progress notification immediately for the new retry attempt
            try {
                await sendLivePipelineUpdate(redis, runIdStr, { force: true });
            } catch (liveErr: any) {
                console.error('[rerun-failed-jobs] Live update error:', liveErr?.message || liveErr);
            }
        }

        return NextResponse.json({
            ok: true,
            message: `Successfully triggered rerun for failed jobs in run #${targetRunId}`,
            runId: targetRunId,
        });
    } catch (err: any) {
        console.error('[rerun-failed-jobs] Exception:', err);
        return NextResponse.json(
            { ok: false, error: err.message || 'Internal server error' },
            { status: 500 }
        );
    } finally {
        await redis?.quit();
    }
}
