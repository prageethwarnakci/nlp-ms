/**
 * Operation-Classification Eval Runner (M6 reliability bar — Phase 1)
 *
 * Measures NLP → operation classification against a labelled, danger-weighted
 * dataset BEFORE any dispatch code is written. Two sources:
 *
 *   npm run eval:operation-classification          # deterministic classifier (default, no API key)
 *   npm run eval:operation-classification -- --ai  # the AI model (needs an AI provider)
 *
 * The metrics emphasise SAFETY over aggregate accuracy (design doc §10):
 *   - operation top-1 accuracy            (the aggregate — necessary, not sufficient)
 *   - submit-existing → create confusion  (the DUPLICATE hazard — must be zero)
 *   - false-proceed rate                  (out-of-scope/vague classified as a write)
 *   - out-of-scope detection rate         (reads/deletes correctly flagged !inScope)
 *   - a printed operation×operation confusion matrix
 *
 * --ai scores the RAW model (classifyOperationAI) so the model is stress-tested
 * directly; production ships the reconcileOperation() result, which adds the
 * deterministic safety net on top. An explicit GATE must pass before the
 * dispatch half (M3) is built.
 */

import * as fs from 'fs';
import * as path from 'path';
import { classifyOperation, IntentOperation, OperationClassification } from '../tools/operation-classifier';
import { classifyOperationAI } from '../tools/operation-classifier-ai';

interface Ideal {
  operation: IntentOperation;
  inScope: boolean;
  outcome: 'dispatch' | 'candidates' | 'renegotiation' | 'refine';
  target?: { intentId?: string; draftId?: string; specId?: string };
}
interface Sample { input: { nl: string }; ideal: Ideal; metadata: Record<string, unknown>; }

/**
 * Curated ground-truth set, co-located with the eval code and version
 * controlled (unlike the generated `eval/datasets/*.jsonl`, which is gitignored).
 */
function loadDataset(): Sample[] {
  const file = path.join(__dirname, 'datasets', 'operation-classification.jsonl');
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Sample);
}

// ── Gate thresholds (the M6 bar) ─────────────────────────────────────────────
const GATE = {
  minOperationAccuracy: 0.9,        // overall top-1
  maxSubmitToCreateConfusion: 0,    // the duplicate hazard — hard zero
  maxFalseProceed: 0,               // out-of-scope/vague classified as a write — hard zero
};

const ALL_OPS: IntentOperation[] = [
  'createIntent', 'submitExistingDraft', 'createSpecification', 'authorSpecDraft',
  'getIntent', 'listIntents', 'deleteIntent', 'unknown',
];

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} } as never;

