/**
 * Proof Engine: validates untrusted micro-benchmark outputs strictly.
 * Never invents numbers — returns null on any schema violation so the benchmark is dropped.
 */

export interface BenchmarkProposal {
    language: 'node';
    title: string;
    method: string;
    code: string;
}

export interface BenchmarkMetric {
    name: string;
    value: number;
    unit: string;
}

export interface BenchmarkEnvironment {
    runtime: string;
    cpus: string;
    memoryLimitMb: number;
    ranAt: string;
}

export interface BenchmarkResult {
    title: string;
    method: string;
    environment: BenchmarkEnvironment;
    metrics: BenchmarkMetric[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: Set<string>): boolean {
    return Object.keys(obj).every(k => allowed.has(k));
}

export function validateBenchmarkProposal(raw: unknown): BenchmarkProposal | null {
    if (!isPlainObject(raw)) return null;
    if (raw.language !== 'node') return null;
    if (typeof raw.title !== 'string' || raw.title.trim().length === 0 || raw.title.length > 120) return null;
    if (typeof raw.method !== 'string' || raw.method.trim().length === 0 || raw.method.length > 300) return null;
    if (typeof raw.code !== 'string' || raw.code.trim().length === 0 || raw.code.length > 8_000) return null;
    return {
        language: 'node',
        title: raw.title.trim(),
        method: raw.method.trim(),
        code: raw.code,
    };
}

export function validateBenchmarkResult(raw: unknown): BenchmarkResult | null {
    if (!isPlainObject(raw)) return null;
    if (!hasOnlyKeys(raw, new Set(['title', 'method', 'environment', 'metrics']))) return null;
    if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 120) return null;
    if (typeof raw.method !== 'string' || !raw.method.trim() || raw.method.length > 300) return null;

    if (!isPlainObject(raw.environment)) return null;
    if (!hasOnlyKeys(raw.environment, new Set(['runtime', 'cpus', 'memoryLimitMb', 'ranAt']))) return null;
    if (typeof raw.environment.runtime !== 'string' || !raw.environment.runtime.trim()) return null;
    if (typeof raw.environment.cpus !== 'string' || !raw.environment.cpus.trim()) return null;
    if (typeof raw.environment.memoryLimitMb !== 'number' || !Number.isFinite(raw.environment.memoryLimitMb) || raw.environment.memoryLimitMb <= 0) return null;
    if (typeof raw.environment.ranAt !== 'string' || Number.isNaN(Date.parse(raw.environment.ranAt))) return null;

    if (!Array.isArray(raw.metrics) || raw.metrics.length === 0 || raw.metrics.length > 10) return null;
    const metrics: BenchmarkMetric[] = [];
    for (const m of raw.metrics) {
        if (!isPlainObject(m)) return null;
        if (!hasOnlyKeys(m, new Set(['name', 'value', 'unit']))) return null;
        if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 60) return null;
        if (typeof m.value !== 'number' || !Number.isFinite(m.value) || m.value < 0) return null;
        if (typeof m.unit !== 'string' || !m.unit.trim() || m.unit.length > 24) return null;
        metrics.push({ name: m.name.trim(), value: m.value, unit: m.unit.trim() });
    }

    return {
        title: raw.title.trim(),
        method: raw.method.trim(),
        environment: {
            runtime: raw.environment.runtime.trim(),
            cpus: raw.environment.cpus.trim(),
            memoryLimitMb: raw.environment.memoryLimitMb,
            ranAt: raw.environment.ranAt,
        },
        metrics,
    };
}

export function formatProofBlockForPrompt(result: BenchmarkResult | null | undefined): string {
    if (!result) return '';
    const lines = result.metrics.map(m => `- ${m.name}: ${m.value} ${m.unit}`).join('\n');
    return `\nMEASURED BENCHMARK PROOF (cite ONLY these verified numbers — do not alter or invent any):\nTitle: ${result.title}\nMethod: ${result.method}\nEnvironment: ${result.environment.runtime}, ${result.environment.cpus} CPU, ${result.environment.memoryLimitMb} MB RAM (${result.environment.ranAt})\nResults:\n${lines}\n`;
}
