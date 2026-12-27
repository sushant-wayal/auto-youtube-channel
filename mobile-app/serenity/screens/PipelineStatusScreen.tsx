import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
    View,
    Text,
    ScrollView,
    RefreshControl,
    TouchableOpacity,
    TouchableWithoutFeedback,
    StyleSheet,
    Linking,
    Image,
    Dimensions,
    Animated,
    Modal,
    Platform,
    ActivityIndicator,
    Easing,
    AppState,
    AppStateStatus,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import * as Clipboard from 'expo-clipboard';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
    pipelineApi,
    scheduleTimesApi,
    thumbnailApi,
    PipelineStatus,
    JobResult,
    ShortResult,
    StageStatus,
    StageProgressView,
    ShortProgressView,
    formatProgressPct,
    interpolatePipelineSummary,
} from '../services/api';
import { syncPipelineNotification } from '../services/livePipelineNotification';
import SkeletonLoader from '../components/SkeletonLoader';
import { colors, spacing, borderRadius, typography, shadows, gradients } from '../theme';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

const WAVEFORM_HEIGHTS = [8, 14, 20, 12, 24, 18, 10, 16, 22, 14, 20, 12, 18, 24, 16, 10, 14, 8];

const formatAudioTime = (seconds: number): string => {
    if (isNaN(seconds) || seconds < 0) return '00:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
};

const formatIST = (dateStr?: string | null): string => {
    if (!dateStr) return '';
    try {
        const d = new Date(dateStr);
        return d.toLocaleDateString('en-GB', {
            timeZone: 'Asia/Kolkata',
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }) + ' IST';
    } catch {
        return dateStr;
    }
};

const extractSeries = (title?: string): string => {
    if (!title) return 'Core Track';
    const match = title.match(/\((.*?)\)/);
    return match ? match[1] : 'Flagship Production';
};

const getStatusBorderColor = (jobState?: JobResult | StageStatus) => {
    if (jobState === 'success') return 'rgba(74, 222, 128, 0.4)';
    if (jobState === 'running' || jobState === 'retrying') return 'rgba(251, 191, 36, 0.4)';
    if (jobState === 'failure' || jobState === 'cancelled') return 'rgba(248, 113, 113, 0.4)';
    return 'rgba(113, 113, 122, 0.3)';
};

const getStatusIcon = (jobState?: JobResult | StageStatus): keyof typeof Ionicons.glyphMap => {
    if (jobState === 'success') return 'checkmark';
    if (jobState === 'running' || jobState === 'retrying') return 'sync';
    if (jobState === 'failure' || jobState === 'cancelled') return 'close';
    if (jobState === 'blocked' || jobState === 'skipped') return 'remove-outline';
    return 'ellipse-outline';
};

const getStatusIconColor = (jobState?: JobResult | StageStatus) => {
    if (jobState === 'success') return colors.success;
    if (jobState === 'running' || jobState === 'retrying') return colors.running;
    if (jobState === 'failure' || jobState === 'cancelled') return colors.failed;
    return colors.linenMuted;
};

const SpinningStatusIcon: React.FC<{
    size?: number;
    color?: string;
    name?: keyof typeof Ionicons.glyphMap;
}> = ({ size = 16, color = colors.running, name = 'sync' }) => {
    const spinValue = useRef(new Animated.Value(0)).current;

    useEffect(() => {
        const spinAnimation = Animated.loop(
            Animated.timing(spinValue, {
                toValue: 1,
                duration: 1200,
                easing: Easing.linear,
                useNativeDriver: true,
            })
        );
        spinAnimation.start();

        return () => {
            spinAnimation.stop();
        };
    }, [spinValue]);

    const spin = spinValue.interpolate({
        inputRange: [0, 1],
        outputRange: ['0deg', '360deg'],
    });

    return (
        <Animated.View style={{ transform: [{ rotate: spin }], alignItems: 'center', justifyContent: 'center' }}>
            <Ionicons name={name} size={size} color={color} />
        </Animated.View>
    );
};

const renderStatusNodeIcon = (jobState?: JobResult | StageStatus, size = 16) => {
    if (jobState === 'running' || jobState === 'retrying') {
        return <SpinningStatusIcon size={size} color={colors.running} name="sync" />;
    }
    return (
        <Ionicons
            name={getStatusIcon(jobState)}
            size={size}
            color={getStatusIconColor(jobState)}
        />
    );
};

const MobileDualProgressBar: React.FC<{
    verifiedPct: number;
    estimatedPct?: number;
    status?: StageStatus | JobResult | 'partial_failure';
    isStale?: boolean;
    height?: number;
}> = ({ verifiedPct, estimatedPct = 0, status, isStale, height = 5 }) => {
    const verified = Math.max(0, Math.min(100, verifiedPct));
    const est = Math.max(0, Math.min(100 - verified, estimatedPct));

    const verifiedColor =
        status === 'success'
            ? colors.success
            : status === 'failure' || status === 'cancelled'
                ? colors.failed
                : isStale || status === 'retrying' || status === 'partial_failure'
                    ? colors.running
                    : status === 'blocked' || status === 'skipped'
                        ? colors.skipped
                        : colors.sandstone;

    return (
        <View style={[styles.progressTrack, { height, borderRadius: height / 2 }]}>
            {verified > 0 ? (
                <View style={{ width: `${verified}%`, height, backgroundColor: verifiedColor }} />
            ) : null}
            {est > 0 ? (
                <View
                    style={{
                        width: `${est}%`,
                        height,
                        backgroundColor: isStale ? 'rgba(251, 191, 36, 0.32)' : 'rgba(200, 178, 155, 0.42)',
                    }}
                />
            ) : null}
        </View>
    );
};

const renderStagePctAndBadge = (jobState?: JobResult | StageStatus, stage?: StageProgressView) => {
    const effective = stage?.status || jobState;
    const isStale = stage?.heartbeat.state === 'stale';
    const pct = stage?.displayPct ?? (effective === 'success' ? 100 : 0);
    const pctLabel =
        stage?.measurability === 'unpredictable' && effective === 'running' && pct === 0
            ? 'Live'
            : stage?.isEstimated
                ? `~${formatProgressPct(pct, effective === 'running' || effective === 'retrying')}`
                : formatProgressPct(pct, effective === 'running' || effective === 'retrying');

    let badgeEl: React.ReactNode;
    if (isStale) {
        badgeEl = (
            <View style={[styles.stepBadgeSuccess, { backgroundColor: 'rgba(251, 191, 36, 0.15)', borderColor: 'rgba(251, 191, 36, 0.4)' }]}>
                <Text style={[styles.stepBadgeSuccessText, { color: colors.running }]}>Stale</Text>
            </View>
        );
    } else if (effective === 'success') {
        badgeEl = (
            <View style={styles.stepBadgeSuccess}>
                <Text style={styles.stepBadgeSuccessText}>Completed</Text>
            </View>
        );
    } else if (effective === 'running' || effective === 'retrying') {
        badgeEl = (
            <View style={[styles.stepBadgeSuccess, { backgroundColor: 'rgba(251, 191, 36, 0.15)', borderColor: 'rgba(251, 191, 36, 0.3)', flexDirection: 'row', alignItems: 'center', gap: 4 }]}>
                <SpinningStatusIcon size={9} color={colors.running} name="sync" />
                <Text style={[styles.stepBadgeSuccessText, { color: colors.running }]}>
                    {effective === 'retrying' ? 'Retrying' : 'Running'}
                </Text>
            </View>
        );
    } else if (effective === 'failure' || effective === 'cancelled') {
        badgeEl = (
            <View style={[styles.stepBadgeSuccess, { backgroundColor: 'rgba(248, 113, 113, 0.15)', borderColor: 'rgba(248, 113, 113, 0.3)' }]}>
                <Text style={[styles.stepBadgeSuccessText, { color: colors.failed }]}>
                    {effective === 'cancelled' ? 'Cancelled' : 'Failed'}
                </Text>
            </View>
        );
    } else if (effective === 'blocked' || effective === 'skipped') {
        badgeEl = (
            <View style={[styles.stepBadgeSuccess, { backgroundColor: colors.cardElevated, borderColor: colors.borderLight }]}>
                <Text style={[styles.stepBadgeSuccessText, { color: colors.skipped }]}>
                    {effective === 'blocked' ? 'Blocked' : 'Skipped'}
                </Text>
            </View>
        );
    } else {
        badgeEl = (
            <View style={[styles.stepBadgeSuccess, { backgroundColor: colors.cardElevated, borderColor: colors.borderLight }]}>
                <Text style={[styles.stepBadgeSuccessText, { color: colors.linenMuted }]}>Pending</Text>
            </View>
        );
    }

    return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={styles.stepPctText}>{pctLabel}</Text>
            {badgeEl}
        </View>
    );
};

const renderJobBadge = (jobState?: JobResult | StageStatus, stage?: StageProgressView) => {
    return renderStagePctAndBadge(jobState, stage);
};

