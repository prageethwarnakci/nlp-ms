/**
 * Tool-Loop Iteration Usage Eval
 *
 * Measures how many AI tool-loop iterations resolveIntent's AI-primary path
 * actually uses in practice, under the current maxIterations: 8 cap
 * (intent-resolution.ts:1250). That value has no benchmark or rationale
 * behind it — this script replaces guessing with real data.
 *
 *   npm run eval:tool-loop-iterations
 *
 * Requires a configured AI provider (AI_PROVIDER/AI_MODEL/AI_PROVIDER_KEY or
 * ANTHROPIC_API_KEY) and a reachable Qdrant with the KB ingested (QDRANT_URL).
 * Does NOT modify maxIterations in production code — see the Recommendation
 * section in the printed report for a data-backed candidate value.
 */

import * as fs from 'fs';
import * as path from 'path';
import { NlpMs } from '../core/index';
import { handleResolveIntentTool } from '../tools/intent-resolution';
import type { Logger } from '../core/error-handling';
import { PluginManager } from '../core/plugin-manager';
import { initializePluginRegistry } from '../core/plugin-registry';
import { ConsoleLogger } from '../core/error-handling';

interface Sample {
  input: { nl: string; submit?: boolean };
  metadata: { source: string; line: number };
}

interface SampleResult {
  intent: string;
  iterations: number;
  resolved: boolean;
  reason?: string;
  source: string;
}

function loadDataset(): Sample[] {
  const file = path.join(__dirname, 'datasets', 'tool-loop-iterations.jsonl');
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Sample);
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n - 1) + ' ' : s + ' '.repeat(n - s.length);
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

