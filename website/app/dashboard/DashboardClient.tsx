"use client";

import React, { useEffect, useState, useCallback, useRef } from 'react';
import CommentReplySection from './CommentReplySection';
import ChannelSettingsSection from './ChannelSettingsSection';
import { deduplicateShorts } from '@/lib/shorts-status';
import type {
    PipelineProgressSummary,
    ShortProgressView,
    StageProgressView,
    StageStatus,
    VisibleStageId,
} from '@/lib/pipeline-progress/types';
import { formatProgressPct, interpolatePipelineSummary } from '@/lib/pipeline-progress/estimator';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import {
    Accordion,
    AccordionContent,
    AccordionItem,
    AccordionTrigger,
} from '@/components/ui/accordion';
import {
    CheckCircle2,
    XCircle,
    MinusCircle,
    AlertCircle,
    Lightbulb,
    FileText,
    Film,
    Mic,
    Settings2,
    Image as ImageIcon,
    Youtube,
    PlayCircle,
    RefreshCw,
    Copy,
    Check,
    ExternalLink,
    ChevronDown,
    ChevronUp,
} from 'lucide-react';

// ─── Pipeline Types ────────────────────────────────────────────────────────────
type JobResult = 'success' | 'failure' | 'skipped' | 'cancelled' | 'running' | null;

type ShortResult = {
    shortIndex: number;
    shortId: string;
    youtubeId: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    status?: StageStatus | 'success' | 'failure' | 'running' | 'pending';
    error?: string;
    verifiedPct?: number;
    estimatedPct?: number;
    displayPct?: number;
    currentActivity?: string;
    substeps?: Array<{ id: string; label: string; status: string; verifiedPct: number }>;
};

type PipelineStatus = {
    overallStatus: 'success' | 'failure' | 'running';
    ranAt: string;
    runId?: string | number;
    attempt?: number;
    videoId: string;
    videoTitle: string;
    description?: string;
    youtubeId?: string;
    videoUrl?: string;
    thumbnailUrl?: string;
    sceneUrls?: string[];
    voiceoverUrls?: string[];
    sceneNarrations?: string[];
    ideasAdded?: string[];
    shortHooks?: string[];
    shorts?: ShortResult[];
    scriptData?: unknown;
    errorSummary?: string | null;
    jobs: {
        populateIdeas: JobResult;
        generateScript: JobResult;
        renderScenes: JobResult;
        generateVoiceover: JobResult;
        assembleLongForm: JobResult;
        generateThumbnail: JobResult;
        uploadYoutube: JobResult;
        shortsProcessing: JobResult;
    };
    progress?: PipelineProgressSummary;
};

type IdeasQueue = {
    ideas: string[];
    notes?: string[];
    count: number;
};

// ─── Pipeline Helpers ──────────────────────────────────────────────────────────

