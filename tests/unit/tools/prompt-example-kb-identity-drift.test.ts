/**
 * Prompt example ↔ KB identity drift check (GitHub issue #389).
 *
 * Since #374 (OpenSpec `compare-request-body-ids-in-verification`) the
 * deterministic reading is compared with every copy of the specification and
 * service type that the AI's result carries: the specification id (top-level
 * `specification.specId` and the body's `intentSpecification.id`), the body's
 * `expression.iri`, and the service type (top-level and body
 * `constraints.serviceType`). A copy that differs holds dispatch with
 * `VERIFICATION_CONTRADICTED`, and no override releases it.
 *
 * So a concrete value in a prompt example is only safe if it is a value the
 * knowledge base serves: a live model that copies it verbatim must still agree
 * with the deterministic path. #389 was exactly this drift — the success example
 * in prompts/intent-resolution.md carried an `expressionIri` whose host was not
 * the one the KB's spec identity catalogue serves for `ispec-hss-001`.
 *
 * This test scans every prompt file (prompts/, including partials, and
 * shared-prompts/) for example values of those fields (plus `specKey`, which
 * travels in the same catalogue row and body object) and asserts each one is
 * either:
 *   - an explicit placeholder (`<resolved expression.iri>`), which no model
 *     would copy as a value, or
 *   - a value the KB serves, read with the production parsers
 *     (SpecCatalogueResolver, ServiceTypeRegistry, per `nlp-kb/<domain>/`).
 * And within one example answer (an outermost `{ ... }`, nested request-body
 * objects included), the concrete spec id, spec key and iri come from one
 * catalogue row, and each concrete service type is one that row's domain serves.
 *
 * Same shape as domain-priority-kb-drift.test.ts and
 * operation-catalogue-spec-drift.test.ts: read the real KB data, so drift
 * fails here instead of as a held dispatch at runtime. The KB is the private
 * `examples/knowledgebase/im` submodule; the KB-backed tests skip when it is not
 * checked out (CI's build job checks it out). The checker's own positive and
 * negative cases use an inline KB and always run.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ServiceTypeRegistry, SpecCatalogueResolver, type Specification } from '../../../src/tools/service-type-registry.js';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const KB_DIR = path.join(REPO_ROOT, 'examples/knowledgebase/im/baseline/nlp-kb');
const PROMPT_DIRS = ['prompts', 'shared-prompts'].map((d) => path.join(REPO_ROOT, d));

/** A catalogue row, with the KB domain (`nlp-kb/<domain>/`) that serves it. */
interface ServedSpec extends Specification {
  domain: string;
}

/** What the KB serves, as the deterministic path parses it. */
interface KbIdentity {
  specs: ServedSpec[];
  /** Canonical service type → the KB domains whose resolution config serves it. */
  serviceTypes: Map<string, Set<string>>;
}

/** Field of a prompt example value, named after the catalogue column it must match. */
type IdentityField = 'specId' | 'specKey' | 'iri' | 'serviceType';
type SpecField = Exclude<IdentityField, 'serviceType'>;

interface ExampleValue {
  file: string;
  field: IdentityField;
  value: string;
}

/**
 * A placeholder is a whole value in angle brackets, the style of the request
 * body template (`"iri": "<resolved expression.iri>"`). A model reads it as
 * "fill this in", never as a value to copy.
 */
const PLACEHOLDER = /^<[^<>]+>$/;

/** `"key": "value"` pairs for the compared fields, anywhere in a prompt (fenced example or prose). */
const FIELD_PAIR = /"(specId|specKey|expressionIri|iri|serviceType)"\s*:\s*"([^"]*)"/g;

/** The body's `intentSpecification` object, whose `id` is the specification id. */
const INTENT_SPECIFICATION_OBJECT = /"intentSpecification"\s*:\s*\{([^{}]*)\}/g;

const ID_PAIR = /"id"\s*:\s*"([^"]*)"/;

function fieldOf(key: string): IdentityField {
  return key === 'expressionIri' ? 'iri' : (key as IdentityField);
}

function listMarkdown(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => path.join(e.parentPath, e.name))
    .sort();
}