export default function PipelineStatusScreen({ route }: { route?: { params?: { runId?: string } } }) {
    const requestedRunId = route?.params?.runId;
    const insets = useSafeAreaInsets();
    const [status, setStatus] = useState<PipelineStatus | null>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [rerunning, setRerunning] = useState(false);
    const [isReconnecting, setIsReconnecting] = useState(false);
    const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
    const inFlightRef = useRef(false);
    const appStateRef = useRef<AppStateStatus>(AppState.currentState);

    // Interactive state: all blocks closed by default
    const [expandedSteps, setExpandedSteps] = useState<Record<number, boolean>>({});
    const [selectedScriptScene, setSelectedScriptScene] = useState(0);
    const [selectedRenderScene, setSelectedRenderScene] = useState(0);
    const [selectedVoScene, setSelectedVoScene] = useState(0);
    const [selectedShortIndex, setSelectedShortIndex] = useState(0);
    const [showMasterModal, setShowMasterModal] = useState(false);

    // Toast notification state
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const toastOpacity = useRef(new Animated.Value(0)).current;

    const showToast = useCallback((msg: string) => {
        setToastMessage(msg);
        Animated.sequence([
            Animated.timing(toastOpacity, { toValue: 1, duration: 200, useNativeDriver: true }),
            Animated.delay(2200),
            Animated.timing(toastOpacity, { toValue: 0, duration: 250, useNativeDriver: true }),
        ]).start();
    }, [toastOpacity]);

    const [longFormScheduleTime, setLongFormScheduleTime] = useState<string>('18:30');

    // Thumbnail variations & A/B testing state
    const [selectedThumbnailUrl, setSelectedThumbnailUrl] = useState<string>('');
    const [settingActiveThumb, setSettingActiveThumb] = useState<string | null>(null);
    const [abTestEnabled, setAbTestEnabled] = useState<boolean>(false);
    const [abCandidates, setAbCandidates] = useState<string[]>([]);
    const [savingAbTest, setSavingAbTest] = useState<boolean>(false);
    const [showAbTestPanel, setShowAbTestPanel] = useState<boolean>(false);

    useEffect(() => {
        if (status) {
            const activeThumb = status.selectedThumbnailUrl || status.thumbnailUrl || '';
            setSelectedThumbnailUrl(activeThumb);
            setAbTestEnabled(status.abTesting?.enabled ?? false);
            if (status.abTesting?.candidates && status.abTesting.candidates.length > 0) {
                setAbCandidates(status.abTesting.candidates);
            } else if (status.thumbnailVariations && status.thumbnailVariations.length >= 2) {
                setAbCandidates(status.thumbnailVariations.slice(0, 2).map((item: any) => typeof item === 'string' ? item : item.url));
            } else if (activeThumb) {
                setAbCandidates([activeThumb]);
            }
        }
    }, [status]);

    const handleSetActiveThumbnail = async (thumbUrl: string) => {
        if (!status?.videoId) {
            showToast('No episode video ID found');
            return;
        }
        setSettingActiveThumb(thumbUrl);
        setSelectedThumbnailUrl(thumbUrl);
        try {
            const res = await thumbnailApi.setActiveThumbnail(status.videoId, thumbUrl);
            if (res.ok) {
                showToast(res.message || 'Set as active thumbnail on YouTube!');
            } else {
                showToast(res.error || 'Failed to update thumbnail');
            }
        } catch {
            showToast('Error updating active thumbnail');
        } finally {
            setSettingActiveThumb(null);
        }
    };

    const toggleAbCandidate = (thumbUrl: string) => {
        if (abCandidates.includes(thumbUrl)) {
            if (abCandidates.length <= 1 && abTestEnabled) {
                showToast('At least 1 candidate required in A/B test');
                return;
            }
            setAbCandidates(prev => prev.filter(u => u !== thumbUrl));
        } else {
            if (abCandidates.length >= 4) {
                showToast('A/B test supports up to 4 thumbnail candidates');
                return;
            }
            setAbCandidates(prev => [...prev, thumbUrl]);
        }
    };

    const handleSaveAbTest = async () => {
        if (!status?.videoId) {
            showToast('No episode video ID found');
            return;
        }
        if (abTestEnabled && abCandidates.length < 2) {
            showToast('Please select at least 2 thumbnails for A/B testing');
            return;
        }
        setSavingAbTest(true);
        try {
            const res = await thumbnailApi.setAbTest(status.videoId, abTestEnabled, abCandidates);
            if (res.ok) {
                showToast(abTestEnabled ? `A/B test active with ${abCandidates.length} variations!` : 'A/B testing disabled');
            } else {
                showToast(res.error || 'Failed to update A/B test');
            }
        } catch {
            showToast('Error updating A/B test settings');
        } finally {
            setSavingAbTest(false);
        }
    };

    const fetchPipeline = useCallback(async (isSilent = false, includeSchedule = !isSilent) => {
        if (isSilent && inFlightRef.current) return;
        inFlightRef.current = true;
        if (!isSilent) setLoading(true);
        try {
            const [res, schedRes] = await Promise.allSettled([
                pipelineApi.getPipelineStatus(requestedRunId),
                includeSchedule ? scheduleTimesApi.getScheduleTimes() : Promise.resolve(null),
            ]);

            if (res.status === 'fulfilled' && res.value.ok) {
                setIsReconnecting(false);
                const nextStatus = res.value.status ?? null;
                setStatus(nextStatus);
                // Reuses existing poll payload (0 extra Redis/API calls)
                void syncPipelineNotification(nextStatus);
            } else {
                // Keep last-known status intact during transient network drops
                setIsReconnecting(true);
            }

            if (schedRes.status === 'fulfilled' && schedRes.value?.ok && schedRes.value.longFormTime) {
                setLongFormScheduleTime(schedRes.value.longFormTime);
            }
        } catch (err: any) {
            console.error('[Pipeline] Error fetching status:', err);
            setIsReconnecting(true);
        } finally {
            inFlightRef.current = false;
            setLoading(false);
            setRefreshing(false);
        }
    }, [requestedRunId]);

    useEffect(() => {
        fetchPipeline();
    }, [fetchPipeline]);

    const isRunActiveForPolling = Boolean(
        status &&
        (status.overallStatus === 'running' ||
            status.progress?.overallStatus === 'running' ||
            (status.progress?.overall.runningStages ?? 0) > 0 ||
            (status.progress?.shortsProgress?.running ?? 0) > 0 ||
            Object.values(status.jobs || {}).some(v => v === 'running') ||
            (status.shorts || []).some(s => s.status === 'running' || s.status === 'retrying'))
    );

    useEffect(() => {
        let timerId: ReturnType<typeof setTimeout> | null = null;
        let cancelled = false;
        const pollMs = isRunActiveForPolling ? 10000 : 120000;

        const scheduleNext = () => {
            if (cancelled || appStateRef.current !== 'active') return;
            timerId = setTimeout(async () => {
                await fetchPipeline(true);
                scheduleNext();
            }, pollMs);
        };

        const sub = AppState.addEventListener('change', (nextState) => {
            appStateRef.current = nextState;
            if (timerId) {
                clearTimeout(timerId);
                timerId = null;
            }
            if (nextState === 'active' && !cancelled) {
                fetchPipeline(true).then(scheduleNext);
            }
        });

        scheduleNext();

        return () => {
            cancelled = true;
            if (timerId) clearTimeout(timerId);
            sub.remove();
        };
    }, [isRunActiveForPolling, fetchPipeline]);

    // Pure 1s local tick between 10s polls so estimated curves glide smoothly (0 extra Redis/API calls)
    useEffect(() => {
        if (!isRunActiveForPolling) return;
        const tickId = setInterval(() => {
            if (appStateRef.current === 'active') setLiveNowMs(Date.now());
        }, 1000);
        return () => clearInterval(tickId);
    }, [isRunActiveForPolling]);

    const onRefresh = useCallback(() => {
        setRefreshing(true);
        fetchPipeline(true, true);
    }, [fetchPipeline]);

    const handleRerun = async () => {
        setRerunning(true);
        showToast('Re-running failed pipeline jobs...');
        try {
            const res = await pipelineApi.rerunFailedJobs(status?.runId);
            if (res.ok) {
                showToast('Failed jobs re-queued successfully!');
                setTimeout(() => fetchPipeline(true), 2500);
            } else {
                showToast(res.error || 'Failed to trigger rerun');
            }
        } catch (err: any) {
            showToast('Failed to trigger rerun');
        } finally {
            setRerunning(false);
        }
    };

    const copyToClipboard = async (text: string, label: string) => {
        await Clipboard.setStringAsync(text);
        showToast(`Copied ${label} to clipboard!`);
    };

    const handleDownload = async (url: string, label: string) => {
        try {
            let downloadUrl = url;
            if (url.includes('cloudinary.com') && url.includes('/upload/')) {
                if (!downloadUrl.includes('fl_attachment')) {
                    downloadUrl = url.replace('/upload/', '/upload/fl_attachment/');
                }
            }
            await Linking.openURL(downloadUrl);
            showToast(`Opening ${label} download...`);
        } catch {
            try {
                await Linking.openURL(url);
                showToast(`Opening ${label}...`);
            } catch {
                await Clipboard.setStringAsync(url);
                showToast(`Copied ${label} link to clipboard!`);
            }
        }
    };

    const assembledVideoPlayer = useVideoPlayer(expandedSteps[5] ? (status?.videoUrl || '') : '', player => {
        player.loop = false;
    });

    const reviewModalVideoPlayer = useVideoPlayer(showMasterModal ? (status?.videoUrl || '') : '', player => {
        player.loop = false;
    });

    const activeSceneUrl = expandedSteps[4] ? ((status?.sceneUrls && status.sceneUrls[selectedRenderScene]) || '') : '';
    const sceneVideoPlayer = useVideoPlayer(activeSceneUrl, player => {
        player.loop = true;
    });

    // Never fall back to voiceoverUrls[0]: playing scene 0's audio under another scene's transcript misleads users.
    const activeVoAudioUrl = (status?.voiceoverUrls && status.voiceoverUrls[selectedVoScene]) || '';
    const voAudioPlayer = useAudioPlayer(activeVoAudioUrl || null);
    const voAudioStatus = useAudioPlayerStatus(voAudioPlayer);

    const closeMasterModal = useCallback(() => {
        try {
            reviewModalVideoPlayer.pause();
        } catch {}
        setShowMasterModal(false);
    }, [reviewModalVideoPlayer]);

    const toggleStep = useCallback((stepNumber: number) => {
        setExpandedSteps(prev => {
            const nextVal = !prev[stepNumber];
            if (!nextVal) {
                if (stepNumber === 3) {
                    try { voAudioPlayer.pause(); } catch {}
                } else if (stepNumber === 4) {
                    try { sceneVideoPlayer.pause(); } catch {}
                } else if (stepNumber === 5) {
                    try { assembledVideoPlayer.pause(); } catch {}
                }
            }
            return {
                ...prev,
                [stepNumber]: nextVal,
            };
        });
    }, [sceneVideoPlayer, voAudioPlayer, assembledVideoPlayer]);

    useEffect(() => {
        try {
            if (showMasterModal && status?.videoUrl) {
                reviewModalVideoPlayer.play();
            } else {
                reviewModalVideoPlayer.pause();
            }
        } catch {}
    }, [showMasterModal, status?.videoUrl, reviewModalVideoPlayer]);

    useEffect(() => {
        return () => {
            try { assembledVideoPlayer.pause(); } catch {}
            try { reviewModalVideoPlayer.pause(); } catch {}
            try { sceneVideoPlayer.pause(); } catch {}
            try { voAudioPlayer.pause(); } catch {}
        };
    }, [assembledVideoPlayer, reviewModalVideoPlayer, sceneVideoPlayer, voAudioPlayer]);

    if (loading && !status) {
        return (
            <View style={styles.loadingContainer}>
                <SkeletonLoader variant="pipeline" />
            </View>
        );
    }

    if (!status) {
        return (
            <View style={styles.emptyContainer}>
                <Ionicons name="git-network-outline" size={48} color={colors.sandstone} />
                <Text style={styles.emptyTitle}>No Pipeline Status Available</Text>
                <Text style={styles.emptySubtitle}>
                    No active or recent pipeline execution recorded in the system.
                </Text>
                <TouchableOpacity style={styles.emptyRefreshBtn} onPress={() => fetchPipeline(false)}>
                    <Ionicons name="refresh" size={14} color={colors.primaryForeground} />
                    <Text style={styles.emptyRefreshBtnText}>Refresh</Text>
                </TouchableOpacity>
            </View>
        );
    }

    const activeData = status;
    const narrations = activeData.sceneNarrations || [];
    const voUrls = activeData.voiceoverUrls || [];
    const voReadyCount = voUrls.filter(Boolean).length;
    const isVoRunning = activeData.jobs?.generateVoiceover === 'running';
    const isVoSuccess = activeData.jobs?.generateVoiceover === 'success';
    const isVoFailed = activeData.jobs?.generateVoiceover === 'failure';
    const voScenesCount = isVoRunning
        ? Math.max(voUrls.length, narrations.length)
        : isVoSuccess
        ? Math.max(voUrls.length, narrations.length)
        : voUrls.length;
    const safeVoScene = voScenesCount > 0 ? Math.min(selectedVoScene, voScenesCount - 1) : 0;
    const currentNarration = narrations[selectedScriptScene] ?? '';
    const currentVoNarration = narrations[safeVoScene] ?? '';
    const currentVoAudioUrl = voUrls[safeVoScene] || '';

    // Deduplicate shorts by shortIndex so rerun updates the existing short entry
    const isShortDone = (s: ShortResult) => s.status !== 'failure' && (s.status === 'success' || Boolean(s.youtubeId || s.videoUrl));
    const uniqueShortsMap = new Map<number, ShortResult>();
    for (const s of (activeData.shorts || [])) {
        const idx = s.shortIndex ?? 0;
        const existing = uniqueShortsMap.get(idx);
        if (!existing || !isShortDone(existing) || isShortDone(s)) {
            uniqueShortsMap.set(idx, s);
        }
    }
    const rawShortsList = Array.from(uniqueShortsMap.values()).sort((a, b) => (a.shortIndex ?? 0) - (b.shortIndex ?? 0));
    const shortHooks = activeData.shortHooks || [];
    const shortCaptions = activeData.shortCaptions || [];
    const shortsCount = Math.max(rawShortsList.length, shortHooks.length, shortCaptions.length);
    const shortsList: ShortResult[] = rawShortsList.length > 0
        ? rawShortsList
        : Array.from({ length: shortsCount }, (_, idx) => ({
            shortIndex: idx,
            shortId: `short-${idx}`,
            youtubeId: '',
            caption: shortCaptions[idx] || '',
            status: activeData.jobs?.shortsProcessing === 'running' ? 'running' : undefined,
        }));
    const succeededShortsCount = shortsList.filter(s => s.status !== 'failure' && (s.youtubeId || s.videoUrl)).length;
    const failedShortsCount = shortsList.filter(s => s.status === 'failure').length;
    const runningShortsCount = shortsList.filter(s => s.status === 'running').length;
    const activeShort = shortsList[selectedShortIndex] || shortsList[0];
    const actualShortIndex = activeShort?.shortIndex ?? selectedShortIndex;
    const activeHook = (shortHooks && shortHooks[actualShortIndex]) || (activeShort ? `Short #${actualShortIndex + 1}` : '');

    const scriptShorts = (activeData.scriptData as any)?.shorts || (activeData.scriptData as any)?.script?.shorts;
    const activeCaption = (activeShort as any)?.caption
        || (shortCaptions && shortCaptions[actualShortIndex])
        || (Array.isArray(scriptShorts) && (scriptShorts[actualShortIndex]?.instagramCaption || scriptShorts[actualShortIndex]?.caption))
        || '';

    const currentVoAudioDuration = voAudioStatus.duration && voAudioStatus.duration > 0 ? voAudioStatus.duration : 0;
    const currentVoAudioTime = voAudioStatus.currentTime ?? 0;
    const isVoAudioPlaying = voAudioStatus.playing;

    const toggleVoAudio = () => {
        if (!activeVoAudioUrl) {
            showToast('No audio file found for this scene');
            return;
        }
        if (isVoAudioPlaying) {
            voAudioPlayer.pause();
        } else {
            voAudioPlayer.play();
        }
    };

    const handleAudioSeek = (progressRatio: number) => {
        if (currentVoAudioDuration > 0 && voAudioPlayer) {
            voAudioPlayer.seekTo(progressRatio * currentVoAudioDuration);
        }
    };

    const progress = activeData.progress
        ? interpolatePipelineSummary(activeData.progress, liveNowMs)
        : undefined;
    const jobsRecord = activeData.jobs || ({} as Record<string, JobResult>);
    const completedJobsCount = progress?.overall.completedStages ?? Object.values(jobsRecord).filter(v => v === 'success').length;
    const runningJobsCount = progress?.overall.runningStages ?? Object.values(jobsRecord).filter(v => v === 'running').length;
    const failedJobsCount = progress?.overall.failedStages ?? Object.values(jobsRecord).filter(v => v === 'failure').length;
    const skippedJobsCount = (progress?.overall.skippedStages ?? 0) + (progress?.overall.blockedStages ?? 0) || Object.values(jobsRecord).filter(v => v === 'skipped' || v === 'cancelled').length;
    const totalStagesCount = progress?.overall.totalStages ?? 8;

    const overallDisplayPct = progress?.overall.displayPct ?? (completedJobsCount / 8) * 100;
    const overallVerifiedPct = progress?.overall.verifiedPct ?? overallDisplayPct;
    const overallEstimatedPct = progress?.overall.estimatedPct ?? 0;

    // Re-run is only available when no stage is still running and the pipeline has failed
    const isPipelineRunningState =
        runningJobsCount > 0 ||
        (progress?.shortsProgress?.running ?? 0) > 0 ||
        progress?.overallStatus === 'running' ||
        activeData.overallStatus === 'running';
    const isPipelineFailedState =
        !isPipelineRunningState &&
        (failedJobsCount > 0 || activeData.overallStatus === 'failure' || progress?.overallStatus === 'partial_failure');
    const isPipelineFailed = isPipelineFailedState && completedJobsCount < totalStagesCount;
    const isAssembleComplete = (progress?.stages?.assembleLongForm?.status ?? activeData.jobs?.assembleLongForm) === 'success';
    const isUploadComplete = (progress?.stages?.uploadYoutube?.status ?? activeData.jobs?.uploadYoutube) === 'success';

    const isLongFormPublished = (): boolean => {
        if (!activeData.youtubeId) return false;
        const now = Date.now();
        if (activeData.scheduledPublishTime) {
            const pubTime = new Date(activeData.scheduledPublishTime).getTime();
            if (!isNaN(pubTime)) return now >= pubTime;
        }
        if (activeData.ranAt) {
            try {
                const runDate = new Date(activeData.ranAt);
                const istOffsetMs = 5.5 * 60 * 60 * 1000;
                const istRun = new Date(runDate.getTime() + istOffsetMs);
                const [hStr, mStr] = (longFormScheduleTime || '18:30').split(':');
                const targetHours = parseInt(hStr, 10) || 18;
                const targetMins = parseInt(mStr, 10) || 30;

                const istScheduled = new Date(istRun);
                istScheduled.setUTCHours(targetHours, targetMins, 0, 0);
                const utcScheduledTimeMs = istScheduled.getTime() - istOffsetMs;
                return now >= utcScheduledTimeMs;
            } catch {}
        }
        return false;
    };
    const isYtPublished = isLongFormPublished();

    const getOverallStatusBadge = () => {
        if (isPipelineFailedState) {
            return {
                status: 'failure' as const,
                label: 'Pipeline Failed',
                pillBg: 'rgba(248, 113, 113, 0.12)',
                pillBorder: 'rgba(248, 113, 113, 0.35)',
                textColor: colors.failed,
                dotColor: colors.failed,
                iconName: 'alert-circle' as keyof typeof Ionicons.glyphMap,
            };
        }
        if (isPipelineRunningState) {
            return {
                status: 'running' as const,
                label: 'Pipeline In Progress',
                pillBg: 'rgba(251, 191, 36, 0.12)',
                pillBorder: 'rgba(251, 191, 36, 0.35)',
                textColor: colors.running,
                dotColor: colors.running,
                iconName: 'sync' as keyof typeof Ionicons.glyphMap,
            };
        }
        return {
            status: 'success' as const,
            label: 'Pipeline Succeeded',
            pillBg: 'rgba(74, 222, 128, 0.12)',
            pillBorder: 'rgba(74, 222, 128, 0.35)',
            textColor: colors.success,
            dotColor: colors.success,
            iconName: 'checkmark-circle' as keyof typeof Ionicons.glyphMap,
        };
    };

    const overallBadge = getOverallStatusBadge();

    return (
        <View style={styles.container}>
            <ScrollView
                style={styles.scroll}
                contentContainerStyle={styles.scrollContent}
                refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.sandstone} />}
                showsVerticalScrollIndicator={false}
            >
                {/* ─── Hero Episode Header ─── */}
                <LinearGradient
                    colors={gradients.hero}
                    style={styles.heroCard}
                >
                    <View style={styles.heroHeaderRow}>
                        <Text style={styles.heroSeriesTag} numberOfLines={1}>
                            {extractSeries(activeData.videoTitle)}
                        </Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                            {isReconnecting ? (
                                <View style={[styles.heroRuntimeBadge, { borderColor: colors.running }]}>
                                    <Text style={[styles.heroRuntimeText, { color: colors.running }]}>Reconnecting...</Text>
                                </View>
                            ) : null}
                            {(progress?.overall.lastUpdatedAt || activeData.ranAt) ? (
                                <View style={styles.heroRuntimeBadge}>
                                    <Text style={styles.heroRuntimeText}>{formatIST(progress?.overall.lastUpdatedAt || activeData.ranAt)}</Text>
                                </View>
                            ) : null}
                        </View>
                    </View>

                    <Text style={styles.heroTitle}>
                        {activeData.videoTitle}
                    </Text>

                    <View style={styles.heroStatusRow}>
                        <View
                            style={[
                                styles.statusPill,
                                {
                                    backgroundColor: overallBadge.pillBg,
                                    borderColor: overallBadge.pillBorder,
                                },
                            ]}
                        >
                            {overallBadge.status === 'running' ? (
                                <SpinningStatusIcon size={12} color={colors.running} name="sync" />
                            ) : (
                                <Ionicons name={overallBadge.iconName} size={13} color={overallBadge.dotColor} />
                            )}
                            <Text style={[styles.statusPillText, { color: overallBadge.textColor }]}>
                                {overallBadge.label}
                            </Text>
                        </View>
                        <View style={styles.heroPctBadge}>
                            <Text style={styles.heroPctBadgeText}>{formatProgressPct(overallDisplayPct, isPipelineRunningState)}</Text>
                        </View>
                        <Text style={styles.heroStagesComplete}>
                            {completedJobsCount} of {totalStagesCount} Stages
                        </Text>
                    </View>

                    <View style={{ marginTop: spacing.md, gap: 6 }}>
                        <MobileDualProgressBar
                            verifiedPct={overallVerifiedPct}
                            estimatedPct={overallEstimatedPct}
                            status={progress?.overallStatus || activeData.overallStatus}
                            isStale={progress?.overall.hasStaleWorker}
                            height={7}
                        />
                        <View style={styles.innerBoxMetaRow}>
                            <Text style={styles.innerBoxMetaMono}>
                                {overallEstimatedPct > 0
                                    ? `${Math.round(overallVerifiedPct)}% verified · ~${Math.round(overallEstimatedPct)}% est.`
                                    : `${Math.round(overallVerifiedPct)}% verified`}
                                {activeData.runId ? ` · Run #${activeData.runId}` : ''}
                            </Text>
                            {progress?.overall.hasStaleWorker ? (
                                <Text style={[styles.innerBoxMetaMono, { color: colors.running }]}>Stale heartbeat</Text>
                            ) : null}
                        </View>
                        {progress?.overall.activeActivities && progress.overall.activeActivities.length > 0 ? (
                            <Text style={[styles.stepSubtitle, { color: colors.sandstoneLight }]} numberOfLines={1}>
                                {progress.overall.activeActivities[0]}
                            </Text>
                        ) : null}
                    </View>

                    {(isPipelineFailed || (isAssembleComplete && activeData.videoUrl)) ? (
                        <View style={styles.heroActionsRow}>
                            {isPipelineFailed ? (
                                <TouchableOpacity
                                    style={styles.heroSecondaryBtn}
                                    onPress={handleRerun}
                                    activeOpacity={0.8}
                                    disabled={rerunning}
                                >
                                    {rerunning ? (
                                        <SpinningStatusIcon size={15} color={colors.sandstone} name="refresh" />
                                    ) : (
                                        <Ionicons name="refresh" size={15} color={colors.sandstone} />
                                    )}
                                    <Text style={styles.heroSecondaryBtnText}>
                                        {rerunning ? 'Re-running...' : 'Re-run Failed Jobs'}
                                    </Text>
                                </TouchableOpacity>
                            ) : null}

                            {isAssembleComplete && activeData.videoUrl ? (
                                <TouchableOpacity
                                    style={styles.heroPrimaryBtn}
                                    onPress={() => setShowMasterModal(true)}
                                    activeOpacity={0.8}
                                >
                                    <Ionicons name="play-circle" size={17} color={colors.primaryForeground} />
                                    <Text style={styles.heroPrimaryBtnText}>Review Master</Text>
                                </TouchableOpacity>
                            ) : null}
                        </View>
                    ) : null}
                </LinearGradient>

                {/* ─── Pipeline Legend Bar ─── */}
                <View style={styles.legendSection}>
                    <View style={styles.legendHeaderRow}>
                        <Text style={styles.legendTitle}>CONNECTED EXECUTION PIPELINE</Text>
                        <Text style={styles.legendCount}>8 Steps Active</Text>
                    </View>

                    <View style={styles.legendChipsRow}>
                        <View style={[styles.legendChip, { borderColor: 'rgba(74, 222, 128, 0.25)', backgroundColor: 'rgba(74, 222, 128, 0.1)' }]}>
                            <View style={[styles.legendDot, { backgroundColor: colors.success }]} />
                            <Text
                                style={[styles.legendChipText, { color: colors.success }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.75}
                            >
                                Completed ({completedJobsCount})
                            </Text>
                        </View>
                        <View style={[styles.legendChip, { borderColor: 'rgba(251, 191, 36, 0.25)', backgroundColor: 'rgba(251, 191, 36, 0.1)' }]}>
                            <View style={[styles.legendDot, { backgroundColor: colors.running }]} />
                            <Text
                                style={[styles.legendChipText, { color: colors.running }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.75}
                            >
                                Running ({runningJobsCount})
                            </Text>
                        </View>
                        <View style={[styles.legendChip, { borderColor: 'rgba(248, 113, 113, 0.25)', backgroundColor: 'rgba(248, 113, 113, 0.1)' }]}>
                            <View style={[styles.legendDot, { backgroundColor: colors.failed }]} />
                            <Text
                                style={[styles.legendChipText, { color: colors.failed }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.75}
                            >
                                Failed ({failedJobsCount})
                            </Text>
                        </View>
                        <View style={[styles.legendChip, { borderColor: 'rgba(113, 113, 122, 0.25)', backgroundColor: 'rgba(113, 113, 122, 0.1)' }]}>
                            <View style={[styles.legendDot, { backgroundColor: colors.skipped }]} />
                            <Text
                                style={[styles.legendChipText, { color: colors.skipped }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.75}
                            >
                                Skipped ({skippedJobsCount})
                            </Text>
                        </View>
                    </View>
                </View>

                {/* ─── Connected 8-Step Pipeline Rail Graph ─── */}
                <View style={styles.railGraphContainer}>
                    {/* Continuous Spine Line */}
                    <View style={styles.spineLine} />

                    <View style={styles.stepsList}>
                        {/* ─── STEP 1: Populate Ideas ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.populateIdeas?.status ?? activeData.jobs?.populateIdeas) }]}>
                                {renderStatusNodeIcon(progress?.stages?.populateIdeas?.status ?? activeData.jobs?.populateIdeas)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(1)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>01. Populate Ideas</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.populateIdeas?.currentActivity || 'Topic Ingestion & Queue Dispatch'}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.populateIdeas, progress?.stages?.populateIdeas)}
                                        <Ionicons
                                            name={expandedSteps[1] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.populateIdeas?.verifiedPct ?? (activeData.jobs?.populateIdeas === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.populateIdeas?.estimatedPct ?? 0}
                                    status={progress?.stages?.populateIdeas?.status ?? activeData.jobs?.populateIdeas}
                                    isStale={progress?.stages?.populateIdeas?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[1] ? (
                                    <View style={styles.stepInnerBox}>
                                        <View style={styles.innerBoxMetaRow}>
                                            <Text style={styles.innerBoxMetaMono}>Target Queue: video:ideas</Text>
                                            {activeData.ranAt ? (
                                                <Text style={styles.innerBoxMetaSync}>{formatIST(activeData.ranAt)}</Text>
                                            ) : null}
                                        </View>
                                        {activeData.ideasAdded && activeData.ideasAdded.length > 0 ? (
                                            <View style={{ marginTop: 4 }}>
                                                <Text style={styles.innerBoxParagraph}>
                                                    <Text style={styles.innerBoxHighlight}>Ideas Added to Queue Today ({activeData.ideasAdded.length}):</Text>
                                                </Text>
                                                <View style={{ gap: 6, marginTop: 6 }}>
                                                    {activeData.ideasAdded.map((idea, idx) => (
                                                        <View
                                                            key={idx}
                                                            style={{
                                                                flexDirection: 'row',
                                                                alignItems: 'flex-start',
                                                                backgroundColor: colors.surfaceRecessed,
                                                                borderRadius: 6,
                                                                paddingHorizontal: 8,
                                                                paddingVertical: 6,
                                                                gap: 8,
                                                                borderWidth: 1,
                                                                borderColor: colors.borderHairline,
                                                            }}
                                                        >
                                                            <Text style={[styles.innerBoxMetaMono, { color: colors.sandstone, marginTop: 1 }]}>
                                                                {String(idx + 1).padStart(2, '0')}
                                                            </Text>
                                                            <Text style={{ flex: 1, fontSize: 12, fontWeight: typography.fontWeightMedium, color: colors.linen, lineHeight: 16 }}>
                                                                {idea}
                                                            </Text>
                                                        </View>
                                                    ))}
                                                </View>
                                            </View>
                                        ) : (
                                            <Text style={[styles.innerBoxParagraph, { marginTop: 4, color: colors.linenMuted }]}>
                                                <Text style={styles.innerBoxHighlight}>Ideas Added Today: </Text>
                                                None (Queue was already healthy; no new ideas needed to be added today)
                                            </Text>
                                        )}
                                    </View>
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 2: Generate Script ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.generateScript?.status ?? activeData.jobs?.generateScript) }]}>
                                {renderStatusNodeIcon(progress?.stages?.generateScript?.status ?? activeData.jobs?.generateScript)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(2)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>02. Generate Script</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.generateScript?.currentActivity ||
                                                (narrations.length > 0 ? `${narrations.length} scenes structured` : 'Script generation')}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.generateScript, progress?.stages?.generateScript)}
                                        <Ionicons
                                            name={expandedSteps[2] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.generateScript?.verifiedPct ?? (activeData.jobs?.generateScript === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.generateScript?.estimatedPct ?? 0}
                                    status={progress?.stages?.generateScript?.status ?? activeData.jobs?.generateScript}
                                    isStale={progress?.stages?.generateScript?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[2] ? (
                                    <>
                                        {activeData.videoTitle ? (
                                            <View style={[styles.stepInnerBox, { marginTop: 4 }]}>
                                                <Text style={styles.innerBoxParagraph}>
                                                    <Text style={styles.innerBoxHighlight}>Episode Title: </Text>
                                                    {activeData.videoTitle}
                                                </Text>
                                                {activeData.description ? (
                                                    <Text style={[styles.innerBoxParagraph, { marginTop: 4 }]}>
                                                        <Text style={styles.innerBoxHighlight}>Premise: </Text>
                                                        {activeData.description}
                                                    </Text>
                                                ) : null}
                                            </View>
                                        ) : null}

                                        {narrations.length > 0 && (
                                            <View style={styles.accordionBody}>
                                                {/* Scene Tabs */}
                                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabStrip}>
                                                    {narrations.map((_, idx) => (
                                                        <TouchableOpacity
                                                            key={idx}
                                                            style={[styles.sceneTab, selectedScriptScene === idx && styles.sceneTabActive]}
                                                            onPress={() => setSelectedScriptScene(idx)}
                                                            activeOpacity={0.7}
                                                        >
                                                            <Text style={[styles.sceneTabText, selectedScriptScene === idx && styles.sceneTabTextActive]}>
                                                                Scene {idx + 1}
                                                            </Text>
                                                        </TouchableOpacity>
                                                    ))}
                                                </ScrollView>

                                                {/* Narration Box */}
                                                <View style={styles.stepInnerBox}>
                                                    <View style={styles.innerBoxMetaRow}>
                                                        <Text style={styles.sceneTitleHighlight}>Scene 0{selectedScriptScene + 1}</Text>
                                                        <Text style={styles.innerBoxMetaMono}>
                                                            {currentNarration.split(' ').filter(Boolean).length} words
                                                        </Text>
                                                    </View>
                                                    <Text style={styles.innerBoxParagraph}>{currentNarration}</Text>
                                                </View>
                                            </View>
                                        )}
                                    </>
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 3: Voiceover Synthesis ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.generateVoiceover?.status ?? activeData.jobs?.generateVoiceover) }]}>
                                {renderStatusNodeIcon(progress?.stages?.generateVoiceover?.status ?? activeData.jobs?.generateVoiceover)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(3)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>03. Voiceover Synthesis</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.generateVoiceover?.currentActivity ||
                                                (isVoRunning
                                                    ? (voReadyCount > 0
                                                        ? `Synthesizing • ${voReadyCount} of ${narrations.length || 7} scenes ready`
                                                        : 'Neural Speech Audio Synthesis in progress...')
                                                    : isVoSuccess
                                                    ? `${voReadyCount || narrations.length} scene audio tracks synthesized`
                                                    : isVoFailed
                                                    ? 'Voiceover synthesis failed'
                                                    : 'Neural Speech Audio Synthesis')}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.generateVoiceover, progress?.stages?.generateVoiceover)}
                                        <Ionicons
                                            name={expandedSteps[3] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.generateVoiceover?.verifiedPct ?? (activeData.jobs?.generateVoiceover === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.generateVoiceover?.estimatedPct ?? 0}
                                    status={progress?.stages?.generateVoiceover?.status ?? activeData.jobs?.generateVoiceover}
                                    isStale={progress?.stages?.generateVoiceover?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[3] ? (
                                    isVoRunning && voReadyCount === 0 ? (
                                        <View style={styles.stepInnerBox}>
                                            <View style={styles.innerBoxMetaRow}>
                                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                                    <ActivityIndicator size="small" color={colors.running} />
                                                    <Text style={[styles.sceneTitleHighlight, { color: colors.running }]}>Synthesis In Progress</Text>
                                                </View>
                                                <View style={styles.engineBadge}>
                                                    <Text style={styles.engineBadgeText}>Neural TTS</Text>
                                                </View>
                                            </View>
                                            <Text style={[styles.innerBoxParagraph, { marginTop: 8 }]}>
                                                Generating neural speech audio for {narrations.length > 0 ? `${narrations.length} scenes` : 'episode scenes'}. Audio tracks and transcripts will become available for playback here as each scene completes.
                                            </Text>
                                        </View>
                                    ) : voScenesCount > 0 ? (
                                        <>
                                            {isVoRunning && (
                                                <View style={{ marginBottom: 8, paddingHorizontal: 2 }}>
                                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                                        <ActivityIndicator size="small" color={colors.running} />
                                                        <Text style={[styles.innerBoxMetaMono, { color: colors.running }]}>
                                                            Synthesizing remaining scenes ({voReadyCount}/{narrations.length || 7} ready)...
                                                        </Text>
                                                    </View>
                                                </View>
                                            )}
                                            {/* Scene Selector Strip */}
                                            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabStrip}>
                                                {Array.from({ length: voScenesCount }).map((_, idx) => (
                                                    <TouchableOpacity
                                                        key={idx}
                                                        style={[styles.sceneTab, safeVoScene === idx && styles.sceneTabActive]}
                                                        onPress={() => setSelectedVoScene(idx)}
                                                        activeOpacity={0.7}
                                                    >
                                                        <Text style={[styles.sceneTabText, safeVoScene === idx && styles.sceneTabTextActive]}>
                                                            Scene {idx + 1}
                                                        </Text>
                                                    </TouchableOpacity>
                                                ))}
                                            </ScrollView>

                                            {/* Selected Scene Voiceover Details */}
                                            <View style={styles.stepInnerBox}>
                                                <View style={styles.innerBoxMetaRow}>
                                                    <Text style={styles.sceneTitleHighlight}>Scene 0{safeVoScene + 1} • Voiceover Audio</Text>
                                                    <View style={styles.engineBadge}>
                                                        <Text style={styles.engineBadgeText}>
                                                            {currentVoAudioDuration > 0 ? `${Math.round(currentVoAudioDuration)}s • ` : ''}
                                                            {(progress?.stages?.generateVoiceover?.provider || 'neural').toUpperCase()}
                                                        </Text>
                                                    </View>
                                                </View>

                                                {/* Audio Controls & Interactive Waveform */}
                                                <View style={styles.audioControlsRow}>
                                                    <TouchableOpacity
                                                        style={styles.audioPlayBtn}
                                                        onPress={toggleVoAudio}
                                                        activeOpacity={0.8}
                                                    >
                                                        <Ionicons
                                                            name={isVoAudioPlaying ? 'pause' : 'play'}
                                                            size={14}
                                                            color={colors.primaryForeground}
                                                            style={isVoAudioPlaying ? undefined : { marginLeft: 2 }}
                                                        />
                                                    </TouchableOpacity>

                                                    <View style={styles.waveformBarsContainer}>
                                                        {WAVEFORM_HEIGHTS.map((barHeight, bIdx) => {
                                                            const progress = currentVoAudioDuration > 0 ? currentVoAudioTime / currentVoAudioDuration : 0;
                                                            const activeCount = Math.floor(progress * WAVEFORM_HEIGHTS.length);
                                                            const isActive = bIdx <= activeCount && progress > 0;
                                                            return (
                                                                <TouchableOpacity
                                                                    key={bIdx}
                                                                    activeOpacity={0.7}
                                                                    onPress={() => handleAudioSeek((bIdx + 1) / WAVEFORM_HEIGHTS.length)}
                                                                    style={{ paddingVertical: 4, justifyContent: 'center' }}
                                                                >
                                                                    <View
                                                                        style={[
                                                                            styles.waveformBar,
                                                                            { height: barHeight },
                                                                            isActive ? styles.waveformBarActive : styles.waveformBarInactive,
                                                                        ]}
                                                                    />
                                                                </TouchableOpacity>
                                                            );
                                                        })}
                                                    </View>

                                                    <Text style={styles.audioTimeIndicator}>
                                                        {formatAudioTime(currentVoAudioTime)} / {formatAudioTime(currentVoAudioDuration || (currentVoNarration ? Math.ceil(currentVoNarration.split(' ').filter(Boolean).length / 2.5) : 0))}
                                                    </Text>
                                                </View>

                                                {/* Scene Narration Transcript Box */}
                                                <View style={styles.transcriptBox}>
                                                    <View style={styles.innerBoxMetaRow}>
                                                        <Text style={styles.transcriptLabel}>SCENE NARRATION TRANSCRIPT</Text>
                                                        {currentVoNarration ? (
                                                            <Text style={styles.innerBoxMetaMono}>{currentVoNarration.split(' ').filter(Boolean).length} words</Text>
                                                        ) : null}
                                                    </View>
                                                    {currentVoNarration ? (
                                                        <Text style={styles.transcriptText}>"{currentVoNarration}"</Text>
                                                    ) : (
                                                        <Text style={styles.innerBoxParagraph}>Narration synthesized for this scene.</Text>
                                                    )}
                                                </View>

                                                <View style={styles.cardActionsRow}>
                                                    {currentVoNarration ? (
                                                        <TouchableOpacity
                                                            style={styles.cardActionBtnPrimary}
                                                            onPress={() => copyToClipboard(currentVoNarration, `Scene 0${safeVoScene + 1} Transcript`)}
                                                            activeOpacity={0.8}
                                                        >
                                                            <Ionicons name="copy-outline" size={13} color={colors.sandstone} />
                                                            <Text style={styles.cardActionBtnPrimaryText}>Copy Transcript</Text>
                                                        </TouchableOpacity>
                                                    ) : null}

                                                    {currentVoAudioUrl ? (
                                                        <TouchableOpacity
                                                            style={styles.cardActionBtnSecondary}
                                                            onPress={() => copyToClipboard(currentVoAudioUrl, `Scene 0${safeVoScene + 1} Audio Link`)}
                                                            activeOpacity={0.8}
                                                        >
                                                            <Ionicons name="link-outline" size={13} color={colors.sandstone} />
                                                            <Text style={styles.cardActionBtnSecondaryText}>Copy Audio Link</Text>
                                                        </TouchableOpacity>
                                                    ) : null}
                                                </View>
                                            </View>
                                        </>
                                    ) : isVoFailed ? (
                                        <View style={styles.stepInnerBox}>
                                            <View style={styles.innerBoxMetaRow}>
                                                <Text style={[styles.sceneTitleHighlight, { color: colors.failed }]}>Synthesis Failed</Text>
                                            </View>
                                            <Text style={[styles.innerBoxParagraph, { marginTop: 6, color: colors.failed }]}>
                                                Voiceover synthesis encountered an error. Tap Re-run Failed Jobs above to retry.
                                            </Text>
                                        </View>
                                    ) : (
                                        <View style={styles.stepInnerBox}>
                                            <Text style={styles.innerBoxParagraph}>Voiceover synthesis pending. Waiting for script generation to complete.</Text>
                                        </View>
                                    )
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 4: Render Scenes ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.renderScenes?.status ?? activeData.jobs?.renderScenes) }]}>
                                {renderStatusNodeIcon(progress?.stages?.renderScenes?.status ?? activeData.jobs?.renderScenes)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(4)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>04. Render Scenes</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.renderScenes?.currentActivity ||
                                                (activeData.sceneUrls && activeData.sceneUrls.length > 0
                                                    ? `${activeData.sceneUrls.length} scenes rendered`
                                                    : 'Deterministic Code & AI Scene Engine')}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.renderScenes, progress?.stages?.renderScenes)}
                                        <Ionicons
                                            name={expandedSteps[4] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.renderScenes?.verifiedPct ?? (activeData.jobs?.renderScenes === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.renderScenes?.estimatedPct ?? 0}
                                    status={progress?.stages?.renderScenes?.status ?? activeData.jobs?.renderScenes}
                                    isStale={progress?.stages?.renderScenes?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[4] ? (
                                    activeData.sceneUrls && activeData.sceneUrls.length > 0 ? (
                                        <>
                                            {/* Scene Selector Strip */}
                                            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabStrip}>
                                                {activeData.sceneUrls.map((url, idx) => {
                                                    const match = url.match(/_scene_scene-(\d+)/i);
                                                    const sceneNum = match ? match[1] : String(idx + 1);
                                                    return (
                                                    <TouchableOpacity
                                                        key={url || idx}
                                                        style={[styles.sceneTab, selectedRenderScene === idx && styles.sceneTabActive]}
                                                        onPress={() => setSelectedRenderScene(idx)}
                                                        activeOpacity={0.7}
                                                    >
                                                        <Text style={[styles.sceneTabText, selectedRenderScene === idx && styles.sceneTabTextActive]}>
                                                            Scene {sceneNum}
                                                        </Text>
                                                    </TouchableOpacity>
                                                    );
                                                })}
                                            </ScrollView>

                                            {/* Video Preview Frame */}
                                            <View style={styles.videoPreviewFrame}>
                                                <VideoView
                                                    player={sceneVideoPlayer}
                                                    style={styles.videoPlayerElement}
                                                    contentFit="contain"
                                                    nativeControls={true}
                                                    allowsFullscreen={true}
                                                />
                                                <View style={styles.videoTopBadge} pointerEvents="none">
                                                    <Ionicons name="film-outline" size={11} color={colors.sandstone} />
                                                    <Text style={styles.videoTopBadgeText}>
                                                        {`Scene ${((activeData.sceneUrls[selectedRenderScene] || '').match(/_scene_scene-(\d+)/i)?.[1] || String(selectedRenderScene + 1)).padStart(2, '0')} Preview`}
                                                    </Text>
                                                </View>
                                            </View>
                                        </>
                                    ) : (
                                        <View style={styles.stepInnerBox}>
                                            <Text style={styles.innerBoxParagraph}>Scenes assembled into long-form master video.</Text>
                                        </View>
                                    )
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 5: Assembled Video ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.assembleLongForm?.status ?? activeData.jobs?.assembleLongForm) }]}>
                                {renderStatusNodeIcon(progress?.stages?.assembleLongForm?.status ?? activeData.jobs?.assembleLongForm)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(5)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>05. Assembled Video</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.assembleLongForm?.currentActivity || 'Master Long-Form Episode'}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.assembleLongForm, progress?.stages?.assembleLongForm)}
                                        <Ionicons
                                            name={expandedSteps[5] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.assembleLongForm?.verifiedPct ?? (activeData.jobs?.assembleLongForm === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.assembleLongForm?.estimatedPct ?? 0}
                                    status={progress?.stages?.assembleLongForm?.status ?? activeData.jobs?.assembleLongForm}
                                    isStale={progress?.stages?.assembleLongForm?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[5] ? (
                                    isAssembleComplete && activeData.videoUrl ? (
                                        <View style={styles.videoPlayerFrame}>
                                            <VideoView
                                                player={assembledVideoPlayer}
                                                style={styles.videoPlayerElement}
                                                contentFit="contain"
                                                nativeControls={true}
                                                allowsFullscreen={true}
                                            />
                                            <View style={styles.videoTopBadge} pointerEvents="none">
                                                <Ionicons name="videocam-outline" size={11} color={colors.sandstone} />
                                                <Text style={styles.videoTopBadgeText} numberOfLines={1}>
                                                    {activeData.videoId}.mp4
                                                </Text>
                                            </View>
                                            <View style={styles.blockTopRightRow}>
                                                <TouchableOpacity
                                                    style={styles.blockTopRightBtn}
                                                    onPress={() => copyToClipboard(activeData.videoUrl!, 'Master Video Link')}
                                                    activeOpacity={0.8}
                                                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                                >
                                                    <Ionicons name="link-outline" size={13} color={colors.sandstone} />
                                                </TouchableOpacity>
                                                <TouchableOpacity
                                                    style={styles.blockTopRightBtn}
                                                    onPress={() => handleDownload(activeData.videoUrl!, 'Master Video')}
                                                    activeOpacity={0.8}
                                                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                                >
                                                    <Ionicons name="download-outline" size={13} color={colors.sandstone} />
                                                </TouchableOpacity>
                                            </View>
                                        </View>
                                    ) : (
                                        <View style={styles.stepInnerBox}>
                                            <Text style={styles.innerBoxParagraph}>Master video assembly in progress or not uploaded.</Text>
                                        </View>
                                    )
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 6: Thumbnail ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.generateThumbnail?.status ?? activeData.jobs?.generateThumbnail) }]}>
                                {renderStatusNodeIcon(progress?.stages?.generateThumbnail?.status ?? activeData.jobs?.generateThumbnail)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(6)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>06. Generated Thumbnail</Text>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                                            <Text style={styles.stepSubtitle} numberOfLines={1}>
                                                {progress?.stages?.generateThumbnail?.currentActivity || 'Episode Cover Artwork'}
                                            </Text>
                                            {((activeData.thumbnailVariations && activeData.thumbnailVariations.length > 1) || false) && (
                                                <View style={styles.variationsCountBadge}>
                                                    <Text style={styles.variationsCountText}>
                                                        {activeData.thumbnailVariations!.length} VARIATIONS
                                                    </Text>
                                                </View>
                                            )}
                                        </View>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.generateThumbnail, progress?.stages?.generateThumbnail)}
                                        <Ionicons
                                            name={expandedSteps[6] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.generateThumbnail?.verifiedPct ?? (activeData.jobs?.generateThumbnail === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.generateThumbnail?.estimatedPct ?? 0}
                                    status={progress?.stages?.generateThumbnail?.status ?? activeData.jobs?.generateThumbnail}
                                    isStale={progress?.stages?.generateThumbnail?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[6] ? (
                                    (() => {
                                        const variationsList = (activeData.thumbnailVariations && activeData.thumbnailVariations.length > 0)
                                            ? activeData.thumbnailVariations
                                            : (activeData.thumbnailUrl ? [activeData.thumbnailUrl] : []);
                                        const activeThumbUrl = selectedThumbnailUrl || activeData.selectedThumbnailUrl || activeData.thumbnailUrl;

                                        const getArchetypeBadgeInfo = (thumbItem: any, index: number) => {
                                            let rawArch = typeof thumbItem === 'object' && thumbItem?.archetype ? thumbItem.archetype : '';
                                            const uri = typeof thumbItem === 'string' ? thumbItem : (thumbItem?.url || '');
                                            if (!rawArch && uri) {
                                                if (uri.includes('split_comparison') || uri.includes('-split-')) rawArch = 'split_comparison';
                                                else if (uri.includes('code_terminal') || uri.includes('-code-')) rawArch = 'code_terminal_bug';
                                                else if (uri.includes('metric_showdown') || uri.includes('-metric-')) rawArch = 'metric_showdown';
                                                else if (uri.includes('cinematic_focal') || uri.includes('-cinematic-')) rawArch = 'cinematic_focal_hero';
                                            }
                                            if (!rawArch) {
                                                const order = ['split_comparison', 'code_terminal_bug', 'metric_showdown', 'cinematic_focal_hero'];
                                                rawArch = order[index % order.length];
                                            }
                                            const metaMap: Record<string, { label: string; icon: keyof typeof Ionicons.glyphMap }> = {
                                                split_comparison: { label: 'Split Comparison', icon: 'git-compare-outline' },
                                                code_terminal_bug: { label: 'Code Terminal', icon: 'terminal-outline' },
                                                metric_showdown: { label: 'Metric Showdown', icon: 'trending-up-outline' },
                                                cinematic_focal_hero: { label: 'Cinematic Hero', icon: 'sparkles-outline' },
                                            };
                                            return metaMap[rawArch] || {
                                                label: rawArch.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()),
                                                icon: 'image-outline',
                                            };
                                        };

                                        return variationsList.length > 0 ? (
                                            <View style={styles.thumbnailSectionBody}>
                                                {/* Variations Gallery */}
                                                <View style={styles.variationsList}>
                                                    {variationsList.map((thumbItem, idx) => {
                                                        const thumbUri = typeof thumbItem === 'string' ? thumbItem : thumbItem.url;
                                                        const isActive = activeThumbUrl ? activeThumbUrl === thumbUri : idx === 0;
                                                        const isInAbTest = abCandidates.includes(thumbUri);
                                                        const isSetting = settingActiveThumb === thumbUri;
                                                        const archInfo = getArchetypeBadgeInfo(thumbItem, idx);

                                                        return (
                                                            <View
                                                                key={`thumb_var_${idx}`}
                                                                style={[
                                                                    styles.variationCard,
                                                                    isActive && styles.variationCardActive,
                                                                ]}
                                                            >
                                                                {/* Thumbnail Image Container */}
                                                                <View style={styles.thumbnailContainer}>
                                                                    <Image source={{ uri: thumbUri }} style={styles.thumbnailImg} resizeMode="cover" />

                                                                    {/* Top Left Badges */}
                                                                    <View style={styles.thumbTopLeftBadges}>
                                                                        {isActive ? (
                                                                            <View style={styles.activePillBadge}>
                                                                                <Ionicons name="checkmark-circle" size={11} color={colors.sandstone} />
                                                                                <Text style={styles.activePillBadgeText}>ACTIVE</Text>
                                                                            </View>
                                                                        ) : (
                                                                            <View style={styles.variationIndexBadge}>
                                                                                <Text style={styles.variationIndexText}>VAR #{idx + 1}</Text>
                                                                            </View>
                                                                        )}
                                                                        <View style={styles.archetypeBadge}>
                                                                            <Ionicons name={archInfo.icon} size={10} color={colors.sandstone} />
                                                                            <Text style={styles.archetypeBadgeText} numberOfLines={1}>
                                                                                {archInfo.label}
                                                                            </Text>
                                                                        </View>
                                                                    </View>

                                                                    {/* Top Right Action Buttons */}
                                                                    <View style={styles.blockTopRightRow}>
                                                                        <TouchableOpacity
                                                                            style={styles.blockTopRightBtn}
                                                                            onPress={() => copyToClipboard(thumbUri, `Thumbnail #${idx + 1} Link`)}
                                                                            activeOpacity={0.8}
                                                                            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                                                        >
                                                                            <Ionicons name="link-outline" size={13} color={colors.sandstone} />
                                                                        </TouchableOpacity>
                                                                        <TouchableOpacity
                                                                            style={styles.blockTopRightBtn}
                                                                            onPress={() => handleDownload(thumbUri, `Thumbnail #${idx + 1}`)}
                                                                            activeOpacity={0.8}
                                                                            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                                                        >
                                                                            <Ionicons name="download-outline" size={13} color={colors.sandstone} />
                                                                        </TouchableOpacity>
                                                                    </View>
                                                                </View>

                                                                {/* Action Footer */}
                                                                <View style={styles.variationFooterRow}>
                                                                    {/* Set Active Button */}
                                                                    {isActive ? (
                                                                        <View style={styles.activeStatusTag}>
                                                                            <Ionicons name="radio-button-on" size={12} color={colors.sandstone} />
                                                                            <Text style={styles.activeStatusTagText}>Active</Text>
                                                                        </View>
                                                                    ) : (
                                                                        <TouchableOpacity
                                                                            style={styles.setActiveBtn}
                                                                            onPress={() => handleSetActiveThumbnail(thumbUri)}
                                                                            disabled={isSetting}
                                                                            activeOpacity={0.8}
                                                                        >
                                                                            {isSetting ? (
                                                                                <ActivityIndicator size="small" color={colors.obsidian[950]} />
                                                                            ) : (
                                                                                <>
                                                                                    <Ionicons name="sparkles-outline" size={12} color={colors.obsidian[950]} />
                                                                                    <Text style={styles.setActiveBtnText}>Set Active</Text>
                                                                                </>
                                                                            )}
                                                                        </TouchableOpacity>
                                                                    )}

                                                                    {/* A/B Test Candidate Checkbox */}
                                                                    <TouchableOpacity
                                                                        style={[
                                                                            styles.abCandidateBtn,
                                                                            isInAbTest && styles.abCandidateBtnSelected,
                                                                        ]}
                                                                        onPress={() => toggleAbCandidate(thumbUri)}
                                                                        activeOpacity={0.7}
                                                                    >
                                                                        <Ionicons
                                                                            name={isInAbTest ? 'checkbox' : 'square-outline'}
                                                                            size={14}
                                                                            color={isInAbTest ? colors.sandstone : colors.bone.muted}
                                                                        />
                                                                        <Text
                                                                            style={[
                                                                                styles.abCandidateBtnText,
                                                                                isInAbTest && styles.abCandidateBtnTextSelected,
                                                                            ]}
                                                                        >
                                                                            {isInAbTest ? 'In A/B Test' : '+ A/B Test'}
                                                                        </Text>
                                                                    </TouchableOpacity>
                                                                </View>
                                                            </View>
                                                        );
                                                    })}
                                                </View>

                                                {/* A/B Testing Management Panel */}
                                                <View style={styles.abTestContainer}>
                                                    <TouchableOpacity
                                                        style={styles.abTestHeaderRow}
                                                        onPress={() => setShowAbTestPanel(!showAbTestPanel)}
                                                        activeOpacity={0.8}
                                                    >
                                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                                                            <Ionicons name="flask-outline" size={14} color={colors.sandstone} />
                                                            <Text style={styles.abTestTitle}>A/B Test & Compare</Text>
                                                            {abTestEnabled && (
                                                                <View style={styles.liveTestBadge}>
                                                                    <Text style={styles.liveTestBadgeText}>ACTIVE</Text>
                                                                </View>
                                                            )}
                                                        </View>
                                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                                            <Text style={styles.abCollapsedCountText}>
                                                                {abCandidates.length} selected
                                                            </Text>
                                                            <Ionicons
                                                                name={showAbTestPanel ? 'chevron-up' : 'chevron-down'}
                                                                size={14}
                                                                color={colors.linenMuted}
                                                            />
                                                        </View>
                                                    </TouchableOpacity>

                                                    {showAbTestPanel && (
                                                        <View style={styles.abTestBody}>
                                                            {/* Purpose & Guidance text */}
                                                            <Text style={styles.abTestDescription}>
                                                                Select 2 to 4 thumbnails above to rotate on YouTube and discover the highest CTR.
                                                            </Text>

                                                            {/* Toggle Enabled Row */}
                                                            <View style={styles.abTestToggleRow}>
                                                                <View style={{ flex: 1, paddingRight: spacing.sm }}>
                                                                    <Text style={styles.abToggleLabel}>YouTube Rotation</Text>
                                                                    <Text style={styles.abToggleSub}>
                                                                        {abTestEnabled ? 'Live rotation active' : 'Rotation paused'}
                                                                    </Text>
                                                                </View>
                                                                <View style={styles.miniSegmentedRow}>
                                                                    <TouchableOpacity
                                                                        style={[styles.miniSegment, abTestEnabled && styles.miniSegmentActive]}
                                                                        onPress={() => setAbTestEnabled(true)}
                                                                        activeOpacity={0.8}
                                                                    >
                                                                        <Text style={[styles.miniSegmentText, abTestEnabled && styles.miniSegmentTextActive]}>
                                                                            ON
                                                                        </Text>
                                                                    </TouchableOpacity>
                                                                    <TouchableOpacity
                                                                        style={[styles.miniSegment, !abTestEnabled && styles.miniSegmentActiveOff]}
                                                                        onPress={() => setAbTestEnabled(false)}
                                                                        activeOpacity={0.8}
                                                                    >
                                                                        <Text style={[styles.miniSegmentText, !abTestEnabled && styles.miniSegmentTextActiveWhite]}>
                                                                            OFF
                                                                        </Text>
                                                                    </TouchableOpacity>
                                                                </View>
                                                            </View>

                                                            {/* Selected candidates summary & Save button */}
                                                            <View style={styles.abCandidatesSummaryRow}>
                                                                <Text style={styles.abCandidatesCountText}>
                                                                    {abCandidates.length} of {variationsList.length} variations in test
                                                                </Text>
                                                                <TouchableOpacity
                                                                    style={styles.saveAbBtn}
                                                                    onPress={handleSaveAbTest}
                                                                    disabled={savingAbTest}
                                                                    activeOpacity={0.85}
                                                                >
                                                                    {savingAbTest ? (
                                                                        <ActivityIndicator size="small" color={colors.obsidian[950]} />
                                                                    ) : (
                                                                        <>
                                                                            <Ionicons name="checkmark" size={13} color={colors.obsidian[950]} />
                                                                            <Text style={styles.saveAbBtnText}>Save A/B Test</Text>
                                                                        </>
                                                                    )}
                                                                </TouchableOpacity>
                                                            </View>
                                                        </View>
                                                    )}
                                                </View>
                                            </View>
                                        ) : (
                                            <View style={styles.stepInnerBox}>
                                                <Text style={styles.innerBoxParagraph}>Thumbnail generation pending or not available.</Text>
                                            </View>
                                        );
                                    })()
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 7: Upload to YouTube ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.uploadYoutube?.status ?? activeData.jobs?.uploadYoutube) }]}>
                                {renderStatusNodeIcon(progress?.stages?.uploadYoutube?.status ?? activeData.jobs?.uploadYoutube)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(7)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>07. Upload to YouTube</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.uploadYoutube?.currentActivity || 'YouTube API Publication'}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.uploadYoutube, progress?.stages?.uploadYoutube)}
                                        <Ionicons
                                            name={expandedSteps[7] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.uploadYoutube?.verifiedPct ?? (activeData.jobs?.uploadYoutube === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.uploadYoutube?.estimatedPct ?? 0}
                                    status={progress?.stages?.uploadYoutube?.status ?? activeData.jobs?.uploadYoutube}
                                    isStale={progress?.stages?.uploadYoutube?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[7] ? (
                                    isUploadComplete && activeData.youtubeId ? (
                                        <View style={styles.stepInnerBox}>
                                            <View style={styles.innerBoxMetaRow}>
                                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                                    <View style={styles.ytTag}>
                                                        <Text style={styles.ytTagText}>YT</Text>
                                                    </View>
                                                    <Text style={styles.ytLinkText}>
                                                        youtu.be/{activeData.youtubeId}
                                                    </Text>
                                                </View>
                                                <Text style={{ color: isYtPublished ? colors.success : colors.sandstone, fontSize: 10, fontWeight: '600' }}>
                                                    {isYtPublished ? 'Published' : 'Scheduled'}
                                                </Text>
                                            </View>

                                            <View style={styles.cardActionsRow}>
                                                <TouchableOpacity
                                                    style={styles.cardActionBtnPrimary}
                                                    onPress={() => copyToClipboard(`https://youtu.be/${activeData.youtubeId}`, 'YouTube Link')}
                                                    activeOpacity={0.8}
                                                >
                                                    <Ionicons name="copy-outline" size={13} color={colors.sandstone} />
                                                    <Text style={styles.cardActionBtnPrimaryText}>Copy Video Link</Text>
                                                </TouchableOpacity>

                                                <TouchableOpacity
                                                    style={styles.cardActionBtnSecondary}
                                                    onPress={() => Linking.openURL(`https://youtu.be/${activeData.youtubeId}`)}
                                                    activeOpacity={0.8}
                                                >
                                                    <Ionicons name="open-outline" size={13} color={colors.linenDim} />
                                                    <Text style={styles.cardActionBtnSecondaryText}>Open on YouTube</Text>
                                                </TouchableOpacity>
                                            </View>
                                        </View>
                                    ) : (
                                        <View style={styles.stepInnerBox}>
                                            <View style={styles.innerBoxMetaRow}>
                                                <Text style={styles.innerBoxMetaMono}>Target Channel: YouTube</Text>
                                                <Text style={{ color: colors.running, fontSize: 10, fontWeight: '600' }}>
                                                    Scheduled
                                                </Text>
                                            </View>
                                            <Text style={[styles.innerBoxParagraph, { marginTop: 4 }]}>
                                                Scheduled for premiere at {longFormScheduleTime || '18:30'} IST once video assembly completes.
                                            </Text>
                                        </View>
                                    )
                                ) : null}
                            </View>
                        </View>

                        {/* ─── STEP 8: Shorts Packaging ─── */}
                        <View style={styles.stepItem}>
                            <View style={[styles.nodePin, { borderColor: getStatusBorderColor(progress?.stages?.shortsProcessing?.status ?? activeData.jobs?.shortsProcessing) }]}>
                                {renderStatusNodeIcon(progress?.stages?.shortsProcessing?.status ?? activeData.jobs?.shortsProcessing)}
                            </View>
                            <View style={styles.stepCard}>
                                <TouchableOpacity
                                    style={styles.stepHeaderRow}
                                    onPress={() => toggleStep(8)}
                                    activeOpacity={0.7}
                                >
                                    <View style={styles.stepHeaderLeft}>
                                        <Text style={styles.stepTitleText}>08. Shorts Packaging</Text>
                                        <Text style={styles.stepSubtitle} numberOfLines={1}>
                                            {progress?.stages?.shortsProcessing?.currentActivity ||
                                                (shortsList.length > 0
                                                    ? failedShortsCount > 0 && runningShortsCount > 0
                                                        ? `${succeededShortsCount} of ${shortsList.length} Shorts Scheduled (${runningShortsCount} Running, ${failedShortsCount} Failed)`
                                                        : failedShortsCount > 0
                                                            ? `${succeededShortsCount} of ${shortsList.length} Shorts Scheduled (${failedShortsCount} Failed)`
                                                            : `${succeededShortsCount} of ${shortsList.length} Shorts Scheduled`
                                                    : activeData.jobs?.shortsProcessing === 'running'
                                                        ? 'Generating derivative shorts...'
                                                        : 'Shorts processing')}
                                        </Text>
                                    </View>
                                    <View style={styles.stepHeaderRight}>
                                        {renderJobBadge(activeData.jobs?.shortsProcessing, progress?.stages?.shortsProcessing)}
                                        <Ionicons
                                            name={expandedSteps[8] ? 'chevron-up' : 'chevron-down'}
                                            size={16}
                                            color={colors.linenMuted}
                                        />
                                    </View>
                                </TouchableOpacity>
                                <MobileDualProgressBar
                                    verifiedPct={progress?.stages?.shortsProcessing?.verifiedPct ?? (activeData.jobs?.shortsProcessing === 'success' ? 100 : 0)}
                                    estimatedPct={progress?.stages?.shortsProcessing?.estimatedPct ?? 0}
                                    status={progress?.stages?.shortsProcessing?.status ?? activeData.jobs?.shortsProcessing}
                                    isStale={progress?.stages?.shortsProcessing?.heartbeat.state === 'stale'}
                                />

                                {expandedSteps[8] ? (
                                    shortsList.length > 0 ? (
                                        <>
                                            {/* Derivative Reel Carousel Tabs */}
                                            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabStrip}>
                                                {shortsList.map((s, idx) => (
                                                    <TouchableOpacity
                                                        key={s.shortIndex ?? idx}
                                                        style={[
                                                            styles.sceneTab,
                                                            selectedShortIndex === idx && styles.sceneTabActive,
                                                            s.status === 'failure' && { borderColor: 'rgba(248, 113, 113, 0.4)' },
                                                        ]}
                                                        onPress={() => setSelectedShortIndex(idx)}
                                                        activeOpacity={0.7}
                                                    >
                                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                                                            {s.status === 'failure' ? (
                                                                <Ionicons name="close-circle" size={12} color={colors.failed} />
                                                            ) : s.status === 'running' ? (
                                                                <SpinningStatusIcon size={10} color={colors.running} name="sync" />
                                                            ) : (s.youtubeId || s.videoUrl) ? (
                                                                <Ionicons name="checkmark-circle" size={12} color={colors.success} />
                                                            ) : null}
                                                            <Text style={[styles.sceneTabText, selectedShortIndex === idx && styles.sceneTabTextActive, s.status === 'failure' && { color: colors.failed }]}>
                                                                Short {s.shortIndex !== undefined ? s.shortIndex + 1 : idx + 1}
                                                                {typeof s.displayPct === 'number' ? ` · ${Math.round(s.displayPct)}%` : ''}
                                                            </Text>
                                                        </View>
                                                    </TouchableOpacity>
                                                ))}
                                            </ScrollView>

                                            {/* Active Short Detail Card */}
                                            <View style={styles.stepInnerBox}>
                                                <MobileDualProgressBar
                                                    verifiedPct={activeShort?.verifiedPct ?? (activeShort?.status === 'success' ? 100 : 0)}
                                                    estimatedPct={activeShort?.estimatedPct ?? 0}
                                                    status={activeShort?.status as StageStatus}
                                                    height={4}
                                                />
                                                {activeShort?.currentActivity ? (
                                                    <Text style={[styles.innerBoxMetaMono, { color: colors.sandstoneLight }]}>
                                                        {activeShort.currentActivity}
                                                    </Text>
                                                ) : null}
                                                {activeShort?.substeps && activeShort.substeps.length > 0 ? (
                                                    <View style={{ flexDirection: 'row', gap: 6 }}>
                                                        {activeShort.substeps.map((sub) => (
                                                            <View key={sub.id} style={styles.shortSubstepPill}>
                                                                <Text style={styles.shortSubstepLabel}>{sub.label}</Text>
                                                                <Text style={[
                                                                    styles.shortSubstepPct,
                                                                    sub.status === 'success' && { color: colors.success },
                                                                    sub.status === 'failure' && { color: colors.failed },
                                                                    sub.status === 'running' && { color: colors.running },
                                                                ]}>
                                                                    {sub.status === 'success' ? '✓' : `${sub.verifiedPct}%`}
                                                                </Text>
                                                            </View>
                                                        ))}
                                                    </View>
                                                ) : null}
                                                <View style={styles.innerBoxMetaRow}>
                                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                                                        <View style={[styles.shortNumBadge, activeShort?.status === 'failure' && { backgroundColor: 'rgba(248, 113, 113, 0.2)' }]}>
                                                            <Text style={[styles.shortNumBadgeText, activeShort?.status === 'failure' && { color: colors.failed }]}>
                                                                {activeShort?.shortIndex !== undefined ? activeShort.shortIndex + 1 : selectedShortIndex + 1}
                                                            </Text>
                                                        </View>
                                                        <Text style={styles.shortTitleText} numberOfLines={1}>
                                                            {activeHook || `Short #${(activeShort?.shortIndex ?? selectedShortIndex) + 1}`}
                                                        </Text>
                                                    </View>
                                                    {activeShort?.status === 'failure' ? (
                                                        <View style={[styles.stepBadgeSuccess, { backgroundColor: 'rgba(248, 113, 113, 0.15)', borderColor: 'rgba(248, 113, 113, 0.3)' }]}>
                                                            <Text style={[styles.stepBadgeSuccessText, { color: colors.failed }]}>Failed</Text>
                                                        </View>
                                                    ) : activeShort?.status === 'running' ? (
                                                        <View style={[styles.stepBadgeSuccess, { backgroundColor: 'rgba(59, 130, 246, 0.15)', borderColor: 'rgba(59, 130, 246, 0.3)' }]}>
                                                            <Text style={[styles.stepBadgeSuccessText, { color: colors.running }]}>Running</Text>
                                                        </View>
                                                    ) : activeShort?.rank ? (
                                                        <Text style={styles.retentionBadgeText}>Rank #{activeShort.rank}</Text>
                                                    ) : null}
                                                </View>

                                                {activeShort?.status === 'failure' ? (
                                                    <View style={{ backgroundColor: 'rgba(248, 113, 113, 0.1)', padding: 10, borderRadius: borderRadius.sm, borderWidth: 1, borderColor: 'rgba(248, 113, 113, 0.25)', gap: 4 }}>
                                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                                            <Ionicons name="alert-circle" size={15} color={colors.failed} />
                                                            <Text style={{ color: colors.failed, fontWeight: '700', fontSize: 11 }}>Short Generation Failed</Text>
                                                        </View>
                                                        <Text style={{ color: colors.linenDim, fontSize: 11, lineHeight: 16 }}>
                                                            {activeShort.error || 'This short failed during processing. Other derivative shorts completed successfully.'}
                                                        </Text>
                                                    </View>
                                                ) : null}

                                                {/* Caption Preview Box */}
                                                {activeCaption ? (
                                                    <View style={styles.captionBox}>
                                                        <Text style={styles.captionText} numberOfLines={4}>
                                                            "{activeCaption.replace(/\r?\n+/g, ' ')}"
                                                        </Text>
                                                    </View>
                                                ) : null}

                                                {activeShort?.scheduledPublishTime ? (
                                                    <View style={styles.innerBoxMetaRow}>
                                                        <Text style={styles.innerBoxMetaMono}>
                                                            {new Date(activeShort.scheduledPublishTime).getTime() <= Date.now() ? 'Published' : 'Scheduled'}: {formatIST(activeShort.scheduledPublishTime)}
                                                        </Text>
                                                    </View>
                                                ) : null}

                                                {activeShort?.youtubeId ? (
                                                    <TouchableOpacity
                                                        style={styles.innerBoxMetaRow}
                                                        onPress={() => Linking.openURL(`https://youtu.be/${activeShort.youtubeId}`)}
                                                        activeOpacity={0.7}
                                                    >
                                                        <Text style={styles.shortUrlText}>youtu.be/{activeShort.youtubeId}</Text>
                                                        <Ionicons name="open-outline" size={11} color={colors.sandstoneLight} />
                                                    </TouchableOpacity>
                                                ) : null}

                                                <View style={styles.cardActionsRow}>
                                                    <TouchableOpacity
                                                        style={styles.cardActionBtnSecondary}
                                                        onPress={() => {
                                                            if (activeCaption) {
                                                                copyToClipboard(activeCaption, 'Caption');
                                                            } else {
                                                                showToast('No caption available for this short');
                                                            }
                                                        }}
                                                        activeOpacity={0.8}
                                                    >
                                                        <Ionicons name="copy-outline" size={13} color={colors.sandstone} />
                                                        <Text style={styles.cardActionBtnSecondaryText}>Copy Caption</Text>
                                                    </TouchableOpacity>

                                                    {activeShort?.youtubeId ? (
                                                        <TouchableOpacity
                                                            style={styles.cardActionBtnPrimary}
                                                            onPress={() => copyToClipboard(`https://youtu.be/${activeShort.youtubeId}`, 'Short Link')}
                                                            activeOpacity={0.8}
                                                        >
                                                            <Ionicons name="link-outline" size={13} color={colors.sandstone} />
                                                            <Text style={styles.cardActionBtnPrimaryText}>Copy Link</Text>
                                                        </TouchableOpacity>
                                                    ) : activeShort?.videoUrl ? (
                                                        <TouchableOpacity
                                                            style={styles.cardActionBtnPrimary}
                                                            onPress={() => copyToClipboard(activeShort.videoUrl!, 'Short Video Link')}
                                                            activeOpacity={0.8}
                                                        >
                                                            <Ionicons name="link-outline" size={13} color={colors.sandstone} />
                                                            <Text style={styles.cardActionBtnPrimaryText}>Copy Video Link</Text>
                                                        </TouchableOpacity>
                                                    ) : null}
                                                </View>
                                            </View>
                                        </>
                                    ) : (
                                        <View style={styles.stepInnerBox}>
                                            <Text style={styles.innerBoxParagraph}>Shorts not yet processed for this run.</Text>
                                        </View>
                                    )
                                ) : null}
                            </View>
                        </View>
                    </View>
                </View>
            </ScrollView>

            {/* ─── Floating Toast Feedback ─── */}
            <Animated.View style={[styles.floatingToast, { opacity: toastOpacity }]} pointerEvents="none">
                <Ionicons name="checkmark-circle" size={16} color={colors.sandstone} />
                <Text style={styles.floatingToastText}>{toastMessage}</Text>
            </Animated.View>

            {/* ─── Master Review Modal ─── */}
            <Modal
                visible={showMasterModal}
                animationType="fade"
                transparent={true}
                onRequestClose={closeMasterModal}
            >
                <View style={styles.modalBackdrop}>
                    {/* Backdrop touchable to dismiss when clicking outside */}
                    <TouchableWithoutFeedback onPress={closeMasterModal}>
                        <View style={StyleSheet.absoluteFillObject} />
                    </TouchableWithoutFeedback>

                    <View
                        style={[
                            styles.masterModalSheet,
                            {
                                paddingBottom: Math.max(insets.bottom, 16) + spacing.lg,
                                paddingLeft: Math.max(insets.left, spacing.lg),
                                paddingRight: Math.max(insets.right, spacing.lg),
                            },
                        ]}
                    >
                        <View style={styles.logsDrawerHeader}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <Ionicons name="film-outline" size={16} color={colors.sandstone} />
                                <Text style={styles.logsDrawerTitle}>Master Video Player</Text>
                            </View>
                            <TouchableOpacity
                                onPress={closeMasterModal}
                                style={styles.logsCloseBtn}
                                hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                            >
                                <Ionicons name="close" size={18} color={colors.linenDim} />
                            </TouchableOpacity>
                        </View>

                        <View style={styles.fullVideoFrame}>
                            <VideoView
                                player={reviewModalVideoPlayer}
                                style={styles.videoPlayerElement}
                                contentFit="contain"
                                nativeControls={true}
                                allowsFullscreen={true}
                            />
                        </View>

                        <Text style={styles.masterModalCaption} numberOfLines={2}>
                            {activeData.videoTitle}
                        </Text>
                    </View>
                </View>
            </Modal>
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
    },
    loadingContainer: {
        flex: 1,
        backgroundColor: colors.background,
        padding: spacing.lg,
    },
    scroll: {
        flex: 1,
    },
    scrollContent: {
        paddingHorizontal: spacing.lg,
        paddingTop: spacing.md,
        paddingBottom: spacing.xxxl * 2,
    },
    heroCard: {
        borderRadius: borderRadius.lg,
        borderWidth: 1,
        borderColor: colors.border,
        padding: spacing.lg,
        marginBottom: spacing.lg,
        ...shadows.glowSandstone,
    },
    heroHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: spacing.sm,
        marginBottom: spacing.xs + 2,
    },
    heroSeriesTag: {
        fontSize: 11,
        fontWeight: typography.fontWeightSemibold,
        color: colors.sandstone,
        letterSpacing: 0.8,
        flex: 1,
    },
    heroRuntimeBadge: {
        paddingHorizontal: spacing.sm,
        paddingVertical: 2,
        borderRadius: borderRadius.xs,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    heroRuntimeText: {
        fontSize: 10,
        fontWeight: typography.fontWeightMedium,
        color: colors.linenMuted,
    },
    heroTitle: {
        fontSize: typography.fontSizeLg,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
        lineHeight: 24,
        marginVertical: spacing.xs,
    },
    heroStatusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: spacing.sm,
        marginTop: spacing.xs,
    },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: spacing.sm + 2,
        paddingVertical: 3,
        borderRadius: borderRadius.full,
        borderWidth: 1,
    },
    statusPillDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    statusPillText: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
    },
    heroStagesComplete: {
        fontSize: 11,
        color: colors.linenMuted,
    },
    heroPctBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: borderRadius.full,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
    },
    heroPctBadgeText: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstoneLight,
    },
    progressTrack: {
        width: '100%',
        backgroundColor: colors.surfaceRecessed,
        overflow: 'hidden',
        flexDirection: 'row',
        borderWidth: 1,
        borderColor: colors.borderHairline,
    },
    stepPctText: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstoneLight,
    },
    shortSubstepPill: {
        flex: 1,
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 6,
        paddingHorizontal: 6,
        paddingVertical: 4,
        alignItems: 'center',
    },
    shortSubstepLabel: {
        fontSize: 9,
        color: colors.linenMuted,
    },
    shortSubstepPct: {
        fontSize: 10,
        fontWeight: typography.fontWeightBold,
        color: colors.linenDim,
    },
    heroActionsRow: {
        flexDirection: 'row',
        gap: spacing.sm,
        paddingTop: spacing.md,
        marginTop: spacing.md,
        borderTopWidth: 1,
        borderTopColor: colors.border,
    },
    heroSecondaryBtn: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: spacing.sm + 2,
        borderRadius: borderRadius.md,
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
    },
    heroSecondaryBtnText: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightSemibold,
        color: colors.sandstone,
    },
    heroPrimaryBtn: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: spacing.sm + 2,
        borderRadius: borderRadius.md,
        backgroundColor: colors.sandstone,
    },
    heroPrimaryBtnText: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightBold,
        color: colors.primaryForeground,
    },
    legendSection: {
        marginBottom: spacing.lg,
    },
    legendHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: spacing.xs + 2,
    },
    legendTitle: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.linenMuted,
        letterSpacing: 1,
    },
    legendCount: {
        fontSize: 11,
        fontWeight: typography.fontWeightSemibold,
        color: colors.sandstone,
    },
    legendChipsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        width: '100%',
    },
    legendChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 4,
        borderRadius: borderRadius.full,
        borderWidth: 1,
    },
    legendDot: {
        width: 4.5,
        height: 4.5,
        borderRadius: 2.25,
    },
    legendChipText: {
        fontSize: 10,
        fontWeight: typography.fontWeightMedium,
    },
    railGraphContainer: {
        position: 'relative',
    },
    spineLine: {
        position: 'absolute',
        left: 19,
        top: 24,
        bottom: 24,
        width: 2,
        backgroundColor: 'rgba(74, 222, 128, 0.35)',
        zIndex: 0,
    },
    stepsList: {
        zIndex: 1,
        gap: spacing.md,
    },
    stepItem: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: spacing.md,
    },
    nodePin: {
        width: 40,
        height: 40,
        borderRadius: borderRadius.md,
        backgroundColor: colors.card,
        borderWidth: 1,
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 2,
        ...shadows.subtle,
    },
    stepCard: {
        flex: 1,
        borderRadius: borderRadius.md,
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
        padding: spacing.md,
        gap: spacing.sm,
    },
    stepHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: spacing.sm,
    },
    stepHeaderLeft: {
        flex: 1,
        paddingRight: spacing.xs,
    },
    stepHeaderRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flexShrink: 0,
    },
    stepTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        flexWrap: 'wrap',
    },
    stepTitleText: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
    },
    stepSubtitle: {
        fontSize: 11,
        color: colors.linenMuted,
        marginTop: 2,
    },
    stepBadgeSuccess: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: 'rgba(74, 222, 128, 0.15)',
        borderWidth: 1,
        borderColor: 'rgba(74, 222, 128, 0.3)',
    },
    stepBadgeSuccessText: {
        fontSize: 9,
        fontWeight: typography.fontWeightBold,
        color: colors.success,
    },
    stepMonoMeta: {
        fontSize: 10,
        color: colors.linenMuted,
    },
    stepInnerBox: {
        borderRadius: borderRadius.sm,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surfaceRecessed,
        padding: spacing.sm + 2,
        gap: spacing.sm,
    },
    innerBoxMetaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: spacing.xs,
    },
    innerBoxMetaMono: {
        fontSize: 10,
        color: colors.linenMuted,
    },
    innerBoxMetaSync: {
        fontSize: 10,
        color: colors.sandstone,
    },
    innerBoxParagraph: {
        fontSize: 11,
        lineHeight: 18,
        color: colors.linenDim,
    },
    innerBoxHighlight: {
        color: colors.sandstoneLight,
        fontWeight: typography.fontWeightMedium,
    },
    tagsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
        paddingTop: 2,
    },
    tagBadge: {
        paddingHorizontal: spacing.sm,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    tagBadgeText: {
        fontSize: 10,
        color: colors.sandstoneLight,
    },
    accordionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    accordionBody: {
        gap: spacing.sm,
        paddingTop: spacing.xs,
    },
    tabStrip: {
        flexDirection: 'row',
        gap: 6,
        paddingVertical: 2,
    },
    sceneTab: {
        paddingHorizontal: spacing.sm + 2,
        paddingVertical: 4,
        borderRadius: borderRadius.xs,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    sceneTabActive: {
        backgroundColor: colors.sandstone,
        borderColor: colors.sandstone,
    },
    sceneTabText: {
        fontSize: 10,
        fontWeight: typography.fontWeightMedium,
        color: colors.linenMuted,
    },
    sceneTabTextActive: {
        color: colors.primaryForeground,
        fontWeight: typography.fontWeightBold,
    },
    sceneTitleHighlight: {
        fontSize: 10,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstone,
        textTransform: 'uppercase',
    },
    videoPreviewFrame: {
        height: 180,
        borderRadius: borderRadius.sm,
        backgroundColor: colors.surfaceRecessed,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: 'hidden',
        position: 'relative',
    },
    videoPlayerFrame: {
        height: 200,
        borderRadius: borderRadius.sm,
        backgroundColor: colors.surfaceRecessed,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: 'hidden',
        position: 'relative',
    },
    videoPlayerElement: {
        width: '100%',
        height: '100%',
    },
    videoTopBadge: {
        position: 'absolute',
        top: 8,
        left: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        backgroundColor: 'rgba(12, 10, 7, 0.85)',
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
        zIndex: 10,
    },
    videoTopBadgeText: {
        fontSize: 10,
        color: colors.linenDim,
        fontWeight: typography.fontWeightMedium,
        letterSpacing: 0.3,
    },
    blockTopRightRow: {
        position: 'absolute',
        top: 8,
        right: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        zIndex: 10,
    },
    blockTopRightBtn: {
        width: 28,
        height: 28,
        borderRadius: 4,
        backgroundColor: 'rgba(12, 10, 7, 0.85)',
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
        alignItems: 'center',
        justifyContent: 'center',
    },
    engineBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    engineBadgeText: {
        fontSize: 9,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstone,
    },
    audioControlsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
    },
    audioPlayBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        backgroundColor: colors.sandstone,
        alignItems: 'center',
        justifyContent: 'center',
    },
    waveformBarsContainer: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        height: 26,
    },
    waveformBar: {
        width: 3,
        borderRadius: 2,
    },
    waveformBarActive: {
        backgroundColor: colors.sandstone,
    },
    waveformBarInactive: {
        backgroundColor: 'rgba(200, 178, 155, 0.35)',
    },
    audioTimeIndicator: {
        fontSize: 10,
        color: colors.linenMuted,
    },
    transcriptBox: {
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: borderRadius.xs,
        padding: spacing.sm,
        gap: 4,
    },
    transcriptLabel: {
        fontSize: 9,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstone,
        letterSpacing: 0.5,
    },
    transcriptText: {
        fontSize: 11,
        color: colors.linenDim,
        lineHeight: 17,
        fontStyle: 'italic',
    },
    cardActionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: spacing.sm,
        paddingTop: spacing.xs,
    },
    cardActionBtnSecondary: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        paddingVertical: 6,
        borderRadius: borderRadius.xs,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    cardActionBtnSecondaryText: {
        fontSize: 11,
        fontWeight: typography.fontWeightMedium,
        color: colors.sandstone,
    },
    cardActionBtnPrimary: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        paddingVertical: 6,
        borderRadius: borderRadius.xs,
        backgroundColor: 'rgba(200, 178, 155, 0.1)',
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
    },
    cardActionBtnPrimaryText: {
        fontSize: 11,
        fontWeight: typography.fontWeightSemibold,
        color: colors.sandstone,
    },
    cardActionBtnGold: {
        paddingHorizontal: spacing.md,
        paddingVertical: 6,
        borderRadius: borderRadius.xs,
        backgroundColor: colors.sandstone,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    cardActionBtnGoldText: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.primaryForeground,
    },
    thumbnailContainer: {
        height: 160,
        borderRadius: borderRadius.xs,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: 'hidden',
        position: 'relative',
        backgroundColor: colors.obsidian[950],
    },
    thumbnailImg: {
        width: '100%',
        height: '100%',
    },
    thumbnailSectionBody: {
        gap: spacing.md,
    },
    variationsCountBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: 'rgba(200, 178, 155, 0.15)',
        borderWidth: 1,
        borderColor: 'rgba(200, 178, 155, 0.3)',
    },
    variationsCountText: {
        fontSize: 8,
        fontWeight: typography.fontWeightBlack,
        color: colors.sandstone,
    },
    variationsList: {
        gap: spacing.sm,
    },
    variationCard: {
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: borderRadius.sm,
        padding: spacing.xs,
        gap: 6,
    },
    variationCardActive: {
        borderColor: colors.sandstone,
        borderWidth: 2,
        backgroundColor: 'rgba(200, 178, 155, 0.04)',
    },
    thumbTopLeftBadges: {
        position: 'absolute',
        top: spacing.xs,
        left: spacing.xs,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    activePillBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        backgroundColor: 'rgba(12, 10, 7, 0.9)',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: colors.sandstone,
    },
    activePillBadgeText: {
        fontSize: 9,
        fontWeight: typography.fontWeightBlack,
        color: colors.sandstone,
        letterSpacing: 0.5,
    },
    variationIndexBadge: {
        backgroundColor: 'rgba(12, 10, 7, 0.85)',
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: colors.border,
    },
    variationIndexText: {
        fontSize: 9,
        fontWeight: typography.fontWeightBold,
        color: colors.linenMuted,
    },
    archetypeBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        backgroundColor: 'rgba(12, 10, 7, 0.9)',
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: 'rgba(200, 178, 155, 0.35)',
    },
    archetypeBadgeText: {
        fontSize: 8.5,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstoneLight,
        letterSpacing: 0.2,
    },
    variationFooterRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 4,
        paddingVertical: 4,
    },
    activeStatusTag: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 4,
    },
    activeStatusTagText: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.sandstone,
    },
    setActiveBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        backgroundColor: colors.sandstone,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: borderRadius.xs,
    },
    setActiveBtnText: {
        fontSize: 10,
        fontWeight: typography.fontWeightBlack,
        color: colors.obsidian[950],
    },
    abCandidateBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: borderRadius.xs,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: 'rgba(255, 255, 255, 0.03)',
    },
    abCandidateBtnSelected: {
        borderColor: 'rgba(200, 178, 155, 0.5)',
        backgroundColor: 'rgba(200, 178, 155, 0.1)',
    },
    abCandidateBtnText: {
        fontSize: 10,
        fontWeight: typography.fontWeightMedium,
        color: colors.linenMuted,
    },
    abCandidateBtnTextSelected: {
        color: colors.sandstone,
        fontWeight: typography.fontWeightBold,
    },
    abTestContainer: {
        backgroundColor: 'rgba(17, 14, 8, 0.7)',
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
        borderRadius: borderRadius.sm,
        padding: spacing.sm,
        gap: spacing.sm,
        marginTop: 4,
    },
    abTestHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    abTestTitle: {
        fontSize: 12,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
    },
    abCollapsedCountText: {
        fontSize: 10,
        color: colors.linenMuted,
        fontWeight: typography.fontWeightMedium,
    },
    liveTestBadge: {
        backgroundColor: 'rgba(16, 185, 129, 0.2)',
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 3,
        borderWidth: 1,
        borderColor: '#10B981',
    },
    liveTestBadgeText: {
        fontSize: 8,
        fontWeight: typography.fontWeightBlack,
        color: '#10B981',
    },
    abTestBody: {
        gap: spacing.sm,
        paddingTop: 4,
    },
    abTestDescription: {
        fontSize: 10,
        color: colors.linenMuted,
        lineHeight: 14,
    },
    abTestToggleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 2,
    },
    abToggleLabel: {
        fontSize: 11,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
    },
    abToggleSub: {
        fontSize: 9,
        color: colors.linenMuted,
    },
    miniSegmentedRow: {
        flexDirection: 'row',
        backgroundColor: colors.cardElevated,
        borderRadius: borderRadius.xs,
        padding: 2,
        borderWidth: 1,
        borderColor: colors.border,
    },
    miniSegment: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: borderRadius.xs - 1,
    },
    miniSegmentActive: {
        backgroundColor: colors.sandstone,
    },
    miniSegmentActiveOff: {
        backgroundColor: colors.border,
    },
    miniSegmentText: {
        fontSize: 9,
        fontWeight: typography.fontWeightBold,
        color: colors.linenMuted,
    },
    miniSegmentTextActive: {
        color: colors.obsidian[950],
        fontWeight: typography.fontWeightBlack,
    },
    miniSegmentTextActiveWhite: {
        color: colors.linen,
        fontWeight: typography.fontWeightBlack,
    },
    abCandidatesSummaryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 4,
        borderTopWidth: 1,
        borderTopColor: colors.border,
    },
    abCandidatesCountText: {
        fontSize: 10,
        color: colors.linenMuted,
        flex: 1,
    },
    saveAbBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        backgroundColor: colors.sandstone,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: borderRadius.xs,
    },
    saveAbBtnText: {
        fontSize: 10,
        fontWeight: typography.fontWeightBlack,
        color: colors.obsidian[950],
    },
    ytTag: {
        backgroundColor: 'rgba(239, 68, 68, 0.2)',
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
    ytTagText: {
        fontSize: 10,
        fontWeight: typography.fontWeightBold,
        color: '#f87171',
    },
    ytLinkText: {
        fontSize: 11,
        color: colors.sandstoneLight,
        fontWeight: typography.fontWeightMedium,
    },
    shortNumBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: colors.cardElevated,
        borderWidth: 1,
        borderColor: colors.border,
    },
    shortNumBadgeText: {
        fontSize: 9,
        color: colors.sandstone,
        fontWeight: typography.fontWeightBold,
    },
    shortTitleText: {
        fontSize: 12,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
        flex: 1,
    },
    retentionBadgeText: {
        fontSize: 10,
        color: colors.success,
        fontWeight: typography.fontWeightBold,
    },
    captionBox: {
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: borderRadius.xs,
        padding: spacing.sm,
    },
    captionText: {
        fontSize: 11,
        color: colors.linenDim,
        lineHeight: 16,
        fontStyle: 'italic',
    },
    shortUrlText: {
        fontSize: 10,
        color: colors.sandstoneLight,
    },
    floatingToast: {
        position: 'absolute',
        bottom: 24,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.sm + 2,
        borderRadius: borderRadius.full,
        backgroundColor: 'rgba(22, 19, 13, 0.97)',
        borderWidth: 1,
        borderColor: colors.sandstoneBorder,
        ...shadows.glowSandstone,
        zIndex: 99,
    },
    floatingToastText: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightMedium,
        color: colors.linenDim,
    },
    modalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        justifyContent: 'flex-end',
    },
    logsDrawerSheet: {
        backgroundColor: colors.card,
        borderTopLeftRadius: borderRadius.xl,
        borderTopRightRadius: borderRadius.xl,
        borderWidth: 1,
        borderColor: colors.border,
        padding: spacing.lg,
        maxHeight: '70%',
    },
    logsDrawerHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingBottom: spacing.sm,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
    },
    logsDrawerTitle: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
    },
    logsCloseBtn: {
        padding: 4,
    },
    logsScroll: {
        marginTop: spacing.sm,
    },
    logsScrollContent: {
        gap: 6,
    },
    logLine: {
        fontSize: 11,
        color: colors.linenMuted,
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    },
    logLineGreen: {
        fontSize: 11,
        color: colors.success,
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    },
    masterModalSheet: {
        backgroundColor: colors.card,
        borderTopLeftRadius: borderRadius.xl,
        borderTopRightRadius: borderRadius.xl,
        borderWidth: 1,
        borderColor: colors.border,
        padding: spacing.lg,
        maxHeight: '80%',
        gap: spacing.md,
    },
    fullVideoFrame: {
        height: 220,
        borderRadius: borderRadius.md,
        backgroundColor: colors.surfaceRecessed,
        overflow: 'hidden',
    },
    masterModalCaption: {
        fontSize: typography.fontSizeSm,
        color: colors.linenDim,
        fontWeight: typography.fontWeightMedium,
        textAlign: 'center',
    },
    emptyContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: spacing.xl,
        gap: spacing.md,
    },
    emptyTitle: {
        fontSize: typography.fontSizeLg,
        fontWeight: typography.fontWeightBold,
        color: colors.linen,
        textAlign: 'center',
    },
    emptySubtitle: {
        fontSize: typography.fontSizeSm,
        color: colors.linenMuted,
        textAlign: 'center',
        lineHeight: 20,
    },
    emptyRefreshBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.sm + 2,
        borderRadius: borderRadius.md,
        backgroundColor: colors.sandstone,
        marginTop: spacing.sm,
    },
    emptyRefreshBtnText: {
        fontSize: typography.fontSizeSm,
        fontWeight: typography.fontWeightBold,
        color: colors.primaryForeground,
    },
});
