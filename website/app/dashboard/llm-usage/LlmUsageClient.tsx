"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RefreshCw, AlertCircle, CheckCircle2, Sparkles, Database, ArrowRightLeft } from "lucide-react";

interface UsageBucket {
  calls: number;
  cacheHits: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  avgUncachedIn: number;
  avgCachedIn: number;
  avgTotalIn: number;
  avgOut: number;
  avgThought: number;
  cacheHitRate: number;
  cachedTokenShare: number;
}

interface FeatureUsage extends UsageBucket {
  feature: string;
  models: Array<UsageBucket & { model: string }>;
}

interface ModelUsage extends UsageBucket {
  model: string;
  todayCalls?: number;
}

interface DailyUsage extends UsageBucket {
  date: string;
}

interface UsageApiResponse {
  ok: boolean;
  days: number;
  totals: UsageBucket;
  byFeature: FeatureUsage[];
  byModel: ModelUsage[];
  daily: DailyUsage[];
  error?: string;
}

interface ModelPricing {
  id: string;
  provider: "gemini" | "claude";
  inputPer1M: number;
  cachedInputPer1M: number;
  cacheWritePer1M: number;
  outputPer1M: number;
  source: "live" | "fallback";
}

interface PricingApiResponse {
  ok: boolean;
  source: "live" | "fallback";
  sourceUrl: string;
  fetchedAt: string;
  models: ModelPricing[];
}

const HIGH_STATIC_PROMPT_FEATURES = new Set([
  "scene_storyboard",
  "scene_html",
  "scene_html_fallback",
  "scene_html_fix",
  "script_generation",
  "comment_reply",
]);

// Verified from aistudio.google.com/rate-limit (shared per project/key).
const FREE_TIER_RPD: Record<string, number> = {
  "gemini-3.8-flash": 20,
  "gemini-3.6-flash": 20,
  "gemini-3-flash-preview": 20,
  "gemini-2.5-flash-lite": 20,
  "gemini-3.5-flash-lite": 500,
  "gemini-3.1-flash-lite": 500,
};

function getFreeTierRpd(modelId: string): number | null {
  const key = modelId.toLowerCase();
  if (FREE_TIER_RPD[key]) return FREE_TIER_RPD[key];
  if (key.includes("flash-lite")) return 500;
  if (key.includes("flash")) return 20;
  return null;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString();
}

function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function resolveModelPricing(
  modelId: string,
  priceMap: Record<string, ModelPricing>,
): ModelPricing | null {
  const normalized = modelId.toLowerCase();
  if (priceMap[normalized]) return priceMap[normalized];

  // Fallback for newer/preview aliases not yet listed in the live pricing feed.
  if (normalized.includes("flash-lite")) {
    return (
      priceMap["gemini-2.5-flash-lite"] ||
      Object.values(priceMap).find((m) => m.provider === "gemini" && m.id.includes("flash-lite")) ||
      null
    );
  }
  if (normalized.includes("gemini-3") && normalized.includes("flash")) {
    return priceMap["gemini-3-flash-preview"] || priceMap["gemini-2.5-flash"] || null;
  }
  if (normalized.includes("flash")) {
    return priceMap["gemini-2.5-flash"] || null;
  }
  if (normalized.includes("pro")) {
    return Object.values(priceMap).find((m) => m.provider === "gemini" && m.id.includes("pro")) || null;
  }
  return Object.values(priceMap).find((m) => m.provider === "gemini") || null;
}

function calcCost(
  uncachedIn: number,
  cachedIn: number,
  outPlusThought: number,
  pricing: ModelPricing | null,
): number {
  if (!pricing) return 0;
  return (
    (uncachedIn * pricing.inputPer1M +
      cachedIn * pricing.cachedInputPer1M +
      outPlusThought * pricing.outputPer1M) /
    1_000_000
  );
}

