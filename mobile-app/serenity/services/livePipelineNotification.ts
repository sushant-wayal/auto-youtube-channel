import { NativeModules, Platform } from 'react-native';
import type { PipelineStatus, VisibleStageId } from './api';

export type LiveNotificationCapabilities = {
    notificationsEnabled: boolean;
    promotionSupported: boolean;
    canPostPromotedNotifications: boolean;
    sdkInt: number;
};

type NativeLiveNotificationModule = {
    syncPipeline(payload: {
        runId: string;
        attempt: number;
        seqTs: number;
        status: string;
        videoId: string;
        videoTitle: string;
        pct: number;
        stageId: string;
        stageLabel: string;
        activity: string;
        completedUnits?: number;
        totalUnits?: number;
        force?: boolean;
    }): Promise<boolean>;
    reconcileActiveRunIds(runIds: string[]): Promise<number>;
    getCapabilities(): Promise<LiveNotificationCapabilities>;
    openPromotionSettings(): Promise<boolean>;
    clearAll(): Promise<number>;
};

const getNativeModule = (): NativeLiveNotificationModule | null => {
    if (Platform.OS !== 'android') return null;
    const mod = (NativeModules as Record<string, unknown>).PipelineLiveNotification;
    return mod ? (mod as NativeLiveNotificationModule) : null;
};

const STAGE_ORDER: VisibleStageId[] = [
    'populateIdeas',
    'generateScript',
    'generateVoiceover',
    'renderScenes',
    'assembleLongForm',
    'generateThumbnail',
    'uploadYoutube',
    'shortsProcessing',
];

function resolveCurrentStage(status: PipelineStatus): {
    stageId: string;
    stageLabel: string;
    activity: string;
    completedUnits?: number;
    totalUnits?: number;
} {
    const overall = status.progress?.overallStatus ?? status.overallStatus;
    if (overall === 'success') {
        return { stageId: 'completed', stageLabel: 'Completed', activity: 'Video pipeline completed' };
    }
    if (overall === 'failure' || overall === 'partial_failure') {
        const failed = STAGE_ORDER.map(id => status.progress?.stages?.[id]).find(
            s => s && (s.status === 'failure' || s.status === 'cancelled')
        );
        return {
            stageId: failed?.stageId ?? 'failed',
            stageLabel: failed?.label ?? 'Failed',
            activity: failed?.currentActivity ?? 'Pipeline failed',
        };
    }

    const active = STAGE_ORDER.map(id => status.progress?.stages?.[id]).find(
        s => s && (s.status === 'running' || s.status === 'retrying')
    );
    if (active) {
        return {
            stageId: active.stageId,
            stageLabel: active.label,
            activity: active.currentActivity || `Running ${active.label}...`,
            ...(active.totalUnits > 1 ? { completedUnits: active.completedUnits, totalUnits: active.totalUnits } : {}),
        };
    }

    const firstActivity = status.progress?.overall?.activeActivities?.[0];
    if (firstActivity) {
        return { stageId: 'running', stageLabel: firstActivity.split(':')[0] || 'Processing', activity: firstActivity };
    }
    return { stageId: 'starting', stageLabel: 'Starting pipeline', activity: 'Preparing pipeline run' };
}

/**
 * Mirrors the exact PipelineStatus received from GET /api/pipeline-status into
 * Android's native Live Update notification. Never recalculates percentages.
 * Safe no-op on iOS, web, and Expo Go.
 */
export async function syncPipelineNotification(
    status: PipelineStatus | null | undefined,
    options?: { force?: boolean }
): Promise<void> {
    const mod = getNativeModule();
    if (!mod) return;

    try {
        if (!status) {
            await mod.reconcileActiveRunIds([]);
            return;
        }

        const runId = String(status.progress?.runId ?? status.runId ?? status.videoId ?? '').trim();
        if (!runId) return;

        const overallStatus = status.progress?.overallStatus ?? status.overallStatus;
        const pct = Math.max(
            0,
            Math.min(100, Math.round(status.progress?.overall?.displayPct ?? (overallStatus === 'success' ? 100 : 0)))
        );
        const { stageId, stageLabel, activity, completedUnits, totalUnits } = resolveCurrentStage(status);
        const updatedAtIso = status.progress?.overall?.lastUpdatedAt ?? status.ranAt;
        const seqTs = updatedAtIso ? Date.parse(updatedAtIso) || Date.now() : Date.now();

        await mod.syncPipeline({
            runId,
            attempt: status.progress?.attempt ?? status.attempt ?? 1,
            seqTs,
            status: overallStatus,
            videoId: status.videoId || runId,
            videoTitle: status.videoTitle || 'YouTube Video',
            pct,
            stageId,
            stageLabel,
            activity,
            completedUnits,
            totalUnits,
            force: Boolean(options?.force),
        });

        await mod.reconcileActiveRunIds(overallStatus === 'running' ? [runId] : []);
    } catch {
        // Never interrupt UI flows if native notification bridge fails
    }
}

export async function getLiveNotificationCapabilities(): Promise<LiveNotificationCapabilities | null> {
    const mod = getNativeModule();
    if (!mod) return null;
    try {
        return await mod.getCapabilities();
    } catch {
        return null;
    }
}

export async function openLiveNotificationSettings(): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod) return false;
    try {
        return await mod.openPromotionSettings();
    } catch {
        return false;
    }
}