/** The KB's text per domain: `nlp-kb/<domain>/*.md` joined; top-level files under domain ''. */
function loadKbIdentity(): KbIdentity | null {
  if (!fs.existsSync(KB_DIR)) return null; // im submodule not checked out
  const byDomain: Record<string, string> = {};
  for (const f of listMarkdown(KB_DIR)) {
    const parts = path.relative(KB_DIR, f).split(path.sep);
    const domain = parts.length > 1 ? parts[0] : '';
    byDomain[domain] = `${byDomain[domain] ?? ''}\n\n${fs.readFileSync(f, 'utf8')}`;
  }
  return kbIdentityFromDomains(byDomain);
}

function kbIdentityFromDomains(byDomain: Record<string, string>): KbIdentity {
  const specs: ServedSpec[] = [];
  const serviceTypes = new Map<string, Set<string>>();
  for (const [domain, text] of Object.entries(byDomain)) {
    const catalogue = new SpecCatalogueResolver();
    catalogue.extractFromKBText(text);
    specs.push(...catalogue.getAllSpecs().map((s) => ({ ...s, domain })));
    const registry = new ServiceTypeRegistry();
    registry.extractFromKBText(text);
    for (const type of registry.getCanonicalTypes()) {
      serviceTypes.set(type, (serviceTypes.get(type) ?? new Set()).add(domain));
    }
  }
  return { specs, serviceTypes };
}

/**
 * Each outermost balanced `{ ... }` in a prompt: one example answer, with every
 * nested object in it (a request body's sibling `intentSpecification` and
 * `expression` included). An unclosed `{` takes the rest of the text, which can
 * only make the check stricter.
 */
function outermostObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (text[i] === '}' && depth > 0) {
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  if (depth > 0) out.push(text.slice(start));
  return out;
}

/**
 * An example with its `"candidates": [ ... ]` arrays removed. An ambiguity
 * answer's candidates name several service types on purpose; everything else
 * in one example is a copy of that one answer's values.
 */