export default function LlmUsageClient() {
  const [days, setDays] = useState<number>(30);
  const [usage, setUsage] = useState<UsageApiResponse | null>(null);
  const [pricingMeta, setPricingMeta] = useState<{
    source: "live" | "fallback";
    fetchedAt: string;
    sourceUrl: string;
  } | null>(null);
  const [priceMap, setPriceMap] = useState<Record<string, ModelPricing>>({});
  const [selectedClaudeId, setSelectedClaudeId] = useState<string>("");
  const [whatIfCachePct, setWhatIfCachePct] = useState<number>(60);
  const [sortBy, setSortBy] = useState<"geminiCost" | "totalTokens" | "calls">("geminiCost");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async (targetDays: number) => {
    setLoading(true);
    setError(null);
    try {
      const [usageRes, pricingRes] = await Promise.all([
        fetch(`/api/llm-usage?days=${targetDays}`, { cache: "no-store" }),
        fetch("/api/llm-usage/pricing", { cache: "no-store" }),
      ]);

      const usageJson = (await usageRes.json()) as UsageApiResponse;
      if (!usageRes.ok || !usageJson.ok) {
        throw new Error(usageJson.error || `Usage API failed (${usageRes.status})`);
      }
      setUsage(usageJson);

      if (pricingRes.ok) {
        const pricingJson = (await pricingRes.json()) as PricingApiResponse;
        const map: Record<string, ModelPricing> = {};
        for (const m of pricingJson.models || []) map[m.id] = m;
        setPriceMap(map);
        setPricingMeta({
          source: pricingJson.source,
          fetchedAt: pricingJson.fetchedAt,
          sourceUrl: pricingJson.sourceUrl,
        });
        setSelectedClaudeId((prev) => {
          if (prev && map[prev]) return prev;
          if (map["claude-sonnet-4-5"]) return "claude-sonnet-4-5";
          return pricingJson.models.find((m) => m.provider === "claude")?.id || "";
        });
      }
    } catch (err: any) {
      setError(err?.message || "Failed to load LLM usage data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData(days);
  }, [days, loadData]);

  const claudeModels = useMemo(
    () =>
      Object.values(priceMap)
        .filter((m) => m.provider === "claude")
        .sort((a, b) => a.id.localeCompare(b.id)),
    [priceMap],
  );

  const selectedClaude = selectedClaudeId ? priceMap[selectedClaudeId] || null : null;

  const editableModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of usage?.byModel || []) {
      const resolved = resolveModelPricing(m.model, priceMap);
      if (resolved) ids.add(resolved.id);
    }
    if (selectedClaudeId && priceMap[selectedClaudeId]) ids.add(selectedClaudeId);
    return Array.from(ids);
  }, [usage, priceMap, selectedClaudeId]);

  const updatePriceField = (
    modelId: string,
    field: "inputPer1M" | "cachedInputPer1M" | "outputPer1M",
    raw: string,
  ) => {
    const parsed = parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    setPriceMap((prev) => {
      const existing = prev[modelId];
      if (!existing) return prev;
      return { ...prev, [modelId]: { ...existing, [field]: parsed } };
    });
  };

  const summaryCosts = useMemo(() => {
    if (!usage) {
      return {
        geminiObserved: 0,
        geminiUncached: 0,
        claudeUncached: 0,
        claudeObservedCache: 0,
        claudeWhatIfCache: 0,
      };
    }

    let geminiObserved = 0;
    let geminiUncached = 0;
    for (const m of usage.byModel) {
      const p = resolveModelPricing(m.model, priceMap);
      const outPlusThought = m.outputTokens + m.thoughtTokens;
      geminiObserved += calcCost(m.uncachedInputTokens, m.cachedInputTokens, outPlusThought, p);
      geminiUncached += calcCost(m.totalInputTokens, 0, outPlusThought, p);
    }

    const totalIn = usage.totals.totalInputTokens;
    const totalOutPlusThought = usage.totals.outputTokens + usage.totals.thoughtTokens;
    const whatIfRatio = whatIfCachePct / 100;

    const claudeUncached = calcCost(totalIn, 0, totalOutPlusThought, selectedClaude);
    const claudeObservedCache = calcCost(
      usage.totals.uncachedInputTokens,
      usage.totals.cachedInputTokens,
      totalOutPlusThought,
      selectedClaude,
    );
    const claudeWhatIfCache = calcCost(
      totalIn * (1 - whatIfRatio),
      totalIn * whatIfRatio,
      totalOutPlusThought,
      selectedClaude,
    );

    return {
      geminiObserved,
      geminiUncached,
      claudeUncached,
      claudeObservedCache,
      claudeWhatIfCache,
    };
  }, [usage, priceMap, selectedClaude, whatIfCachePct]);

  const featureRows = useMemo(() => {
    if (!usage) return [];
    const rows = usage.byFeature.map((f) => {
      let geminiCost = 0;
      for (const fm of f.models) {
        const p = resolveModelPricing(fm.model, priceMap);
        geminiCost += calcCost(fm.uncachedInputTokens, fm.cachedInputTokens, fm.outputTokens + fm.thoughtTokens, p);
      }
      const outPlusThought = f.outputTokens + f.thoughtTokens;
      const claudeCost = calcCost(f.uncachedInputTokens, f.cachedInputTokens, outPlusThought, selectedClaude);
      const claudeWhatIfCost = calcCost(
        f.totalInputTokens * (1 - whatIfCachePct / 100),
        f.totalInputTokens * (whatIfCachePct / 100),
        outPlusThought,
        selectedClaude,
      );
      const isCacheCandidate =
        HIGH_STATIC_PROMPT_FEATURES.has(f.feature) && f.cachedTokenShare < 0.2 && f.calls > 0;
      return { ...f, geminiCost, claudeCost, claudeWhatIfCost, isCacheCandidate };
    });

    return rows.sort((a, b) => {
      if (sortBy === "calls") return b.calls - a.calls;
      if (sortBy === "totalTokens") return b.totalTokens - a.totalTokens;
      return b.geminiCost - a.geminiCost;
    });
  }, [usage, priceMap, selectedClaude, whatIfCachePct, sortBy]);

  const maxDailyTokens = useMemo(() => {
    if (!usage) return 1;
    return Math.max(
      1,
      ...usage.daily.map((d) => d.uncachedInputTokens + d.cachedInputTokens + d.outputTokens + d.thoughtTokens),
    );
  }, [usage]);

  const cacheSavings = Math.max(0, summaryCosts.geminiUncached - summaryCosts.geminiObserved);

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {[7, 14, 30].map((d) => (
            <Button
              key={d}
              size="sm"
              variant={days === d ? "default" : "outline"}
              onClick={() => setDays(d)}
              disabled={loading}
            >
              Last {d}d
            </Button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {pricingMeta && (
            <Badge variant={pricingMeta.source === "live" ? "secondary" : "outline"} className="gap-1">
              {pricingMeta.source === "live" ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
              )}
              {pricingMeta.source === "live" ? "Live pricing" : "Fallback pricing"}
            </Badge>
          )}
          <Button size="sm" variant="outline" onClick={() => loadData(days)} disabled={loading}>
            <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* KPI cards */}
      {usage && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Successful Calls</CardDescription>
              <CardTitle className="text-2xl">{fmtInt(usage.totals.calls)}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              Over last {usage.days} days (Redis TTL: 30d)
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Avg Input / Call</CardDescription>
              <CardTitle className="text-2xl">{fmtInt(usage.totals.avgTotalIn)}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {fmtInt(usage.totals.avgUncachedIn)} uncached · {fmtInt(usage.totals.avgCachedIn)} cached
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Avg Output / Call</CardDescription>
              <CardTitle className="text-2xl">{fmtInt(usage.totals.avgOut)}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              +{fmtInt(usage.totals.avgThought)} thinking tokens/call
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Cache Hit Rate</CardDescription>
              <CardTitle className="text-2xl">{fmtPct(usage.totals.cacheHitRate)}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {fmtPct(usage.totals.cachedTokenShare)} of input tokens cached
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Est. Gemini Cost</CardDescription>
              <CardTitle className="text-2xl">{fmtUsd(summaryCosts.geminiObserved)}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-emerald-700 dark:text-emerald-400">
              Saved {fmtUsd(cacheSavings)} via caching
            </CardContent>
          </Card>
        </div>
      )}

      {/* Claude Migration & Prompt Caching Simulator */}
      {usage && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <ArrowRightLeft className="w-4 h-4" />
                  Gemini vs. Claude Cost Comparator
                </CardTitle>
                <CardDescription>
                  Thinking tokens are billed at the output rate. Pricing is fetched live on page load from LiteLLM.
                </CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Label htmlFor="claude-model-select" className="text-xs text-muted-foreground">
                  Target Claude model
                </Label>
                <select
                  id="claude-model-select"
                  value={selectedClaudeId}
                  onChange={(e) => setSelectedClaudeId(e.target.value)}
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                >
                  {claudeModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id} (${m.inputPer1M}/1M in · ${m.outputPer1M}/1M out)
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-lg border p-3 bg-slate-50 dark:bg-zinc-900">
                <p className="text-xs text-muted-foreground">Gemini (observed cache)</p>
                <p className="text-xl font-semibold mt-1">{fmtUsd(summaryCosts.geminiObserved)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {usage.totals.calls > 0 ? `${fmtUsd(summaryCosts.geminiObserved / usage.totals.calls)} / call` : "—"}
                </p>
              </div>
              <div className="rounded-lg border p-3 bg-slate-50 dark:bg-zinc-900">
                <p className="text-xs text-muted-foreground">Gemini (0% cached)</p>
                <p className="text-xl font-semibold mt-1">{fmtUsd(summaryCosts.geminiUncached)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">Baseline without caching</p>
              </div>
              <div className="rounded-lg border p-3 bg-indigo-50/60 dark:bg-indigo-950/30 border-indigo-200 dark:border-indigo-900">
                <p className="text-xs text-muted-foreground">Claude (0% cached)</p>
                <p className="text-xl font-semibold mt-1">{fmtUsd(summaryCosts.claudeUncached)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {summaryCosts.geminiObserved > 0
                    ? `${(summaryCosts.claudeUncached / summaryCosts.geminiObserved).toFixed(1)}× Gemini`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border p-3 bg-emerald-50/60 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900">
                <p className="text-xs text-muted-foreground">Claude ({whatIfCachePct}% cached input)</p>
                <p className="text-xl font-semibold mt-1">{fmtUsd(summaryCosts.claudeWhatIfCache)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {summaryCosts.geminiObserved > 0
                    ? `${(summaryCosts.claudeWhatIfCache / summaryCosts.geminiObserved).toFixed(1)}× Gemini`
                    : "—"}
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <Label htmlFor="cache-slider">What-if prompt cache hit % (input tokens read from cache)</Label>
                <span className="font-semibold tabular-nums">{whatIfCachePct}%</span>
              </div>
              <input
                id="cache-slider"
                type="range"
                min={0}
                max={90}
                step={5}
                value={whatIfCachePct}
                onChange={(e) => setWhatIfCachePct(Number(e.target.value))}
                className="w-full accent-indigo-600"
              />
              <p className="text-xs text-muted-foreground">
                Note: Claude explicit prompt caching charges a one-time cache write rate (typically 1.25× input for 5m TTL)
                and 0.1× input on cache reads — high-volume repeated system prompts break even after 1–2 hits.
              </p>
            </div>

            {editableModelIds.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                  Override model prices ($ per 1M tokens)
                </summary>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b text-muted-foreground">
                        <th className="py-1.5 pr-3">Model</th>
                        <th className="py-1.5 pr-3">Input / 1M</th>
                        <th className="py-1.5 pr-3">Cached Read / 1M</th>
                        <th className="py-1.5">Output / 1M</th>
                      </tr>
                    </thead>
                    <tbody>
                      {editableModelIds.map((id) => {
                        const p = priceMap[id];
                        if (!p) return null;
                        return (
                          <tr key={id} className="border-b last:border-0">
                            <td className="py-1.5 pr-3 font-mono">{id}</td>
                            <td className="py-1.5 pr-3">
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={p.inputPer1M}
                                onChange={(e) => updatePriceField(id, "inputPer1M", e.target.value)}
                                className="h-7 w-24 text-xs"
                              />
                            </td>
                            <td className="py-1.5 pr-3">
                              <Input
                                type="number"
                                step="0.001"
                                min="0"
                                value={p.cachedInputPer1M}
                                onChange={(e) => updatePriceField(id, "cachedInputPer1M", e.target.value)}
                                className="h-7 w-24 text-xs"
                              />
                            </td>
                            <td className="py-1.5">
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={p.outputPer1M}
                                onChange={(e) => updatePriceField(id, "outputPer1M", e.target.value)}
                                className="h-7 w-24 text-xs"
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </CardContent>
        </Card>
      )}

      {/* Daily Trend */}
      {usage && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Daily Token Usage</CardTitle>
            <CardDescription>
              Stacked daily totals: uncached input (indigo), cached input (emerald), output + thinking (amber).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {usage.totals.calls === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                <Database className="w-6 h-6 mx-auto mb-2 opacity-50" />
                No successful Gemini calls recorded yet in this window. New calls will populate automatically.
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-end gap-1 h-44 border-b pb-1">
                  {usage.daily.map((d) => {
                    const outTotal = d.outputTokens + d.thoughtTokens;
                    const sum = d.uncachedInputTokens + d.cachedInputTokens + outTotal;
                    const totalH = (sum / maxDailyTokens) * 100;
                    const uncachedH = sum > 0 ? (d.uncachedInputTokens / sum) * totalH : 0;
                    const cachedH = sum > 0 ? (d.cachedInputTokens / sum) * totalH : 0;
                    const outH = sum > 0 ? (outTotal / sum) * totalH : 0;
                    return (
                      <div
                        key={d.date}
                        className="flex-1 h-full flex flex-col justify-end group relative"
                        title={`${d.date}: ${d.calls} calls | ${fmtInt(d.uncachedInputTokens)} uncached in | ${fmtInt(d.cachedInputTokens)} cached in | ${fmtInt(outTotal)} out+thought`}
                      >
                        <div className="w-full bg-amber-500/90 rounded-t-[2px]" style={{ height: `${outH}%` }} />
                        <div className="w-full bg-emerald-500/90" style={{ height: `${cachedH}%` }} />
                        <div className="w-full bg-indigo-500/90" style={{ height: `${uncachedH}%` }} />
                      </div>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>{usage.daily[0]?.date}</span>
                  <div className="flex items-center gap-4">
                    <span className="flex items-center gap-1">
                      <span className="inline-block w-2.5 h-2.5 rounded-sm bg-indigo-500" /> Uncached In
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="inline-block w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Cached In
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="inline-block w-2.5 h-2.5 rounded-sm bg-amber-500" /> Output + Thought
                    </span>
                  </div>
                  <span>{usage.daily[usage.daily.length - 1]?.date}</span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Per-Feature Table */}
      {usage && usage.byFeature.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Per-Feature Breakdown</CardTitle>
                <CardDescription>Average token shape per call to decide which workflows belong on Claude.</CardDescription>
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">Sort:</span>
                {(
                  [
                    ["geminiCost", "Cost"],
                    ["totalTokens", "Tokens"],
                    ["calls", "Calls"],
                  ] as const
                ).map(([key, label]) => (
                  <Button
                    key={key}
                    size="sm"
                    variant={sortBy === key ? "secondary" : "ghost"}
                    className="h-7 px-2 text-xs"
                    onClick={() => setSortBy(key)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm text-left border-collapse">
              <thead>
                <tr className="border-b text-xs text-muted-foreground">
                  <th className="py-2 pr-3">Feature</th>
                  <th className="py-2 pr-3 text-right">Calls</th>
                  <th className="py-2 pr-3 text-right">Avg Uncached In</th>
                  <th className="py-2 pr-3 text-right">Avg Cached In</th>
                  <th className="py-2 pr-3 text-right">Avg Out</th>
                  <th className="py-2 pr-3 text-right">Avg Thought</th>
                  <th className="py-2 pr-3 text-right">Cache Hit %</th>
                  <th className="py-2 pr-3 text-right">Gemini Est.</th>
                  <th className="py-2 pr-3 text-right">Claude ({whatIfCachePct}%)</th>
                  <th className="py-2 text-right">Δ</th>
                </tr>
              </thead>
              <tbody>
                {featureRows.map((row) => (
                  <tr key={row.feature} className="border-b last:border-0">
                    <td className="py-2 pr-3 font-mono text-xs">
                      <div className="flex items-center gap-1.5">
                        <span>{row.feature}</span>
                        {row.isCacheCandidate && (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 gap-0.5 text-amber-700 border-amber-300">
                            <Sparkles className="w-2.5 h-2.5" /> Cache
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(row.calls)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(row.avgUncachedIn)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                      {fmtInt(row.avgCachedIn)}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(row.avgOut)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{fmtInt(row.avgThought)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtPct(row.cacheHitRate)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums font-medium">{fmtUsd(row.geminiCost)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtUsd(row.claudeWhatIfCost)}</td>
                    <td className="py-2 text-right tabular-nums text-xs text-muted-foreground">
                      {row.geminiCost > 0 ? `${(row.claudeWhatIfCost / row.geminiCost).toFixed(1)}×` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {/* Per-Model Table */}
      {usage && usage.byModel.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Per-Model Breakdown</CardTitle>
            <CardDescription>
              Actual winning Gemini model after fallback rotation. Today&apos;s calls use UTC day (AI Studio resets at midnight PT).
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm text-left border-collapse">
              <thead>
                <tr className="border-b text-xs text-muted-foreground">
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 pr-3 text-right">Calls</th>
                  <th className="py-2 pr-3 text-right">Today (UTC) / RPD</th>
                  <th className="py-2 pr-3 text-right">Avg Uncached In</th>
                  <th className="py-2 pr-3 text-right">Avg Cached In</th>
                  <th className="py-2 pr-3 text-right">Avg Out</th>
                  <th className="py-2 pr-3 text-right">Avg Thought</th>
                  <th className="py-2 text-right">Est. Cost</th>
                </tr>
              </thead>
              <tbody>
                {usage.byModel.map((m) => {
                  const p = resolveModelPricing(m.model, priceMap);
                  const cost = calcCost(m.uncachedInputTokens, m.cachedInputTokens, m.outputTokens + m.thoughtTokens, p);
                  const todayCalls = m.todayCalls ?? 0;
                  const rpd = getFreeTierRpd(m.model);
                  const rpdPct = rpd ? todayCalls / rpd : 0;
                  const rpdClass = rpdPct >= 1
                    ? "text-red-600 dark:text-red-400 font-semibold"
                    : rpdPct >= 0.8
                      ? "text-amber-600 dark:text-amber-400 font-medium"
                      : "text-muted-foreground";
                  return (
                    <tr key={m.model} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-mono text-xs">{m.model}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(m.calls)}</td>
                      <td className={`py-2 pr-3 text-right tabular-nums text-xs ${rpdClass}`}>
                        {fmtInt(todayCalls)} / {rpd ? fmtInt(rpd) : "—"}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(m.avgUncachedIn)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(m.avgCachedIn)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(m.avgOut)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{fmtInt(m.avgThought)}</td>
                      <td className="py-2 text-right tabular-nums font-medium">{fmtUsd(cost)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
