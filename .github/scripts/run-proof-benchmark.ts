/**
 * Isolated Docker runner for untrusted script-proposed micro-benchmarks.
 * Intended to run inside a CI job with permissions: {}, NO secrets, and persist-credentials: false.
 * Usage: npx tsx .github/scripts/run-proof-benchmark.ts <proposal.json> <out-result.json>
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { validateBenchmarkProposal, validateBenchmarkResult } from '../../shared/services/proof-engine';

const TIMEOUT_MS = 30_000;
const MEMORY_MB = 512;
const CPUS = '1';
const IMAGE = process.env.PROOF_SANDBOX_IMAGE || 'proof-sandbox:local';

function main() {
    const proposalPath = process.argv[2];
    const outPath = process.argv[3] || 'benchmark-result.json';

    const drop = (reason: string) => {
        console.error(`[ProofEngine] Dropping benchmark: ${reason}`);
        fs.writeFileSync(outPath, 'null', 'utf8');
        process.exit(0);
    };

    if (!proposalPath || !fs.existsSync(proposalPath)) {
        drop('no benchmark proposal provided');
    }

    let rawProposal: unknown;
    try {
        rawProposal = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
    } catch {
        drop('invalid JSON in proposal');
        return;
    }

    const proposal = validateBenchmarkProposal(rawProposal);
    if (!proposal) {
        drop('proposal failed validation (only small pure Node benchmarks are allowed)');
        return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-bench-'));
    try {
        const scriptFile = path.join(tmpDir, 'bench.mjs');
        fs.writeFileSync(scriptFile, proposal.code, 'utf8');

        // Zero network, strict CPU/memory/PID caps, read-only rootfs, hard timeout.
        const stdout = execFileSync(
            'docker',
            [
                'run', '--rm',
                '--network', 'none',
                `--cpus=${CPUS}`,
                `--memory=${MEMORY_MB}m`,
                '--pids-limit=64',
                '--read-only',
                '--tmpfs', '/tmp:size=64m',
                '--security-opt', 'no-new-privileges',
                '-v', `${scriptFile}:/sandbox/bench.mjs:ro`,
                IMAGE,
            ],
            { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 }
        );

        const rawMetrics = JSON.parse(stdout.trim());
        const validated = validateBenchmarkResult({
            title: proposal.title,
            method: proposal.method,
            environment: {
                runtime: `Docker ${IMAGE} (network=none)`,
                cpus: CPUS,
                memoryLimitMb: MEMORY_MB,
                ranAt: new Date().toISOString(),
            },
            metrics: Array.isArray(rawMetrics) ? rawMetrics : rawMetrics?.metrics,
        });

        if (!validated) {
            drop('sandbox output failed strict JSON schema validation');
            return;
        }

        fs.writeFileSync(outPath, JSON.stringify(validated, null, 2), 'utf8');
        console.error(`[ProofEngine] Verified benchmark saved to ${outPath} (${validated.metrics.length} metrics)`);
    } catch (err) {
        drop(err instanceof Error ? err.message : String(err));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

main();