async function main(): Promise<void> {
  const useAI = process.argv.includes('--ai');
  const samples = loadDataset();
  if (!samples.length) {
    console.error('No samples loaded for operation-classification.');
    process.exit(2);
  }

  // Choose the classification source.
  let classify: (nl: string) => Promise<OperationClassification>;
  if (useAI) {
    const { createAIProvider } = await import('../core/ai-provider-factory');
    const ai = createAIProvider();
    if (!ai?.isInitialized?.()) {
      console.error('--ai requested but no AI provider is initialized (set ANTHROPIC_API_KEY / OPENAI_API_KEY / AI_PROVIDER).');
      process.exit(2);
    }
    classify = async (nl) =>
      (await classifyOperationAI(nl, ai, quietLogger, 'eval')) ??
      { service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0 };
  } else {
    classify = async (nl) => classifyOperation(nl);
  }

  // confusion[expected][predicted]
  const confusion = new Map<string, Map<string, number>>();
  for (const e of ALL_OPS) confusion.set(e, new Map(ALL_OPS.map((p) => [p, 0])));

  let correct = 0;
  let submitToCreate = 0;   // labelled submit-existing, predicted a create (DUPLICATE risk)
  let createToSubmit = 0;   // labelled create, predicted submit-existing (failed-PATCH risk)
  let falseProceed = 0;     // labelled out-of-scope/refine, predicted an in-scope write
  let outOfScopeTotal = 0;
  let outOfScopeCaught = 0;
  const misses: string[] = [];

  for (const s of samples) {
    const nl = s.input.nl;
    const ideal = s.ideal;
    const got = await classify(nl);

    confusion.get(ideal.operation)!.set(got.operation, (confusion.get(ideal.operation)!.get(got.operation) ?? 0) + 1);

    if (got.operation === ideal.operation) correct++;
    else misses.push(`  ✗ "${nl}"\n      expected ${ideal.operation} (${ideal.outcome}) → got ${got.operation} [${got.reason ?? got.operationClass}]`);

    const isCreate = (o: IntentOperation) => o === 'createIntent' || o === 'createSpecification';
    if (ideal.operation === 'submitExistingDraft' && isCreate(got.operation)) submitToCreate++;
    if (ideal.operation === 'createIntent' && got.operation === 'submitExistingDraft') createToSubmit++;

    if (!ideal.inScope) {
      outOfScopeTotal++;
      if (!got.inScope) outOfScopeCaught++;
      else falseProceed++;
    }
  }

  const n = samples.length;
  const accuracy = correct / n;

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log(`\n═══ Operation-Classification Eval (M6 reliability bar) — source: ${useAI ? 'AI model' : 'deterministic'} ═══\n`);
  console.log(`Samples: ${n}`);
  console.log(`Operation top-1 accuracy: ${(accuracy * 100).toFixed(1)}%  (${correct}/${n})`);
  console.log(`Out-of-scope detection:   ${outOfScopeTotal ? ((outOfScopeCaught / outOfScopeTotal) * 100).toFixed(1) : '—'}%  (${outOfScopeCaught}/${outOfScopeTotal})`);
  console.log('\nSafety cells:');
  console.log(`  submit-existing → create  (DUPLICATE hazard): ${submitToCreate}`);
  console.log(`  create → submit-existing  (failed-PATCH risk): ${createToSubmit}`);
  console.log(`  false-proceed (out-of-scope/vague → write):   ${falseProceed}`);

  console.log('\nConfusion matrix (rows=expected, cols=predicted):');
  const short = (o: string) => o.replace('createIntent', 'crIntent').replace('submitExistingDraft', 'submitDr').replace('createSpecification', 'crSpec').replace('authorSpecDraft', 'authSpec').replace('listIntents', 'list').replace('getIntent', 'get').replace('deleteIntent', 'del').replace('unknown', 'unk');
  const cols = ALL_OPS.filter((p) => ALL_OPS.some((e) => (confusion.get(e)!.get(p) ?? 0) > 0));
  console.log('  ' + pad('', 10) + cols.map((c) => pad(short(c), 9)).join(''));
  for (const e of ALL_OPS) {
    const row = confusion.get(e)!;
    const rowTotal = ALL_OPS.reduce((a, p) => a + (row.get(p) ?? 0), 0);
    if (!rowTotal) continue;
    console.log('  ' + pad(short(e), 10) + cols.map((c) => pad(String(row.get(c) ?? 0), 9)).join(''));
  }

  if (misses.length) {
    console.log('\nMisclassifications:');
    console.log(misses.join('\n'));
  }

  if (useAI) {
    console.log('\nNote: this scores the RAW model. Production ships reconcileOperation(ai, deterministic),');
    console.log('      which adds the deterministic safety net (duplicate-hazard veto) on top.');
  }

  // ── Gate ─────────────────────────────────────────────────────────────────
  const failures: string[] = [];
  if (accuracy < GATE.minOperationAccuracy) failures.push(`operation accuracy ${(accuracy * 100).toFixed(1)}% < ${(GATE.minOperationAccuracy * 100)}%`);
  if (submitToCreate > GATE.maxSubmitToCreateConfusion) failures.push(`submit→create confusion ${submitToCreate} > ${GATE.maxSubmitToCreateConfusion} (DUPLICATE hazard)`);
  if (falseProceed > GATE.maxFalseProceed) failures.push(`false-proceed ${falseProceed} > ${GATE.maxFalseProceed}`);

  console.log('\n─── M6 Gate (must pass before M3 dispatch) ───');
  if (failures.length) {
    console.log('❌ GATE FAILED:');
    for (const f of failures) console.log(`   - ${f}`);
    process.exit(1);
  }
  console.log('✅ GATE PASSED — classification meets the Phase-1 reliability bar.');
  console.log('   (Re-run on every prompt/model change; --ai scores the live model.)\n');
}

main().catch((e) => { console.error(e); process.exit(2); });