function withoutCandidates(example: string): string {
  let out = '';
  let i = 0;
  for (const m of example.matchAll(/"candidates"\s*:\s*\[/g)) {
    const at = m.index ?? 0;
    if (at < i) continue; // nested inside a candidates array already removed
    out += example.slice(i, at);
    let depth = 0;
    let j = at + m[0].length - 1;
    for (; j < example.length; j++) {
      if (example[j] === '[') depth++;
      else if (example[j] === ']' && --depth === 0) break;
    }
    i = j + 1;
  }
  return out + example.slice(i);
}

/** Every example value of a compared field in one prompt text. */
function exampleValues(file: string, text: string): ExampleValue[] {
  const out: ExampleValue[] = [];
  for (const [, key, value] of text.matchAll(FIELD_PAIR)) {
    out.push({ file, field: fieldOf(key), value });
  }
  for (const [, body] of text.matchAll(INTENT_SPECIFICATION_OBJECT)) {
    const id = body.match(ID_PAIR);
    if (id) out.push({ file, field: 'specId', value: id[1] });
  }
  return out;
}

function catalogueHas(kb: KbIdentity, field: IdentityField, value: string): boolean {
  if (field === 'serviceType') return kb.serviceTypes.has(value);
  return kb.specs.some((s) => s[field] === value);
}

/**
 * Every drifted example value in one prompt text, as readable lines. Empty when:
 *   - each value is a placeholder or a value the KB serves, and
 *   - in each example (outermost object, `candidates` arrays aside), the
 *     concrete service type copies (top-level and body) are one value, and
 *   - the concrete spec id, spec key and iri all come from one catalogue row,
 *     whose KB domain serves that service type.
 * #374 compares all of these copies with one deterministic reading, so a mixed
 * example is held even when each value alone is served. An ambiguity answer's
 * `candidates` legitimately lists several domains, so it is not paired.
 */
function driftIn(file: string, text: string, kb: KbIdentity): string[] {
  const drift: string[] = [];

  for (const { field, value } of exampleValues(file, text)) {
    if (PLACEHOLDER.test(value)) continue;
    if (!catalogueHas(kb, field, value)) {
      drift.push(`${file}: ${field} "${value}" is neither a placeholder nor a value the knowledge base serves`);
    }
  }

  for (const example of outermostObjects(text)) {
    const answerValues = exampleValues(file, withoutCandidates(example)).filter((v) => !PLACEHOLDER.test(v.value));
    const typeCopies = [...new Set(answerValues.filter((v) => v.field === 'serviceType').map((v) => v.value))];
    if (typeCopies.length > 1) {
      drift.push(`${file}: serviceType copies ${typeCopies.map((t) => `"${t}"`).join(', ')} disagree in one example`);
    }

    const concrete = answerValues.filter((v) => catalogueHas(kb, v.field, v.value));
    const specValues = concrete.filter((v) => v.field !== 'serviceType');
    if (specValues.length === 0) continue;
    const types = concrete.filter((v) => v.field === 'serviceType').map((v) => v.value);
    const together = kb.specs.some(
      (s) => specValues.every((v) => s[v.field as SpecField] === v.value) && types.every((t) => kb.serviceTypes.get(t)!.has(s.domain)),
    );
    if (!together) {
      const values = [...new Set(concrete.map((v) => `${v.field} "${v.value}"`))].join(', ');
      drift.push(`${file}: ${values} sit in one example but no catalogue row and its domain serve them together`);
    }
  }

  return drift;
}

function readPrompts(): Array<{ file: string; text: string }> {
  return PROMPT_DIRS.flatMap(listMarkdown).map((f) => ({
    file: path.relative(REPO_ROOT, f),
    text: fs.readFileSync(f, 'utf8'),
  }));
}

// ── The checker itself (inline KB, always runs) ─────────────────────────────

const CATALOGUE_HEADER = '| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |\n|---|---|---|---|---|';
const HSS_IRI = 'https://kb.example/tio/hospital-surgical-slice/v1.0';
const LB_IRI = 'https://kb.example/tio/application-load-balancer/v2.1';
const MC_IRI = 'https://kb.example/tio/mobile-connectivity/v1.0';

const INLINE_KB = kbIdentityFromDomains({
  'surgical-slice': [
    CATALOGUE_HEADER,
    `| surgical slice | \`ispec-hss-001\` | \`hospital-surgical-slice-spec\` | \`${HSS_IRI}\` | \`1.20\` |`,
    '```json',
    '{ "serviceTypes": { "surgical slice": "surgical-connectivity" } }',
    '```',
  ].join('\n'),
  'load-balancer': [
    CATALOGUE_HEADER,
    `| load balancer | \`ispec-lb-001\` | \`application-load-balancer-spec\` | \`${LB_IRI}\` | \`2.1\` |`,
    '```json',
    '{ "serviceTypes": { "load balancer": "load-balancing" } }',
    '```',
  ].join('\n'),
  // One domain, one spec, two service types: the real mobile-connectivity shape (CR-002).
  'mobile-connectivity': [
    CATALOGUE_HEADER,
    `| mobile broadband, IoT | \`ispec-mc-001\` | \`mobile-connectivity-spec\` | \`${MC_IRI}\` | \`1.0\` |`,
    '```json',
    '{ "serviceTypes": { "mobile broadband": "mobile-broadband", "IoT": "iot-connectivity" } }',
    '```',
  ].join('\n'),
});

/** One resolved answer shaped like the prompt's success example, with its body copies. */
function answer(top: { specId: string; iri: string; serviceType: string }, body: { id: string; iri: string; serviceType: string }): string {
  return `{
  "resolved": true,
  "requestBody": {
    "intentSpecification": { "id": "${body.id}", "specKey": "<resolved specKey>" },
    "expression": { "iri": "${body.iri}", "expressionValue": { "context": { "constraints": { "serviceType": "${body.serviceType}" } } } }
  },
  "specification": { "specId": "${top.specId}", "expressionIri": "${top.iri}" },
  "constraints": { "serviceType": "${top.serviceType}" }
}`;
}

const HSS = { specId: 'ispec-hss-001', id: 'ispec-hss-001', iri: HSS_IRI, serviceType: 'surgical-connectivity' };
const LB = { specId: 'ispec-lb-001', id: 'ispec-lb-001', iri: LB_IRI, serviceType: 'load-balancing' };
const MC = { specId: 'ispec-mc-001', id: 'ispec-mc-001', iri: MC_IRI, serviceType: 'mobile-broadband' };
const UNRESOLVED_SPEC = { specId: '<resolved intentSpecification.id>', id: '<resolved intentSpecification.id>', iri: '<resolved expression.iri>' };

describe('prompt example identity checker', () => {
  test('reads the inline knowledge base with the production parsers, per domain', () => {
    expect(INLINE_KB.specs.map((s) => [s.specId, s.domain])).toEqual([
      ['ispec-hss-001', 'surgical-slice'],
      ['ispec-lb-001', 'load-balancer'],
      ['ispec-mc-001', 'mobile-connectivity'],
    ]);
    expect([...INLINE_KB.serviceTypes].map(([t, d]) => [t, [...d]])).toEqual([
      ['surgical-connectivity', ['surgical-slice']],
      ['load-balancing', ['load-balancer']],
      ['mobile-broadband', ['mobile-connectivity']],
      ['iot-connectivity', ['mobile-connectivity']],
    ]);
  });

  test('accepts example values the knowledge base serves, each example from its own row', () => {
    const text = `${answer(HSS, HSS)}\n\nAnother example:\n${answer(LB, LB)}\n\n${answer(MC, MC)}`;
    expect(driftIn('ok.md', text, INLINE_KB)).toEqual([]);
  });

  test('an ambiguity answer may list service types from several domains when it names no specification', () => {
    const text = '{ "resolved": false, "candidates": [ { "serviceType": "surgical-connectivity" }, { "serviceType": "load-balancing" } ] }';
    expect(driftIn('candidates.md', text, INLINE_KB)).toEqual([]);
  });

  test('accepts explicit placeholders for every compared field', () => {
    const text = [
      '"intentSpecification": { "id": "<resolved intentSpecification.id>", "specKey": "<resolved specKey>" }',
      '"expression": { "iri": "<resolved expression.iri>" }',
      '"specification": { "specId": "<resolved intentSpecification.id>", "expressionIri": "<resolved expression.iri>" }',
      '{ "serviceType": "<canonical-type>" }',
    ].join('\n');
    expect(driftIn('placeholders.md', text, INLINE_KB)).toEqual([]);
  });

  test('rejects an expression iri whose host the knowledge base does not serve (#389)', () => {
    const text = '"specification": { "specId": "ispec-hss-001", "expressionIri": "https://mycsp.com.au/tio/hospital-surgical-slice/v1.0" }';
    expect(driftIn('drift.md', text, INLINE_KB)).toEqual([
      'drift.md: iri "https://mycsp.com.au/tio/hospital-surgical-slice/v1.0" is neither a placeholder nor a value the knowledge base serves',
    ]);
  });

  test('rejects a body iri, a specification id and a service type the knowledge base does not serve', () => {
    const text = [
      '"intentSpecification": { "id": "ispec-edge-001" }',
      '"expression": { "iri": "https://other.example/tio/x/v1.0" }',
      '"constraints": { "serviceType": "edge-compute" }',
    ].join('\n');
    expect(driftIn('drift.md', text, INLINE_KB)).toEqual([
      'drift.md: iri "https://other.example/tio/x/v1.0" is neither a placeholder nor a value the knowledge base serves',
      'drift.md: serviceType "edge-compute" is neither a placeholder nor a value the knowledge base serves',
      'drift.md: specId "ispec-edge-001" is neither a placeholder nor a value the knowledge base serves',
    ]);
  });

  test('rejects served values from different catalogue rows in one object', () => {
    const text = `"specification": { "specId": "ispec-hss-001", "expressionIri": "${LB_IRI}" }`;
    expect(driftIn('mixed.md', text, INLINE_KB)).toEqual([
      `mixed.md: specId "ispec-hss-001", iri "${LB_IRI}" sit in one example but no catalogue row and its domain serve them together`,
    ]);
  });

  test('rejects a request body whose sibling intentSpecification.id and expression.iri come from different rows (CR-001)', () => {
    const text = answer(
      { specId: '<resolved intentSpecification.id>', iri: '<resolved expression.iri>', serviceType: '<resolved>' },
      { id: 'ispec-hss-001', iri: LB_IRI, serviceType: '<resolved>' },
    );
    expect(driftIn('body.md', text, INLINE_KB)).toEqual([
      `body.md: iri "${LB_IRI}", specId "ispec-hss-001" sit in one example but no catalogue row and its domain serve them together`,
    ]);
  });

  test('rejects an answer whose top-level specification and body copies name different rows', () => {
    const drift = driftIn('copies.md', answer(HSS, LB), INLINE_KB);
    expect(drift).toHaveLength(2);
    expect(drift[0]).toBe('copies.md: serviceType copies "load-balancing", "surgical-connectivity" disagree in one example');
    expect(drift[1]).toMatch(/no catalogue row and its domain serve them together$/);
  });

  test('rejects a service type that the specification row\'s domain does not serve', () => {
    const lbType = { ...HSS, serviceType: 'load-balancing' };
    expect(driftIn('domain.md', answer(lbType, lbType), INLINE_KB)).toEqual([
      `domain.md: iri "${HSS_IRI}", serviceType "load-balancing", specId "ispec-hss-001" sit in one example but no catalogue row and its domain serve them together`,
    ]);
  });

  test('rejects top-level and body service types that differ although one domain serves both (CR-002)', () => {
    expect(driftIn('same-domain.md', answer(MC, { ...MC, serviceType: 'iot-connectivity' }), INLINE_KB)).toEqual([
      'same-domain.md: serviceType copies "iot-connectivity", "mobile-broadband" disagree in one example',
    ]);
  });

  test('rejects differing service type copies when the specification values are placeholders (CR-002)', () => {
    const text = answer({ ...UNRESOLVED_SPEC, serviceType: 'mobile-broadband' }, { ...UNRESOLVED_SPEC, serviceType: 'iot-connectivity' });
    expect(driftIn('placeholder-spec.md', text, INLINE_KB)).toEqual([
      'placeholder-spec.md: serviceType copies "iot-connectivity", "mobile-broadband" disagree in one example',
    ]);
  });

  test('accepts matching service type copies beside placeholder specification values', () => {
    const iot = { ...UNRESOLVED_SPEC, serviceType: 'iot-connectivity' };
    expect(driftIn('ok.md', answer(iot, iot), INLINE_KB)).toEqual([]);
  });

  test('a bare-word value is not a placeholder: only a whole <...> value is', () => {
    const text = '{ "iri": "resolved expression.iri" } { "iri": "<a>-https://mycsp.com.au/x" }';
    expect(driftIn('bare.md', text, INLINE_KB)).toHaveLength(2);
  });
});

// ── The real prompts against the real knowledge base ────────────────────────

describe('prompt examples ↔ knowledge base identity drift', () => {
  const kb = loadKbIdentity();
  const prompts = readPrompts();

  test.skipIf(!kb)('the knowledge base parsers found the catalogue and the service types', () => {
    expect(kb!.specs.length).toBeGreaterThan(0);
    expect(kb!.specs.every((s) => s.specId && s.specKey && s.iri)).toBe(true);
    expect(kb!.serviceTypes.size).toBeGreaterThan(0);
    // The domain pairing is only meaningful if each spec's domain serves a service type.
    const domainsWithTypes = new Set([...kb!.serviceTypes.values()].flatMap((d) => [...d]));
    expect(kb!.specs.filter((s) => !domainsWithTypes.has(s.domain)).map((s) => s.specId)).toEqual([]);
  });

  test('the scanner reads the prompts and sees the request body template fields', () => {
    expect(prompts.some((p) => p.file === path.join('prompts', 'intent-resolution.md'))).toBe(true);
    expect(prompts.some((p) => p.file.startsWith(path.join('prompts', 'partials')))).toBe(true);
    const template = prompts.find((p) => p.file === path.join('prompts', 'intent-resolution.md'))!;
    const fields = new Set(exampleValues(template.file, template.text).map((v) => `${v.field}=${v.value}`));
    expect(fields).toContain('iri=<resolved expression.iri>');
    expect(fields).toContain('specId=<resolved intentSpecification.id>');
  });

  test.skipIf(!kb)('every example spec id, spec key, iri and service type in a prompt is a placeholder or a value the knowledge base serves', () => {
    const drift = prompts.flatMap((p) => driftIn(p.file, p.text, kb!));
    expect(drift, `Prompt examples that drifted from the knowledge base:\n  ${drift.join('\n  ')}`).toEqual([]);
  });
});