function formatRelativeTime(isoString: string): string {
    const ms = Date.now() - new Date(isoString).getTime();
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

// ─── StatusBadge ──────────────────────────────────────────────────────────────

function StatusBadge({ result, stageStatus, isStale }: { result: JobResult; stageStatus?: StageStatus; isStale?: boolean }) {
    if (isStale) {
        return (
            <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-800 border border-amber-300">
                <AlertCircle size={12} />
                stale
            </span>
        );
    }
    const effective = stageStatus || (result as StageStatus | null);
    if (!effective || effective === 'pending') {
        return (
            <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-500">
                {effective === 'pending' ? 'pending' : '–'}
            </span>
        );
    }
    const config: Record<Exclude<StageStatus, 'pending'>, { classes: string; icon: React.ReactNode; label: string }> = {
        success: { classes: 'bg-green-100 text-green-700', icon: <CheckCircle2 size={12} />, label: 'success' },
        failure: { classes: 'bg-red-100 text-red-700', icon: <XCircle size={12} />, label: 'failed' },
        skipped: { classes: 'bg-gray-100 text-gray-500', icon: <MinusCircle size={12} />, label: 'skipped' },
        cancelled: { classes: 'bg-yellow-100 text-yellow-700', icon: <AlertCircle size={12} />, label: 'cancelled' },
        blocked: { classes: 'bg-slate-100 text-slate-600', icon: <MinusCircle size={12} />, label: 'blocked' },
        retrying: { classes: 'bg-amber-100 text-amber-700', icon: <RefreshCw size={12} className="animate-spin" />, label: 'retrying' },
        running: { classes: 'bg-purple-100 text-purple-700', icon: <RefreshCw size={12} className="animate-spin" />, label: 'running' },
    };
    const c = config[effective] || config.running;
    return (
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${c.classes}`}>
            {c.icon}
            {c.label}
        </span>
    );
}

function DualProgressBar({
    verifiedPct,
    estimatedPct = 0,
    status,
    isStale,
    heightClass = 'h-2',
}: {
    verifiedPct: number;
    estimatedPct?: number;
    status: StageStatus | 'partial_failure';
    isStale?: boolean;
    heightClass?: string;
}) {
    const verified = Math.max(0, Math.min(100, verifiedPct));
    const est = Math.max(0, Math.min(100 - verified, estimatedPct));

    const verifiedColor =
        status === 'success'
            ? 'bg-emerald-500'
            : status === 'failure' || status === 'cancelled'
                ? 'bg-red-500'
                : isStale || status === 'retrying' || status === 'partial_failure'
                    ? 'bg-amber-500'
                    : status === 'blocked' || status === 'skipped'
                        ? 'bg-gray-400'
                        : 'bg-purple-600';

    const estColor = isStale ? 'bg-amber-300/60' : 'bg-purple-300/75';

    return (
        <div className={`w-full bg-gray-200/80 rounded-full overflow-hidden flex ${heightClass}`}>
            {verified > 0 && (
                <div
                    className={`${verifiedColor} ${heightClass} transition-all duration-300`}
                    style={{ width: `${verified}%` }}
                />
            )}
            {est > 0 && (
                <div
                    className={`${estColor} ${heightClass} transition-all duration-300 ${isStale ? '' : 'animate-pulse'}`}
                    style={{
                        width: `${est}%`,
                        backgroundImage:
                            'repeating-linear-gradient(45deg, transparent, transparent 4px, rgba(255,255,255,0.45) 4px, rgba(255,255,255,0.45) 8px)',
                    }}
                    title="Estimated in-task progress"
                />
            )}
        </div>
    );
}

function StageTelemetryDetails({ stage }: { stage: StageProgressView }) {
    const hasMeta =
        stage.provider ||
        stage.fallbackUsed ||
        (stage.restoredFromCheckpointCount && stage.restoredFromCheckpointCount > 0) ||
        stage.heartbeat.state === 'stale';

    return (
        <div className="space-y-2.5 mb-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600 bg-gray-50 border rounded-md px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-gray-800 truncate">{stage.currentActivity}</span>
                    {stage.measurability === 'opaque' && stage.status === 'running' && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 font-medium shrink-0">
                            Est. curve
                        </span>
                    )}
                </div>
                <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono">
                    <span>{Math.round(stage.verifiedPct)}% verified</span>
                    {stage.estimatedPct > 0 && (
                        <span className="text-purple-600">+~{Math.round(stage.estimatedPct)}% est.</span>
                    )}
                </div>
            </div>

            {hasMeta && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {stage.provider && (
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium uppercase">
                            Provider: {stage.provider}
                        </span>
                    )}
                    {stage.fallbackUsed && (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                            Fallback active
                        </span>
                    )}
                    {stage.restoredFromCheckpointCount && stage.restoredFromCheckpointCount > 0 ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-medium">
                            Restored {stage.restoredFromCheckpointCount} checkpoint(s)
                        </span>
                    ) : null}
                    {stage.heartbeat.state === 'stale' && (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                            Heartbeat stale ({Math.round((stage.heartbeat.ageMs || 0) / 1000)}s ago — estimate paused)
                        </span>
                    )}
                </div>
            )}

            {stage.units && stage.units.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                    {stage.units.map((u) => {
                        const pillCls =
                            u.status === 'success'
                                ? 'bg-green-50 border-green-200 text-green-700'
                                : u.status === 'failure'
                                    ? 'bg-red-50 border-red-200 text-red-700'
                                    : u.status === 'running' || u.status === 'retrying'
                                        ? 'bg-purple-50 border-purple-200 text-purple-700'
                                        : 'bg-gray-50 border-gray-200 text-gray-500';
                        return (
                            <span
                                key={u.id}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium ${pillCls}`}
                                title={u.error || u.detail || u.id}
                            >
                                #{u.index + 1}
                                {u.status === 'success' ? (u.fromCheckpoint ? ' ♻' : ' ✓') : u.status === 'failure' ? ' ✕' : u.status === 'running' ? ` ${Math.round(u.verifiedPct)}%` : ''}
                            </span>
                        );
                    })}
                </div>
            )}

            {stage.substeps && stage.substeps.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
                    {stage.substeps.map((sub) => {
                        const cls =
                            sub.status === 'success'
                                ? 'bg-green-50 border-green-200 text-green-700'
                                : sub.status === 'failure'
                                    ? 'bg-red-50 border-red-200 text-red-700'
                                    : sub.status === 'running'
                                        ? 'bg-purple-50 border-purple-200 text-purple-700'
                                        : 'bg-gray-50 border-gray-200 text-gray-500';
                        return (
                            <div key={sub.id} className={`px-2 py-1 rounded border text-[11px] flex items-center justify-between gap-1 ${cls}`}>
                                <span className="truncate">{sub.label}</span>
                                <span className="font-mono shrink-0">
                                    {sub.status === 'success' ? '✓' : sub.status === 'skipped' ? '–' : `${sub.verifiedPct}%`}
                                </span>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ─── Action Buttons ────────────────────────────────────────────────────────────

function CopyButton({ text, label = 'Copy link' }: { text: string; label?: string }) {
    const [copied, setCopied] = useState(false);
    const handle = async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };
    return (
        <button
            onClick={handle}
            className="inline-flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-900 border rounded px-2 py-1 bg-white hover:bg-gray-50 transition-colors"
        >
            {copied ? <Check size={12} className="text-green-600" /> : <Copy size={12} />}
            {copied ? 'Copied!' : label}
        </button>
    );
}

function OpenButton({ url, label = 'Open' }: { url: string; label?: string }) {
    return (
        <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-900 border rounded px-2 py-1 bg-white hover:bg-gray-50 transition-colors"
        >
            <ExternalLink size={12} />
            {label}
        </a>
    );
}

function YouTubeButton({ youtubeId, label = 'Watch on YouTube' }: { youtubeId: string; label?: string }) {
    return (
        <a
            href={`https://youtube.com/watch?v=${youtubeId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-white bg-red-600 hover:bg-red-700 rounded px-3 py-1.5 font-medium transition-colors"
        >
            <Youtube size={13} />
            {label}
        </a>
    );
}

// ─── Media Components ──────────────────────────────────────────────────────────

function AudioPlayerItem({ url, narration }: { url: string; narration?: string }) {
    return (
        <div className="space-y-2">
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <audio controls src={url} className="w-full h-9" preload="none" />
            {narration && (
                <p className="text-xs text-gray-600 italic leading-relaxed">{narration}</p>
            )}
        </div>
    );
}

function sceneLabelFromUrl(url: string, fallbackIndex: number): string {
    const match = url.match(/_scene_scene-(\d+)/i);
    return `Scene ${match ? match[1] : fallbackIndex + 1}`;
}

function MediaCarousel({ urls, type, narrations }: {
    urls: string[];
    type: 'video' | 'audio';
    narrations?: string[];
}) {
    const items = urls
        .map((url, originalIndex) => ({ url, originalIndex }))
        .filter((item) => Boolean(item.url));
    const [activeIndex, setActiveIndex] = useState(0);
    if (items.length === 0) return null;
    const safeIdx = Math.min(activeIndex, items.length - 1);
    const active = items[safeIdx];

    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between">
                <span className="text-xs text-gray-500">
                    {type === 'video'
                        ? `${sceneLabelFromUrl(active.url, active.originalIndex)} (${safeIdx + 1} / ${items.length})`
                        : `Scene ${active.originalIndex + 1} (${safeIdx + 1} / ${items.length})`}
                </span>
                <div className="flex gap-1">
                    {items.map((item, i) => (
                        <button
                            key={item.originalIndex}
                            onClick={() => setActiveIndex(i)}
                            className={`w-2 h-2 rounded-full transition-colors ${i === safeIdx ? 'bg-gray-800' : 'bg-gray-300 hover:bg-gray-400'}`}
                        />
                    ))}
                </div>
            </div>
            <div className="border rounded-lg p-3 bg-gray-50 space-y-2">
                {type === 'video' ? (
                    // eslint-disable-next-line jsx-a11y/media-has-caption
                    <video key={active.url} controls className="w-full rounded bg-black aspect-video object-contain" preload="metadata">
                        <source src={active.url} />
                    </video>
                ) : (
                    <AudioPlayerItem url={active.url} narration={narrations?.[active.originalIndex]} />
                )}
                <div className="flex gap-2">
                    <CopyButton text={active.url} />
                    <OpenButton url={active.url} label={type === 'video' ? 'Open video' : 'Open audio'} />
                </div>
            </div>
            {items.length > 1 && (
                <div className="flex gap-2">
                    <button
                        onClick={() => setActiveIndex(i => Math.max(0, i - 1))}
                        disabled={safeIdx === 0}
                        className="text-xs border rounded px-3 py-1 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        ← Prev
                    </button>
                    <button
                        onClick={() => setActiveIndex(i => Math.min(items.length - 1, i + 1))}
                        disabled={safeIdx === items.length - 1}
                        className="text-xs border rounded px-3 py-1 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        Next →
                    </button>
                </div>
            )}
        </div>
    );
}

// ─── Job Output Components ─────────────────────────────────────────────────────

function IdeasOutput({ ideas }: { ideas?: string[] }) {
    if (!ideas || ideas.length === 0) {
        return <p className="text-xs text-gray-500 italic">Queue was already full — no new ideas were added.</p>;
    }
    return (
        <ul className="space-y-1.5">
            {ideas.map((idea, i) => (
                <li key={i} className="flex items-start gap-2 text-sm">
                    <span className="mt-2 w-1.5 h-1.5 rounded-full bg-gray-400 shrink-0" />
                    {idea}
                </li>
            ))}
        </ul>
    );
}

function ScriptOutput({ title, description, sceneNarrations, shortHooks, scriptData }: {
    title?: string;
    description?: string;
    sceneNarrations?: string[];
    shortHooks?: string[];
    scriptData?: unknown;
}) {
    const [showScenes, setShowScenes] = useState(false);
    const [copied, setCopied] = useState(false);

    const handleCopyJson = async () => {
        const raw = JSON.stringify(scriptData ?? { title, description, sceneNarrations, shortHooks }, null, 2);
        await navigator.clipboard.writeText(raw);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    return (
        <div className="space-y-3">
            <button
                onClick={handleCopyJson}
                className="inline-flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-900 border rounded px-2 py-1 bg-white hover:bg-gray-50 transition-colors"
            >
                {copied ? <Check size={12} className="text-green-600" /> : <Copy size={12} />}
                {copied ? 'Copied!' : 'Copy raw JSON'}
            </button>
            {title && <p className="font-semibold text-sm">{title}</p>}
            {description && <p className="text-sm text-gray-600 leading-relaxed line-clamp-4">{description}</p>}
            {sceneNarrations && sceneNarrations.length > 0 && (
                <div>
                    <button
                        onClick={() => setShowScenes(v => !v)}
                        className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-900"
                    >
                        <Film size={13} />
                        {sceneNarrations.length} scenes
                        {showScenes ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    </button>
                    {showScenes && (
                        <div className="mt-2 space-y-2">
                            {sceneNarrations.map((n, i) => (
                                <div key={i} className="border rounded p-2 bg-gray-50">
                                    <span className="text-xs font-medium text-gray-400 block mb-1">Scene {i + 1}</span>
                                    <p className="text-sm text-gray-700">{n}</p>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
            {shortHooks && shortHooks.length > 0 && (
                <div className="space-y-2">
                    <p className="text-xs font-medium text-gray-500">Short hooks ({shortHooks.length})</p>
                    {shortHooks.map((hook, i) => (
                        <div key={i} className="flex items-start gap-2 text-sm">
                            <span className="text-xs font-medium text-gray-400 shrink-0">#{i + 1}</span>
                            <p className="text-gray-700">{hook}</p>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function ThumbnailOutput({ url }: { url: string }) {
    return (
        <div className="space-y-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={url} alt="Video thumbnail" className="w-full max-w-sm rounded-lg border" />
            <div className="flex gap-2">
                <CopyButton text={url} />
                <OpenButton url={url} label="Open image" />
            </div>
        </div>
    );
}

function AssembledVideoOutput({ url }: { url: string }) {
    return (
        <div className="space-y-2">
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <video controls className="w-full rounded-lg max-h-80 bg-black" preload="none">
                <source src={url} />
            </video>
            <div className="flex gap-2">
                <CopyButton text={url} />
                <OpenButton url={url} label="Open video" />
            </div>
        </div>
    );
}

function ShortsOutput({
    shorts,
    shortHooks,
    shortProgressItems,
}: {
    shorts?: ShortResult[];
    shortHooks?: string[];
    shortProgressItems?: ShortProgressView[];
}) {
    if (!shorts || shorts.length === 0) {
        return <p className="text-xs text-gray-500 italic">No shorts data available yet.</p>;
    }

    const { shorts: deduplicatedShorts } = deduplicateShorts(shorts);
    const progressMap = new Map<number, ShortProgressView>();
    for (const p of shortProgressItems || []) {
        progressMap.set(p.shortIndex, p);
    }

    return (
        <div className="space-y-2.5">
            {deduplicatedShorts.map((s) => {
                const prog = progressMap.get(s.shortIndex);
                const status = prog?.status || s.status || 'pending';
                const displayPct = prog ? prog.displayPct : (s.displayPct ?? (status === 'success' ? 100 : 0));
                const verifiedPct = prog ? prog.verifiedPct : (s.verifiedPct ?? (status === 'success' ? 100 : 0));
                const estimatedPct = prog ? prog.estimatedPct : (s.estimatedPct ?? 0);
                const substeps = prog?.substeps || s.substeps;
                const activity = prog?.currentActivity || s.currentActivity;

                return (
                    <div key={s.shortIndex} className="border rounded-lg p-3 bg-gray-50 space-y-2">
                        <div className="flex items-start justify-between gap-3">
                            <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <p className="text-sm font-medium">Short {s.shortIndex + 1}</p>
                                    <span className="text-xs font-mono font-semibold text-gray-700">
                                        {Math.round(displayPct)}%
                                    </span>
                                    {status === 'failure' && (
                                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-100 text-red-700">Failed</span>
                                    )}
                                    {(status === 'running' || status === 'retrying') && (
                                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 animate-pulse">
                                            {status === 'retrying' ? 'Retrying' : 'Running'}
                                        </span>
                                    )}
                                    {status === 'success' && (
                                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-green-100 text-green-700">Ready</span>
                                    )}
                                    {prog?.heartbeat.state === 'stale' && (
                                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">Stale</span>
                                    )}
                                </div>
                                {shortHooks?.[s.shortIndex] && (
                                    <p className="text-xs text-gray-600 mt-0.5 line-clamp-2">{shortHooks[s.shortIndex]}</p>
                                )}
                                {activity && (
                                    <p className="text-[11px] text-gray-500 mt-0.5">{activity}</p>
                                )}
                                {s.scheduledPublishTime && (
                                    <p className="text-xs text-gray-400 mt-0.5">Scheduled: {s.scheduledPublishTime}</p>
                                )}
                                {s.error && status === 'failure' && (
                                    <p className="text-xs text-red-600 mt-0.5">{s.error}</p>
                                )}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                                {s.youtubeId ? <YouTubeButton youtubeId={s.youtubeId} label="YouTube" /> : null}
                                {s.videoUrl && <CopyButton text={s.videoUrl} />}
                            </div>
                        </div>

                        <DualProgressBar
                            verifiedPct={verifiedPct}
                            estimatedPct={estimatedPct}
                            status={status as StageStatus}
                            isStale={prog?.heartbeat.state === 'stale'}
                            heightClass="h-1.5"
                        />

                        {substeps && substeps.length > 0 && (
                            <div className="grid grid-cols-4 gap-1.5">
                                {substeps.map((sub) => (
                                    <div
                                        key={sub.id}
                                        className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center justify-between ${
                                            sub.status === 'success'
                                                ? 'bg-green-50 border-green-200 text-green-700'
                                                : sub.status === 'failure'
                                                    ? 'bg-red-50 border-red-200 text-red-700'
                                                    : sub.status === 'running'
                                                        ? 'bg-purple-50 border-purple-200 text-purple-700'
                                                        : 'bg-white border-gray-200 text-gray-400'
                                        }`}
                                    >
                                        <span>{sub.label}</span>
                                        <span className="font-mono">{sub.status === 'success' ? '✓' : `${sub.verifiedPct}%`}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

// ─── Pipeline Section Component ────────────────────────────────────────────────

function JobFailureNotice({ jobTitle, onRerun, rerunning }: { jobTitle: string; onRerun: () => void; rerunning: boolean }) {
    return (
        <div className="mb-3 p-2.5 bg-red-50/80 border border-red-200 rounded-lg flex items-center justify-between gap-2 text-xs text-red-700">
            <div className="flex items-center gap-1.5">
                <AlertCircle size={14} className="text-red-600 shrink-0" />
                <span>{jobTitle} encountered an error. Tap Re-run Failed Jobs to retry.</span>
            </div>
            <Button
                variant="destructive"
                size="sm"
                disabled={rerunning}
                onClick={onRerun}
                className="h-7 px-2.5 text-xs bg-red-600 hover:bg-red-700 text-white gap-1 shrink-0 shadow-sm font-medium"
            >
                <RefreshCw size={12} className={rerunning ? "animate-spin" : ""} />
                {rerunning ? "Re-running..." : "Re-run"}
            </Button>
        </div>
    );
}

function PipelineSection() {
    const [status, setStatus] = useState<PipelineStatus | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [rerunning, setRerunning] = useState(false);
    const [rerunMsg, setRerunMsg] = useState<{ type: 'error' | 'success' | 'info'; text: string } | null>(null);
    const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
    const inFlightRef = useRef(false);

    const load = useCallback(async (isBackground = false) => {
        if (isBackground && inFlightRef.current) return;
        inFlightRef.current = true;
        if (!isBackground) setError(null);
        try {
            const res = await fetch('/api/pipeline-status', { cache: 'no-store' });
            const data = await res.json();
            if (data.ok) {
                setStatus(data.status ?? null);
                setError(null);
            } else if (!isBackground) {
                setError(data.error ?? 'Failed to load pipeline status');
            }
        } catch (err: any) {
            if (!isBackground) {
                setError(String(err));
            }
        } finally {
            inFlightRef.current = false;
        }
    }, []);

    const handleRerunFailed = async () => {
        setRerunning(true);
        setRerunMsg({ type: 'info', text: 'Re-running failed pipeline jobs on GitHub Actions...' });
        try {
            const res = await fetch('/api/rerun-failed-jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ runId: status?.runId }),
            });
            const data = await res.json();
            if (data.ok) {
                setRerunMsg({ type: 'success', text: data.message || 'Failed jobs re-queued successfully!' });
                await load();
                setTimeout(() => {
                    load(true);
                }, 2500);
            } else {
                setRerunMsg({ type: 'error', text: data.error || 'Failed to trigger rerun' });
            }
        } catch (err: any) {
            setRerunMsg({ type: 'error', text: 'Failed to trigger rerun: ' + String(err) });
        } finally {
            setRerunning(false);
        }
    };

    useEffect(() => {
        load().finally(() => setLoading(false));
    }, [load]);

    const handleRefresh = async () => {
        setLoading(true);
        await load();
        setLoading(false);
    };

    const progress = status?.progress
        ? interpolatePipelineSummary(status.progress, liveNowMs)
        : undefined;
    const jobsRecord = (status?.jobs || {}) as Record<string, JobResult>;
    const completedJobsCount = progress?.overall.completedStages ?? Object.values(jobsRecord).filter(v => v === 'success').length;
    const runningJobsCount = progress?.overall.runningStages ?? Object.values(jobsRecord).filter(v => v === 'running').length;
    const failedJobsCount = progress?.overall.failedStages ?? Object.values(jobsRecord).filter(v => v === 'failure').length;
    const pendingJobsCount = progress?.overall.pendingStages ?? 0;
    const blockedJobsCount = progress?.overall.blockedStages ?? 0;
    const totalStagesCount = progress?.overall.totalStages ?? 8;

    const overallDisplayPct = progress?.overall.displayPct ?? (completedJobsCount / 8) * 100;
    const overallVerifiedPct = progress?.overall.verifiedPct ?? overallDisplayPct;
    const overallEstimatedPct = progress?.overall.estimatedPct ?? 0;

    const isRunning = Boolean(
        status &&
        (runningJobsCount > 0 ||
            (progress?.shortsProgress?.running ?? 0) > 0 ||
            progress?.overallStatus === 'running' ||
            status.overallStatus === 'running')
    );
    const hasActiveRun = isRunning;
    const isPipelineFailedState = Boolean(
        status &&
        !isRunning &&
        (failedJobsCount > 0 || status.overallStatus === 'failure' || progress?.overallStatus === 'partial_failure')
    );
    const isPipelineFailed = Boolean(isPipelineFailedState && completedJobsCount < totalStagesCount);
    const isSuccess = Boolean(status && !isRunning && !isPipelineFailedState && status.overallStatus === 'success');

    useEffect(() => {
        let timerId: ReturnType<typeof setTimeout> | null = null;
        let cancelled = false;
        const pollMs = hasActiveRun ? 10000 : 120000;

        const scheduleNext = () => {
            if (cancelled || document.hidden) return;
            timerId = setTimeout(async () => {
                await load(true);
                scheduleNext();
            }, pollMs);
        };

        const handleVisibilityChange = () => {
            if (timerId) {
                clearTimeout(timerId);
                timerId = null;
            }
            if (!document.hidden && !cancelled) {
                load(true).then(scheduleNext);
            }
        };

        scheduleNext();
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            cancelled = true;
            if (timerId) clearTimeout(timerId);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [hasActiveRun, load]);

    // Pure 1s local tick between 10s polls so estimated curves glide smoothly (0 extra Redis/API calls)
    useEffect(() => {
        if (!hasActiveRun) return;
        const tickId = setInterval(() => {
            if (!document.hidden) setLiveNowMs(Date.now());
        }, 1000);
        return () => clearInterval(tickId);
    }, [hasActiveRun]);

    const stageView = (id: VisibleStageId) => progress?.stages?.[id];
    const assembleCompleted = (stageView('assembleLongForm')?.status ?? status?.jobs?.assembleLongForm) === 'success';
    const uploadCompleted = (stageView('uploadYoutube')?.status ?? status?.jobs?.uploadYoutube) === 'success';

    const jobItems = status ? [
        {
            key: 'populateIdeas' as VisibleStageId,
            title: 'Populate Ideas',
            icon: <Lightbulb size={16} />,
            result: status.jobs.populateIdeas,
            stage: stageView('populateIdeas'),
            content: <IdeasOutput ideas={status.ideasAdded} />,
        },
        {
            key: 'generateScript' as VisibleStageId,
            title: 'Generate Script',
            icon: <FileText size={16} />,
            result: status.jobs.generateScript,
            stage: stageView('generateScript'),
            content: (
                <ScriptOutput
                    title={status.videoTitle}
                    description={status.description}
                    sceneNarrations={status.sceneNarrations}
                    shortHooks={status.shortHooks}
                    scriptData={status.scriptData}
                />
            ),
        },
        {
            key: 'generateVoiceover' as VisibleStageId,
            title: 'Generate Voiceover',
            icon: <Mic size={16} />,
            result: status.jobs.generateVoiceover,
            stage: stageView('generateVoiceover'),
            content: status.jobs.generateVoiceover === 'running' ? (
                <div className="space-y-3">
                    <div className="flex items-center gap-2.5 p-3 text-sm text-amber-700 bg-amber-50/70 border border-amber-200/60 rounded-lg">
                        <RefreshCw size={15} className="animate-spin text-amber-600 shrink-0" />
                        <div>
                            <p className="font-medium">Voiceover synthesis in progress...</p>
                            <p className="text-xs text-amber-600 mt-0.5">
                                {stageView('generateVoiceover')?.currentActivity ||
                                    (status.voiceoverUrls && status.voiceoverUrls.length > 0
                                        ? `${status.voiceoverUrls.length} of ${status.sceneNarrations?.length || 7} scene audio tracks ready`
                                        : `Synthesizing neural voiceover for ${status.sceneNarrations?.length || 7} scenes`)}
                            </p>
                        </div>
                    </div>
                    {status.voiceoverUrls && status.voiceoverUrls.length > 0 && (
                        <MediaCarousel urls={status.voiceoverUrls} type="audio" narrations={status.sceneNarrations} />
                    )}
                </div>
            ) : status.voiceoverUrls && status.voiceoverUrls.length > 0 ? (
                <MediaCarousel urls={status.voiceoverUrls} type="audio" narrations={status.sceneNarrations} />
            ) : (
                <p className="text-xs text-gray-500 italic">No voiceover audio available.</p>
            ),
        },
        {
            key: 'renderScenes' as VisibleStageId,
            title: 'Render Scenes',
            icon: <Film size={16} />,
            result: status.jobs.renderScenes,
            stage: stageView('renderScenes'),
            content: status.jobs.renderScenes === 'running' ? (
                <div className="space-y-3">
                    <div className="flex items-center gap-2.5 p-3 text-sm text-purple-700 bg-purple-50/70 border border-purple-200/60 rounded-lg">
                        <RefreshCw size={15} className="animate-spin text-purple-600 shrink-0" />
                        <div>
                            <p className="font-medium">Scene rendering in progress...</p>
                            <p className="text-xs text-purple-600 mt-0.5">
                                {stageView('renderScenes')?.currentActivity ||
                                    (status.sceneUrls && status.sceneUrls.length > 0
                                        ? `${status.sceneUrls.length} of ${status.sceneNarrations?.length || 7} scenes rendered`
                                        : `Rendering visual scenes for ${status.sceneNarrations?.length || 7} scenes`)}
                            </p>
                        </div>
                    </div>
                    {status.sceneUrls && status.sceneUrls.length > 0 && (
                        <MediaCarousel urls={status.sceneUrls} type="video" narrations={status.sceneNarrations} />
                    )}
                </div>
            ) : status.sceneUrls && status.sceneUrls.length > 0 ? (
                <MediaCarousel urls={status.sceneUrls} type="video" narrations={status.sceneNarrations} />
            ) : (
                <p className="text-xs text-gray-500 italic">No scene videos available.</p>
            ),
        },
        {
            key: 'assembleLongForm' as VisibleStageId,
            title: 'Assemble Video',
            icon: <Settings2 size={16} />,
            result: status.jobs.assembleLongForm,
            stage: stageView('assembleLongForm'),
            content: assembleCompleted && status.videoUrl
                ? <AssembledVideoOutput url={status.videoUrl} />
                : <p className="text-xs text-gray-500 italic">
                    {stageView('assembleLongForm')?.status === 'running'
                        ? 'Video assembly is currently running...'
                        : 'No assembled video available for this run yet.'}
                  </p>,
        },
        {
            key: 'generateThumbnail' as VisibleStageId,
            title: 'Generate Thumbnail',
            icon: <ImageIcon size={16} />,
            result: status.jobs.generateThumbnail,
            stage: stageView('generateThumbnail'),
            content: status.thumbnailUrl
                ? <ThumbnailOutput url={status.thumbnailUrl} />
                : <p className="text-xs text-gray-500 italic">No thumbnail URL.</p>,
        },
        {
            key: 'uploadYoutube' as VisibleStageId,
            title: 'Upload to YouTube',
            icon: <Youtube size={16} />,
            result: status.jobs.uploadYoutube,
            stage: stageView('uploadYoutube'),
            content: uploadCompleted && status.youtubeId
                ? <div className="flex"><YouTubeButton youtubeId={status.youtubeId} /></div>
                : <p className="text-xs text-gray-500 italic">
                    {stageView('uploadYoutube')?.status === 'running'
                        ? 'Uploading video to YouTube...'
                        : 'Not uploaded to YouTube yet.'}
                  </p>,
        },
        {
            key: 'shortsProcessing' as VisibleStageId,
            title: 'Shorts Processing',
            icon: <PlayCircle size={16} />,
            result: status.jobs.shortsProcessing,
            stage: stageView('shortsProcessing'),
            content: (
                <ShortsOutput
                    shorts={status.shorts}
                    shortHooks={status.shortHooks}
                    shortProgressItems={progress?.shortsProgress?.items}
                />
            ),
        },
    ] : [];

    return (
        <Card>
            <CardHeader>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <div className="flex items-center gap-2">
                            <CardTitle className="text-lg font-bold">Pipeline Status</CardTitle>
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                Live
                            </span>
                        </div>
                        <CardDescription>Latest video generation pipeline run</CardDescription>
                    </div>
                    <div className="flex items-center gap-2">
                        {isPipelineFailed && (
                            <Button
                                variant="destructive"
                                size="sm"
                                disabled={rerunning}
                                onClick={handleRerunFailed}
                                className="bg-red-600 hover:bg-red-700 text-white gap-1.5 shadow-sm font-medium"
                            >
                                <RefreshCw size={14} className={rerunning ? "animate-spin" : ""} />
                                {rerunning ? "Re-running..." : "Re-run Failed Jobs"}
                            </Button>
                        )}
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={handleRefresh}
                            disabled={loading}
                            className="gap-2"
                        >
                            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
                            Refresh
                        </Button>
                    </div>
                </div>
            </CardHeader>
            <CardContent>
                {loading && !status && (
                    <div className="flex items-center justify-center py-8 text-muted-foreground">
                        <RefreshCw size={20} className="animate-spin mr-2" />
                        Loading...
                    </div>
                )}
                {error && !status && (
                    <div className="space-y-3">
                        <div className="text-sm text-red-600 bg-red-50 p-3 rounded">{error}</div>
                        <Button variant="outline" size="sm" onClick={handleRefresh}>Retry</Button>
                    </div>
                )}
                {!loading && !error && !status && (
                    <div className="text-center py-10 border border-dashed rounded-lg text-muted-foreground">
                        <p className="font-medium">No pipeline runs yet</p>
                        <p className="text-sm mt-1">Once a video pipeline completes, results will appear here.</p>
                    </div>
                )}
                {status && (
                    <div className="space-y-4">
                        {/* Overall status banner */}
                        <div className={`p-4 rounded-lg border-l-4 ${
                            isPipelineFailedState
                                ? 'bg-red-50 border-red-500'
                                : isRunning
                                ? 'bg-purple-50 border-purple-500'
                                : 'bg-green-50 border-green-500'
                        }`}>
                            <div className="flex items-start gap-3">
                                {isPipelineFailedState
                                    ? <XCircle size={28} className="text-red-600 shrink-0 mt-0.5" />
                                    : isRunning
                                    ? <RefreshCw size={28} className="text-purple-600 shrink-0 mt-0.5 animate-spin" />
                                    : <CheckCircle2 size={28} className="text-green-600 shrink-0 mt-0.5" />
                                }
                                <div className="flex-1 min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <p className={`font-bold text-base ${
                                            isPipelineFailedState
                                                ? 'text-red-800'
                                                : isRunning
                                                ? 'text-purple-800'
                                                : 'text-green-800'
                                        }`}>
                                            {progress?.overallStatus === 'partial_failure'
                                                ? 'Completed with Non-blocking Error ⚠️'
                                                : isPipelineFailedState
                                                ? 'Pipeline Failed ❌'
                                                : isRunning
                                                ? 'Pipeline Running... ⏳'
                                                : 'Pipeline Succeeded ✅'}
                                        </p>
                                        <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-white border text-gray-900 shadow-2xs font-mono">
                                            {formatProgressPct(overallDisplayPct, isRunning)}
                                        </span>
                                        <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-white/80 border text-gray-700 shadow-2xs">
                                            {completedJobsCount} of {totalStagesCount} Stages Complete
                                        </span>
                                        {pendingJobsCount > 0 && (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-gray-100 text-gray-700 border border-gray-200">
                                                {pendingJobsCount} Pending
                                            </span>
                                        )}
                                        {blockedJobsCount > 0 && (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-slate-100 text-slate-700 border border-slate-200">
                                                {blockedJobsCount} Blocked
                                            </span>
                                        )}
                                        {failedJobsCount > 0 && (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-red-100 text-red-800 border border-red-200">
                                                {failedJobsCount} {failedJobsCount === 1 ? 'Job' : 'Jobs'} Failed
                                            </span>
                                        )}
                                        {runningJobsCount > 0 && (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-purple-100 text-purple-800 border border-purple-200">
                                                {runningJobsCount} {runningJobsCount === 1 ? 'Job' : 'Jobs'} Running
                                            </span>
                                        )}
                                    </div>
                                    {status.videoTitle && (
                                        <p className="text-sm font-medium text-gray-800 mt-1 truncate">{status.videoTitle}</p>
                                    )}
                                    <div className="mt-2.5 space-y-1">
                                        <DualProgressBar
                                            verifiedPct={overallVerifiedPct}
                                            estimatedPct={overallEstimatedPct}
                                            status={progress?.overallStatus || status.overallStatus}
                                            isStale={progress?.overall.hasStaleWorker}
                                            heightClass="h-2.5"
                                        />
                                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-600">
                                            <span>
                                                {overallEstimatedPct > 0
                                                    ? `${Math.round(overallVerifiedPct)}% verified · ~${Math.round(overallEstimatedPct)}% est.`
                                                    : `${Math.round(overallVerifiedPct)}% verified`}
                                                {status.runId ? ` · Run #${status.runId}${status.attempt && status.attempt > 1 ? ` (attempt ${status.attempt})` : ''}` : ''}
                                            </span>
                                            <span>
                                                Updated {formatRelativeTime(progress?.overall.lastUpdatedAt || status.ranAt)}
                                            </span>
                                        </div>
                                    </div>
                                    {progress?.overall.activeActivities && progress.overall.activeActivities.length > 0 && (
                                        <div className="mt-2 text-xs text-purple-800 bg-purple-100/60 border border-purple-200/70 rounded px-2.5 py-1.5 space-y-0.5">
                                            {progress.overall.activeActivities.map((act, idx) => (
                                                <p key={idx} className="truncate">• {act}</p>
                                            ))}
                                        </div>
                                    )}
                                    {progress?.overall.hasStaleWorker && (
                                        <div className="mt-2 text-xs text-amber-800 bg-amber-100/80 border border-amber-300 rounded px-2.5 py-1.5">
                                            ⚠️ Worker heartbeat stale in: {progress.overall.staleStages.join(', ')}. Progress estimate paused until heartbeat resumes.
                                        </div>
                                    )}
                                    {status.errorSummary && (
                                        <div className="mt-2 text-xs font-mono text-red-700 bg-red-100/70 p-2 rounded border border-red-200">
                                            ⚠️ {status.errorSummary}
                                        </div>
                                    )}
                                </div>
                                {uploadCompleted && status.youtubeId && (
                                    <div className="shrink-0">
                                        <YouTubeButton youtubeId={status.youtubeId} />
                                    </div>
                                )}
                            </div>

                            {/* Actions Row (Re-run Failed Jobs & Review Master) */}
                            {(isPipelineFailed || (assembleCompleted && status.videoUrl)) && (
                                <div className="mt-3 pt-3 border-t border-red-200/60 flex flex-wrap items-center justify-between gap-2">
                                    {isPipelineFailed ? (
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Button
                                                variant="destructive"
                                                size="sm"
                                                disabled={rerunning}
                                                onClick={handleRerunFailed}
                                                className="bg-red-600 hover:bg-red-700 text-white gap-1.5 shadow-sm font-medium"
                                            >
                                                <RefreshCw size={14} className={rerunning ? "animate-spin" : ""} />
                                                {rerunning ? "Re-running..." : "Re-run Failed Jobs"}
                                            </Button>
                                            <span className="text-xs text-red-700">
                                                Re-run only failed jobs on GitHub Actions without restarting the whole pipeline.
                                            </span>
                                        </div>
                                    ) : <div />}

                                    {assembleCompleted && status.videoUrl && (
                                        <a
                                            href={status.videoUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-md bg-zinc-900 text-white hover:bg-zinc-800 transition-colors shadow-sm ml-auto"
                                        >
                                            <PlayCircle size={14} />
                                            Review Master
                                        </a>
                                    )}
                                </div>
                            )}

                            {rerunMsg && (
                                <div className={`mt-3 text-xs p-2.5 rounded-md flex items-center justify-between gap-2 border ${
                                    rerunMsg.type === 'success'
                                        ? 'bg-green-50 border-green-200 text-green-800'
                                        : rerunMsg.type === 'info'
                                        ? 'bg-blue-50 border-blue-200 text-blue-800'
                                        : 'bg-red-50 border-red-200 text-red-800'
                                }`}>
                                    <div className="flex items-center gap-1.5">
                                        {rerunMsg.type === 'info' && <RefreshCw size={13} className="animate-spin" />}
                                        {rerunMsg.type === 'success' && <CheckCircle2 size={13} className="text-green-600" />}
                                        {rerunMsg.type === 'error' && <XCircle size={13} className="text-red-600" />}
                                        <span>{rerunMsg.text}</span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setRerunMsg(null)}
                                        className="text-gray-400 hover:text-gray-600 font-bold ml-2 text-sm leading-none"
                                        aria-label="Dismiss"
                                    >
                                        ×
                                    </button>
                                </div>
                            )}
                        </div>

                        {/* Per-job accordions */}
                        <div>
                            <p className="text-sm font-semibold mb-2">Pipeline Jobs</p>
                            <Accordion type="multiple" className="border rounded-lg divide-y">
                                {jobItems.map((job) => {
                                    const st = job.stage;
                                    const isStale = st?.heartbeat.state === 'stale';
                                    const displayPct = st?.displayPct ?? (job.result === 'success' ? 100 : 0);
                                    const verifiedPct = st?.verifiedPct ?? (job.result === 'success' ? 100 : 0);
                                    const estimatedPct = st?.estimatedPct ?? 0;
                                    const showUnits = st && st.totalUnits > 1;
                                    const pctText =
                                        st?.measurability === 'unpredictable' && st.status === 'running' && displayPct === 0
                                            ? 'Active'
                                            : st?.isEstimated
                                                ? `~${formatProgressPct(displayPct, st.status === 'running' || st.status === 'retrying')}`
                                                : formatProgressPct(displayPct, st?.status === 'running' || st?.status === 'retrying');

                                    return (
                                        <AccordionItem key={job.key} value={job.key} className="border-0 last:border-0">
                                            <AccordionTrigger className="px-4 py-3 hover:no-underline [&>svg]:ml-2">
                                                <div className="flex flex-col gap-1.5 flex-1 min-w-0 pr-3">
                                                    <div className="flex items-center justify-between gap-2">
                                                        <div className="flex items-center gap-2 min-w-0">
                                                            <span className="text-gray-500 shrink-0">{job.icon}</span>
                                                            <span className="font-medium text-sm truncate">{job.title}</span>
                                                            {showUnits && (
                                                                <span className="text-[11px] font-mono text-gray-500 shrink-0">
                                                                    ({st.completedUnits}/{st.totalUnits})
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="flex items-center gap-2 shrink-0">
                                                            <span className="text-xs font-mono font-semibold text-gray-700">
                                                                {pctText}
                                                            </span>
                                                            <StatusBadge
                                                                result={job.result}
                                                                stageStatus={st?.status}
                                                                isStale={isStale}
                                                            />
                                                        </div>
                                                    </div>
                                                    <DualProgressBar
                                                        verifiedPct={verifiedPct}
                                                        estimatedPct={estimatedPct}
                                                        status={st?.status || (job.result as StageStatus) || 'pending'}
                                                        isStale={isStale}
                                                        heightClass="h-1.5"
                                                    />
                                                    {st?.currentActivity && (
                                                        <p className="text-[11px] text-gray-500 truncate text-left font-normal">
                                                            {st.currentActivity}
                                                        </p>
                                                    )}
                                                </div>
                                            </AccordionTrigger>
                                            <AccordionContent className="px-4 pb-4">
                                                {(job.result === 'failure' || st?.status === 'failure') && (
                                                    <JobFailureNotice
                                                        jobTitle={st?.error?.message ? `${job.title} (${st.error.message})` : job.title}
                                                        onRerun={handleRerunFailed}
                                                        rerunning={rerunning}
                                                    />
                                                )}
                                                {st && <StageTelemetryDetails stage={st} />}
                                                {job.content}
                                            </AccordionContent>
                                        </AccordionItem>
                                    );
                                })}
                            </Accordion>
                        </div>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}

export default function DashboardClient() {
    const [ideasQueue, setIdeasQueue] = useState<IdeasQueue | null>(null);
    const [newIdea, setNewIdea] = useState('');
    const [newIdeaNotes, setNewIdeaNotes] = useState('');
    const [editingIndex, setEditingIndex] = useState<number | null>(null);
    const [editingText, setEditingText] = useState('');
    const [ideasLoading, setIdeasLoading] = useState(false);
    const [ideasError, setIdeasError] = useState<string | null>(null);

    const [shortsPublishTime, setShortsPublishTime] = useState<string>('16:30');
    const [shortsTimeLoading, setShortsTimeLoading] = useState(false);
    const [shortsTimeError, setShortsTimeError] = useState<string | null>(null);

    // New schedule times state
    const [shortsTimes, setShortsTimes] = useState<string[]>(['16:30', '18:00', '20:00', '12:00', '14:00']);
    const [longFormTime, setLongFormTime] = useState<string>('18:30');
    const [scheduleLoading, setScheduleLoading] = useState(false);
    const [scheduleError, setScheduleError] = useState<string | null>(null);
    const [scheduleSuccess, setScheduleSuccess] = useState<string | null>(null);

    // Series management state
    const [seriesList, setSeriesList] = useState<any[]>([]);
    const [seriesLoading, setSeriesLoading] = useState(false);
    const [pushingSeriesId, setPushingSeriesId] = useState<string | null>(null);

    useEffect(() => {
        loadIdeasQueue();
        loadShortsPublishTime();
        loadScheduleTimes();
        loadSeries();
    }, []);

    const loadSeries = async () => {
        setSeriesLoading(true);
        try {
            const res = await fetch('/api/series');
            const data = await res.json();
            if (data.ok && Array.isArray(data.series)) {
                setSeriesList(data.series);
            }
        } catch (err) {
            console.error('Failed to load series in dashboard:', err);
        } finally {
            setSeriesLoading(false);
        }
    };

    const pushSeriesEpisode = async (seriesId: string) => {
        setPushingSeriesId(seriesId);
        try {
            const res = await fetch('/api/series', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'pushToQueue', id: seriesId }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || 'Failed to push episode to queue');
            await Promise.all([loadIdeasQueue(), loadSeries()]);
        } catch (err: any) {
            setIdeasError(err.message || String(err));
        } finally {
            setPushingSeriesId(null);
        }
    };

    const loadIdeasQueue = async () => {
        try {
            const res = await fetch('/api/ideas-queue');
            const data = await res.json();
            if (data.ok) {
                setIdeasQueue({ ideas: data.ideas, notes: data.notes, count: data.count });
            } else {
                setIdeasError(data.error);
            }
        } catch (err) {
            setIdeasError(String(err));
        }
    };

    const loadShortsPublishTime = async () => {
        try {
            const res = await fetch('/api/shorts-publish-time');
            const data = await res.json();
            if (data.ok) {
                setShortsPublishTime(data.time);
            }
        } catch (err) {
            console.error('Failed to load shorts publish time:', err);
        }
    };

    const saveShortsPublishTime = async () => {
        setShortsTimeLoading(true);
        setShortsTimeError(null);
        try {
            const res = await fetch('/api/shorts-publish-time', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ time: shortsPublishTime }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
        } catch (err: any) {
            setShortsTimeError(String(err));
        } finally {
            setShortsTimeLoading(false);
        }
    };

    const loadScheduleTimes = async () => {
        try {
            const res = await fetch('/api/schedule-times');
            const data = await res.json();
            if (data.ok) {
                setShortsTimes(data.shortsTimes);
                setLongFormTime(data.longFormTime);
            }
        } catch (err) {
            console.error('Failed to load schedule times:', err);
        }
    };

    const saveScheduleTimes = async () => {
        setScheduleLoading(true);
        setScheduleError(null);
        setScheduleSuccess(null);
        try {
            const res = await fetch('/api/schedule-times', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ shortsTimes, longFormTime }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setScheduleSuccess('Schedule times updated successfully!');
            setTimeout(() => setScheduleSuccess(null), 3000);
        } catch (err: any) {
            setScheduleError(String(err));
        } finally {
            setScheduleLoading(false);
        }
    };



    const addIdea = async () => {
        if (!newIdea.trim()) return;

        setIdeasLoading(true);
        setIdeasError(null);
        try {
            const res = await fetch('/api/ideas-queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'add',
                    idea: newIdea.trim(),
                    ...(newIdeaNotes.trim() ? { creatorNotes: newIdeaNotes.trim() } : {}),
                }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setIdeasQueue({ ideas: data.ideas, notes: data.notes, count: data.count });
            setNewIdea('');
            setNewIdeaNotes('');
        } catch (err: any) {
            setIdeasError(String(err));
        } finally {
            setIdeasLoading(false);
        }
    };

    const editIdea = async (index: number) => {
        if (!editingText.trim()) return;

        setIdeasLoading(true);
        setIdeasError(null);
        try {
            const res = await fetch('/api/ideas-queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'edit', index, idea: editingText.trim() }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setIdeasQueue({ ideas: data.ideas, count: data.count });
            setEditingIndex(null);
            setEditingText('');
        } catch (err: any) {
            setIdeasError(String(err));
        } finally {
            setIdeasLoading(false);
        }
    };

    const startEditing = (index: number, currentIdea: string) => {
        setEditingIndex(index);
        setEditingText(currentIdea);
    };

    const cancelEditing = () => {
        setEditingIndex(null);
        setEditingText('');
    };

    const removeIdea = async (index: number) => {
        setIdeasLoading(true);
        setIdeasError(null);
        try {
            const res = await fetch('/api/ideas-queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'remove', index }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setIdeasQueue({ ideas: data.ideas, count: data.count });
        } catch (err: any) {
            setIdeasError(String(err));
        } finally {
            setIdeasLoading(false);
        }
    };

    const moveIdea = async (index: number, direction: 'up' | 'down') => {
        if (!ideasQueue) return;
        const newIndex = direction === 'up' ? index - 1 : index + 1;
        if (newIndex < 0 || newIndex >= ideasQueue.ideas.length) return;

        setIdeasLoading(true);
        setIdeasError(null);
        try {
            const res = await fetch('/api/ideas-queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'move', index, newIndex }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setIdeasQueue({ ideas: data.ideas, count: data.count });
        } catch (err: any) {
            setIdeasError(String(err));
        } finally {
            setIdeasLoading(false);
        }
    };

    const clearQueue = async () => {
        if (!confirm('Are you sure you want to clear all ideas?')) return;

        setIdeasLoading(true);
        setIdeasError(null);
        try {
            const res = await fetch('/api/ideas-queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'clear' }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error);
            setIdeasQueue({ ideas: data.ideas, count: data.count });
        } catch (err: any) {
            setIdeasError(String(err));
        } finally {
            setIdeasLoading(false);
        }
    };

    return (
        <div className="p-8 max-w-4xl mx-auto space-y-6">
            <div>
                <h1 className="text-3xl font-bold">Pipeline Dashboard</h1>
                <p className="text-muted-foreground mt-2">
                    Manage channel niche, video ideas queue, automated publishing, and pipeline telemetry
                </p>
            </div>

            <ChannelSettingsSection />

            <PipelineSection />

            <CommentReplySection />

            <Card>
                <CardHeader>
                    <CardTitle>Shorts Schedule Times (IST)</CardTitle>
                    <CardDescription>Configure 5 ranked publish times for shorts (best to worst performance)</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    {scheduleError && (
                        <div className="text-sm text-red-600 bg-red-50 p-3 rounded">
                            {scheduleError}
                        </div>
                    )}
                    {scheduleSuccess && (
                        <div className="text-sm text-green-600 bg-green-50 p-3 rounded">
                            {scheduleSuccess}
                        </div>
                    )}

                    <div className="space-y-3">
                        {shortsTimes.map((time, index) => (
                            <div key={index} className="flex items-center gap-3">
                                <div className="w-20 text-sm font-medium text-muted-foreground">
                                    Rank {index + 1}
                                    {index === 0 && ' 🏆'}
                                </div>
                                <Input
                                    type="time"
                                    value={time}
                                    onChange={e => {
                                        const newTimes = [...shortsTimes];
                                        newTimes[index] = e.target.value;
                                        setShortsTimes(newTimes);
                                    }}
                                    disabled={scheduleLoading}
                                    className="flex-1"
                                />
                            </div>
                        ))}
                    </div>
                    <p className="text-xs text-muted-foreground">
                        Shorts are automatically assigned times based on their rank. Best shorts get Rank 1 time.
                    </p>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Long-Form Video Schedule Time (IST)</CardTitle>
                    <CardDescription>Set the default publish time for long-form YouTube videos</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <div className="flex items-end gap-4">
                        <div className="flex-1 space-y-2">
                            <Label htmlFor="longform-time">Time (24-hour format HH:MM)</Label>
                            <Input
                                id="longform-time"
                                type="time"
                                value={longFormTime}
                                onChange={e => setLongFormTime(e.target.value)}
                                disabled={scheduleLoading}
                            />
                        </div>
                    </div>
                    <p className="text-xs text-muted-foreground">
                        Current: {longFormTime} IST (Indian Standard Time)
                    </p>
                </CardContent>
            </Card>

            <div className="flex justify-end">
                <Button
                    onClick={saveScheduleTimes}
                    disabled={scheduleLoading}
                    size="lg"
                >
                    {scheduleLoading ? 'Saving...' : 'Save Schedule Times'}
                </Button>
            </div>

            <Card>
                <CardHeader>
                    <div className="flex items-center justify-between">
                        <div>
                            <CardTitle>Video Ideas Queue</CardTitle>
                            <CardDescription>Manage the queue of video ideas for generation</CardDescription>
                        </div>
                        <div className="text-sm font-medium">
                            {ideasQueue && <span className="text-muted-foreground">{ideasQueue.count} ideas</span>}
                        </div>
                    </div>
                </CardHeader>
                <CardContent className="space-y-4">
                    {ideasError && (
                        <div className="text-sm text-red-600 bg-red-50 p-3 rounded">
                            {ideasError}
                        </div>
                    )}

                    {seriesList.length > 0 && (
                        <div className="rounded-lg border bg-slate-50/60 p-3.5 space-y-2.5">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                                        📺 Series Tracks ({seriesList.length})
                                    </span>
                                </div>
                                <span className="text-xs text-muted-foreground">
                                    {seriesList.filter(s => s.hasQueuedEpisode).length} of {seriesList.length} queued
                                </span>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {seriesList.map((s) => {
                                    const isQueued = Boolean(s.hasQueuedEpisode);
                                    const isPushing = pushingSeriesId === s.id;
                                    return (
                                        <div
                                            key={s.id}
                                            className="flex items-center justify-between gap-2 p-2.5 bg-white rounded border text-xs"
                                        >
                                            <div className="min-w-0 flex-1">
                                                <div className="flex items-center gap-1.5">
                                                    <span className="font-semibold text-slate-800 truncate" title={s.title}>
                                                        {s.title}
                                                    </span>
                                                    <span className={`text-[10px] px-1.5 py-0.2 rounded font-medium ${
                                                        s.status === 'active' ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'
                                                    }`}>
                                                        {s.status}
                                                    </span>
                                                </div>
                                                <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                                                    {isQueued
                                                        ? `In queue: ${s.queuedEpisode?.topic || 'Episode active'}`
                                                        : `${s.learningQueue?.length || 0} planned in roadmap`}
                                                </p>
                                            </div>

                                            {isQueued ? (
                                                <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-1 rounded shrink-0 flex items-center gap-1">
                                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                    Queued
                                                </span>
                                            ) : (
                                                <Button
                                                    size="sm"
                                                    variant="outline"
                                                    onClick={() => pushSeriesEpisode(s.id)}
                                                    disabled={isPushing || ideasLoading}
                                                    className="h-7 text-xs font-medium border-indigo-200 text-indigo-700 hover:bg-indigo-50 shrink-0"
                                                >
                                                    {isPushing ? 'Queueing...' : 'Push to Queue'}
                                                </Button>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    <div className="space-y-2">
                        <Label>Add New Idea</Label>
                        <div className="flex gap-2">
                            <Textarea
                                placeholder="Enter a video idea, e.g., 'How DNS Works' or 'Docker Containers Explained'"
                                value={newIdea}
                                onChange={e => setNewIdea(e.target.value)}
                                onKeyDown={e => {
                                    if (e.key === 'Enter' && e.ctrlKey) {
                                        addIdea();
                                    }
                                }}
                                className="flex-1"
                                rows={2}
                            />
                            <Button
                                onClick={addIdea}
                                disabled={!newIdea.trim() || ideasLoading}
                            >
                                Add
                            </Button>
                        </div>
                        <Input
                            placeholder="Creator notes (optional): your opinion, war story, or trade-off to build the script on"
                            value={newIdeaNotes}
                            onChange={e => setNewIdeaNotes(e.target.value)}
                            className="text-xs"
                        />
                        <p className="text-xs text-muted-foreground">Press Ctrl+Enter to add</p>
                    </div>

                    {ideasQueue && ideasQueue.ideas.length > 0 ? (
                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <Label>Current Queue ({ideasQueue.count})</Label>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={clearQueue}
                                    disabled={ideasLoading}
                                    className="text-red-600 hover:text-red-700"
                                >
                                    Clear All
                                </Button>
                            </div>

                            <div className="border rounded-md divide-y max-h-96 overflow-y-auto">
                                {ideasQueue.ideas.map((idea, index) => (
                                    <div
                                        key={index}
                                        className="flex items-center gap-3 p-3 hover:bg-gray-50"
                                    >
                                        <span className="text-xs text-muted-foreground w-8">#{index + 1}</span>
                                        <div className="flex flex-col gap-1">
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => moveIdea(index, 'up')}
                                                disabled={index === 0 || ideasLoading || editingIndex === index}
                                                className="h-6 w-6 p-0"
                                                title="Move up"
                                            >
                                                ↑
                                            </Button>
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => moveIdea(index, 'down')}
                                                disabled={index === ideasQueue.ideas.length - 1 || ideasLoading || editingIndex === index}
                                                className="h-6 w-6 p-0"
                                                title="Move down"
                                            >
                                                ↓
                                            </Button>
                                        </div>
                                        {editingIndex === index ? (
                                            <div className="flex-1 flex items-center gap-2">
                                                <Textarea
                                                    value={editingText}
                                                    onChange={(e) => setEditingText(e.target.value)}
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter' && e.ctrlKey) {
                                                            editIdea(index);
                                                        } else if (e.key === 'Escape') {
                                                            cancelEditing();
                                                        }
                                                    }}
                                                    className="flex-1 text-sm"
                                                    rows={2}
                                                    autoFocus
                                                />
                                                <div className="flex flex-col gap-1">
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        onClick={() => editIdea(index)}
                                                        disabled={!editingText.trim() || ideasLoading}
                                                        className="h-8"
                                                        title="Save (Ctrl+Enter)"
                                                    >
                                                        ✓
                                                    </Button>
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        onClick={cancelEditing}
                                                        disabled={ideasLoading}
                                                        className="h-8"
                                                        title="Cancel (Esc)"
                                                    >
                                                        ✕
                                                    </Button>
                                                </div>
                                            </div>
                                        ) : (() => {
                                            let parsedIdea = null;
                                            try {
                                                parsedIdea = JSON.parse(idea);
                                            } catch (e) {
                                                // Ignore, it's a regular string
                                            }
                                            
                                            const isSeries = parsedIdea && parsedIdea.isSeries;
                                            
                                            return (
                                            <>
                                                {isSeries ? (
                                                    <div className="flex-1 flex flex-col gap-1 border-l-4 border-indigo-500 pl-3 py-1 bg-indigo-50/30 rounded-r-md overflow-hidden">
                                                        <div className="flex items-center gap-2">
                                                            <span className="text-[10px] font-semibold text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded flex items-center uppercase tracking-wider">
                                                                📺 Series: {parsedIdea.seriesContext?.seriesTitle || 'Unknown Series'}
                                                            </span>
                                                        </div>
                                                        <p className="text-sm font-medium">{parsedIdea.topic}</p>
                                                        {parsedIdea.seriesContext?.learningObjective && (
                                                            <p className="text-xs text-muted-foreground truncate" title={parsedIdea.seriesContext.learningObjective}>
                                                                {parsedIdea.seriesContext.learningObjective}
                                                            </p>
                                                        )}
                                                    </div>
                                                ) : (
                                                    <p className="flex-1 text-sm break-words">{idea}</p>
                                                )}
                                                
                                                <div className="flex flex-col gap-1 sm:flex-row sm:gap-2">
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        onClick={() => startEditing(index, idea)}
                                                        disabled={ideasLoading || editingIndex !== null || isSeries}
                                                        className="text-blue-600 hover:text-blue-700 disabled:opacity-30 h-8 w-8 p-0"
                                                        title={isSeries ? "Cannot edit series episodes directly" : "Edit idea"}
                                                    >
                                                        ✎
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        onClick={() => removeIdea(index)}
                                                        disabled={ideasLoading || editingIndex !== null}
                                                        className="text-red-600 hover:text-red-700 h-8 w-8 p-0"
                                                        title="Remove idea"
                                                    >
                                                        ✕
                                                    </Button>
                                                </div>
                                            </>
                                        )})()}
                                    </div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className="text-center py-8 text-muted-foreground border rounded-md border-dashed">
                            <p>No ideas in queue</p>
                            <p className="text-xs mt-1">Add your first video idea above</p>
                        </div>
                    )}
                </CardContent>
            </Card>
        </div>
    );
}