async function main(): Promise<void> {
  const samples = loadDataset();
  if (!samples.length) {
    console.error('No samples loaded for tool-loop-iterations.');
    process.exit(2);
  }

  const nlpMs = new NlpMs();
  await nlpMs.initializeWithoutCluster();

  // searchKnowledgeBase (the AI's only tool) requires the plugin registry —
  // mirrors src/mcp/server.ts's startup sequence, which the real deployed
  // server does before ever handling a request. Without this, every KB
  // search silently returns "Plugin system not available" and the AI never
  // gets real search results.
  const pluginLogger = new ConsoleLogger('PluginManager');
  const pluginManager = new PluginManager(pluginLogger);
  const pluginConfigs = PluginManager.parsePluginConfig();
  if (pluginConfigs.length === 0) {
    console.error(
      'No plugins configured — set NLP_MS_PLUGINS_CONFIG (e.g. \'[{"name":"agentic-tools","url":"http://localhost:8080","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}]\' with the agentic-tools service port-forwarded). ' +
        'The plugin wants a bearer token on POST /execute: keep "tokenEnvVar" in the JSON and export the server token under that name ' +
        '(export PLUGIN_AUTH_AGENTIC_TOOLS=<the server token of the plugin>); with authentication off on the plugin, leave "tokenEnvVar" out.'
    );
    process.exit(2);
  }
  await pluginManager.discoverPlugins(pluginConfigs);
  initializePluginRegistry(pluginManager);
  console.log(`Plugins initialized: ${pluginManager.getStats().pluginCount} plugin(s), ${pluginManager.getStats().toolCount} tool(s)`);

  if (!nlpMs.ai?.isInitialized?.()) {
    console.error(
      'No AI provider is initialized (set ANTHROPIC_API_KEY / OPENAI_API_KEY / AI_PROVIDER / AI_PROVIDER_KEY).'
    );
    process.exit(2);
  }

  console.log(`\n═══ Tool-Loop Iteration Usage Eval ═══`);
  console.log(`Started: ${new Date().toISOString()}`);
  console.log(`Provider: ${process.env.AI_PROVIDER || 'anthropic'} / ${process.env.AI_MODEL || '(default)'}`);
  console.log(`Samples: ${samples.length}`);
  console.log(`Measured under current production cap: maxIterations: 8\n`);

  const results: SampleResult[] = [];

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    let maxIteration = 0;

    // Intercept the onIteration debug log that intent-resolution.ts's AI
    // tool-loop already emits (intent-resolution.ts:1252-1254) — the raw
    // per-request iteration signal already exists, just never aggregated.
    const trackingLogger: Logger = {
      debug(message: string, data?: Record<string, unknown>) {
        if (process.env.EVAL_DEBUG_ALL) {
          console.error(`  [debug] ${message}`, data ? JSON.stringify(data).slice(0, 300) : '');
        }
        if (message.startsWith('AI iteration') && typeof data?.iteration === 'number') {
          maxIteration = Math.max(maxIteration, data.iteration);
        }
      },
      info() {},
      warn(message, data) {
        console.error(`  [warn] ${message}`, data ? JSON.stringify(data).slice(0, 300) : '');
      },
      error(message, error, data) {
        console.error(`  [error] ${message}: ${error instanceof Error ? error.message : error}`, data ? JSON.stringify(data).slice(0, 300) : '');
      },
      fatal(message, error, data) {
        console.error(`  [fatal] ${message}: ${error instanceof Error ? error.message : error}`, data ? JSON.stringify(data).slice(0, 300) : '');
      },
    };

    const requestId = `eval-tool-loop-${i}`;
    let resolved = false;
    let reason: string | undefined;

    try {
      const response = await handleResolveIntentTool(
        { intent: sample.input.nl, submit: sample.input.submit },
        nlpMs,
        trackingLogger,
        requestId
      );
      const structured = response.structuredContent as { resolved?: boolean; errors?: Array<{ reason?: string }> } | undefined;
      resolved = structured?.resolved === true;
      reason = structured?.errors?.[0]?.reason;
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }

    results.push({
      intent: sample.input.nl,
      iterations: maxIteration,
      resolved,
      reason,
      source: sample.metadata.source,
    });

    process.stdout.write(
      `[${i + 1}/${samples.length}] iter=${maxIteration} resolved=${resolved ? 'y' : 'n'} — ${sample.input.nl.slice(0, 60)}\n`
    );
  }

  // ── Statistics ───────────────────────────────────────────────────────────
  const iterCounts = results.map((r) => r.iterations).filter((n) => n > 0);
  const sorted = [...iterCounts].sort((a, b) => a - b);
  const min = sorted[0] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  const median = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const resolvedCount = results.filter((r) => r.resolved).length;
  const successRate = (resolvedCount / results.length) * 100;

  console.log(`\n─── Summary ───`);
  console.log(`Total samples:    ${results.length}`);
  console.log(`Resolved:         ${resolvedCount}/${results.length} (${successRate.toFixed(1)}%)`);
  console.log(`Min iterations:   ${min}`);
  console.log(`Median iterations: ${median}`);
  console.log(`P95 iterations:   ${p95}`);
  console.log(`Max iterations:   ${max}`);

  // ── Histogram ────────────────────────────────────────────────────────────
  console.log(`\n─── Iteration Distribution ───`);
  const buckets = new Map<number, number>();
  for (const n of iterCounts) {
    const bucket = n >= 8 ? 8 : n;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
  }
  const maxCount = Math.max(...buckets.values(), 1);
  for (let b = 1; b <= 8; b++) {
    const count = buckets.get(b) ?? 0;
    if (count === 0 && b !== max && b !== min) continue;
    const barLen = Math.round((count / maxCount) * 40);
    const label = b === 8 ? '8+' : String(b);
    const pct = ((count / iterCounts.length) * 100).toFixed(1);
    console.log(`  ${pad(label, 3)} iterations: ${'█'.repeat(barLen)} ${count} (${pct}%)`);
  }

  // ── Per-sample table (sorted by iterations desc) ────────────────────────
  console.log(`\n─── Per-Sample Results (sorted by iterations, highest first) ───`);
  console.log(`  ${pad('Intent', 55)}${pad('Iter', 6)}${pad('Resolved', 10)}Reason`);
  const sortedResults = [...results].sort((a, b) => b.iterations - a.iterations);
  for (const r of sortedResults) {
    const intentDisplay = r.intent.length > 53 ? r.intent.slice(0, 52) + '…' : r.intent;
    console.log(
      `  ${pad(intentDisplay, 55)}${pad(String(r.iterations), 6)}${pad(r.resolved ? 'yes' : 'no', 10)}${r.reason ?? ''}`
    );
  }

  // ── Recommendation ───────────────────────────────────────────────────────
  console.log(`\n─── Recommendation ───`);
  let suggested: number;
  let rationale: string;
  if (max <= 4) {
    suggested = max + 1;
    rationale = `observed max is ${max} across ${results.length} real intents; suggest ${suggested} for a 1-iteration safety margin.`;
  } else if (max === p95) {
    suggested = max + 1;
    rationale = `p95 (${p95}) equals max (${max}) — tight distribution, no long tail; suggest ${suggested} for buffer.`;
  } else if (max - p95 > 2) {
    suggested = p95 + 2;
    rationale = `p95 is ${p95} but max is an outlier at ${max}; suggest p95+2 (${suggested}) to cover 95% of real cases with a buffer, treating the outlier as acceptable fallback-to-regex.`;
  } else if (max === 8) {
    suggested = p95 < 6 ? p95 + 2 : 8;
    rationale =
      p95 < 6
        ? `all samples fit within the current cap of 8, but p95 (${p95}) suggests ${suggested} would cover the same real cases with less wasted headroom.`
        : `at least one sample used the full current cap of 8 and p95 (${p95}) is close to it — keep 8, do not reduce.`;
  } else {
    suggested = max + 1;
    rationale = `observed max is ${max}; suggest ${suggested} for a 1-iteration safety margin.`;
  }
  console.log(`Suggested maxIterations: ${suggested}`);
  console.log(`Rationale: ${rationale}`);
  console.log(
    `\nThis is a recommendation only — maxIterations: 8 in intent-resolution.ts was NOT changed by this script. That is a follow-up decision for the user once this data is reviewed.\n`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
