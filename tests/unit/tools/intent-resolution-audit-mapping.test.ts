/**
 * PRD #40: buildResolutionAuditData mapping — pinned separately from the
 * live DB integration (tests/unit/db/audit-repository.test.ts) since this is
 * pure mapping logic with no I/O.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildResolutionAuditData, IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { auditResolution } from '../../../src/db/audit-repository';
import { dummyValue } from '../ci/_helpers/ai-key-provider-cases';
import { AI_SPEC_ID, aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

describe('buildResolutionAuditData', () => {
  it('derives domain_key from constraints.serviceType', () => {
    const result: IntentResolutionResult = {
      resolved: true,
      constraints: { locationId: 'AU-NSW-SYD-001', serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
    };
    const audit = buildResolutionAuditData('req-1', 'create a load balancer in Sydney', undefined, result, 'both');
    expect(audit.domain_key).toBe('load-balancing');
    expect(audit.location_id).toBe('AU-NSW-SYD-001');
  });

  it('sets domain_key to null when constraints are absent', () => {
    const result: IntentResolutionResult = { resolved: false };
    const audit = buildResolutionAuditData('req-2', 'weather in London', undefined, result, null);
    expect(audit.domain_key).toBeNull();
  });

  it('passes through the given resolution_path unchanged', () => {
    const result: IntentResolutionResult = { resolved: true };
    expect(buildResolutionAuditData('r', 'x', undefined, result, 'ai').resolution_path).toBe('ai');
    expect(buildResolutionAuditData('r', 'x', undefined, result, 'regex').resolution_path).toBe('regex');
    expect(buildResolutionAuditData('r', 'x', undefined, result, 'both').resolution_path).toBe('both');
    expect(buildResolutionAuditData('r', 'x', undefined, result).resolution_path).toBeNull();
  });

  it('maps operation, specification, targets, and dispatch readiness', () => {
    const result: IntentResolutionResult = {
      resolved: true,
      confidence: 0.9,
      specification: { specId: 'ispec-lb-001', specKey: 'lb-spec', expressionIri: 'https://example.com/v1' },
      operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0 },
      targets: { maxLatencyMs: 50 },
      dispatch: { ready: true, confirmationToken: 'tok' },
    };
    const audit = buildResolutionAuditData('req-3', 'create a load balancer', undefined, result, 'both');
    expect(audit.spec_id).toBe('ispec-lb-001');
    expect(audit.spec_key).toBe('lb-spec');
    expect(audit.operation_service).toBe('ic-ms');
    expect(audit.operation_name).toBe('createIntent');
    expect(audit.operation_class).toBe('create');
    expect(audit.targets).toEqual({ maxLatencyMs: 50 });
    expect(audit.dispatch_ready).toBe(true);
  });

  it('carries session_id through when present, null when absent', () => {
    const result: IntentResolutionResult = { resolved: false };
    expect(buildResolutionAuditData('r', 'x', 'sess-1', result).session_id).toBe('sess-1');
    expect(buildResolutionAuditData('r', 'x', undefined, result).session_id).toBeNull();
  });
});

/**
 * GitHub issue #449: the `resolutions` row stored the AI-written `specification.specId` unbounded (`spec_id TEXT`, btree-indexed).
 * It is cut to the identifier bound (64) and flattened to one line with credential-shaped text redacted, the same value the
 * 'AI resolution succeeded' log line carries (#409), so a log line and its audit row show the same id. The 64 is written out on
 * purpose: a test that read the production constant could not catch a change to it. Only the row changes, never the result.
 */
describe('buildResolutionAuditData spec_id bound (#449)', () => {
  const IDENTIFIER_BOUND = 64;
  const withSpecId = (specId: string | undefined): IntentResolutionResult => ({
    resolved: true,
    specification: specId === undefined ? undefined : { specId, specKey: 'lb-spec', expressionIri: 'https://example.com/v1' },
  });
  const specIdOf = (specId: string | undefined) => buildResolutionAuditData('r', 'x', undefined, withSpecId(specId)).spec_id;

  it('stores a normal ispec id exactly as written', () => {
    expect(specIdOf('ispec-hss-001')).toBe('ispec-hss-001');
  });

  it('stores an id of exactly the bound as written, and cuts one character more', () => {
    const atBound = `ispec-${'a'.repeat(IDENTIFIER_BOUND - 'ispec-'.length)}`;
    expect(specIdOf(atBound)).toBe(atBound);
    expect(specIdOf(`${atBound}a`)!.length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
    expect(specIdOf(`${atBound}a`)).not.toBe(`${atBound}a`);
  });

  it('cuts an over-long id to at most 64 characters, with the truncation marker an operator can see', () => {
    const stored = specIdOf(`ispec-${'x'.repeat(5000)}`)!;
    expect(stored.length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
    expect(stored).toMatch(/^ispec-x+\.\.\.\(truncated\)$/);
  });

  it('stores a space-padded id trimmed while the mapped result keeps it as written', () => {
    const result = withSpecId(' ispec-hss-001 ');
    expect(buildResolutionAuditData('r', 'x', undefined, result).spec_id).toBe('ispec-hss-001');
    expect(result.specification?.specId).toBe(' ispec-hss-001 ');
  });

  it('stores a multi-line id on one line', () => {
    const stored = specIdOf('ispec-hss-001\nforged line\r\nsecond')!;
    expect(stored).not.toMatch(/[\r\n]/);
    expect(stored).toContain('ispec-hss-001');
  });

  it('redacts URL user-info in the stored id', () => {
    const password = dummyValue('password');
    const stored = specIdOf(`https://user:${password}@host.example.test/ispec-hss-001`)!;
    expect(stored).not.toContain(password);
    expect(stored).toContain('***@');
  });

  it('stores null when the specification or its id is absent', () => {
    expect(specIdOf(undefined)).toBeNull();
    expect(buildResolutionAuditData('r', 'x', undefined, { resolved: false }).spec_id).toBeNull();
  });

  it('leaves every other column as the mapping always produced it', () => {
    const row = buildResolutionAuditData('req-9', 'create', 'sess', withSpecId(`ispec-${'x'.repeat(5000)}`), 'both');
    const control = buildResolutionAuditData('req-9', 'create', 'sess', withSpecId('ispec-hss-001'), 'both');
    const rest = { ...row, id: control.id, spec_id: control.spec_id };
    expect(rest).toEqual(control);
    expect(rest.spec_key).toBe('lb-spec');
  });

  it('does not change the result it maps', () => {
    const hostile = `ispec-${'x'.repeat(5000)}\nsecond`;
    const result = withSpecId(hostile);
    buildResolutionAuditData('r', 'x', undefined, result);
    expect(result.specification?.specId).toBe(hostile);
  });
});

describe('the audit row of a real resolution carries the bounded spec_id (#449)', () => {
  beforeEach(() => {
    vi.mocked(auditResolution).mockClear();
    installKb();
  });

  async function resolveWithSpecId(specId: string) {
    const answer = aiResolved();
    answer.specification = { ...(answer.specification as object), specId };
    const result = await resolve('create surgical slice in Sydney', nlpMsAnswering(answer));
    const [row] = vi.mocked(auditResolution).mock.calls.map(([data]) => data);
    return { result, row };
  }

  it('control: a normal id reaches the row and the result as written', async () => {
    const { result, row } = await resolveWithSpecId(AI_SPEC_ID);
    expect(row.spec_id).toBe(AI_SPEC_ID);
    expect(result.specification?.specId).toBe(AI_SPEC_ID);
  });

  it('an over-long id is bounded in the row while the result keeps the id as the AI wrote it', async () => {
    const hostile = `ispec-${'x'.repeat(5000)}`;
    const { result, row } = await resolveWithSpecId(hostile);
    expect(row.spec_id!.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(row)).not.toContain('x'.repeat(100));
    expect(result.specification?.specId).toBe(hostile);
  });
});

/**
 * GitHub issue #484: the other AI-written text columns of the `resolutions` row (`domain_key`, `spec_key`, `location_id`,
 * `operation_service`, `operation_name`, `operation_class`) were stored unbounded; three are btree-indexed, where a value over
 * ~2.7 KB fails the insert and the fail-open write loses the row. Each is cut like `spec_id` (#449): 64 characters, one line,
 * credentials redacted. A catalogue value is one short token and is stored as written, because these are filter values.
 */
describe('buildResolutionAuditData bounds the other AI-written columns (#484)', () => {
  const IDENTIFIER_BOUND = 64;
  type Column = 'domain_key' | 'spec_key' | 'location_id' | 'operation_service' | 'operation_name' | 'operation_class';

  const build = (field: Column, value: string): IntentResolutionResult => {
    const result: IntentResolutionResult = {
      resolved: true,
      specification: { specId: 'ispec-hss-001', specKey: 'lb-spec', expressionIri: 'https://example.com/v1' },
      constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
      operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1 },
    };
    switch (field) {
      case 'domain_key': result.constraints!.serviceType = value; break;
      case 'spec_key': result.specification!.specKey = value; break;
      case 'location_id': result.constraints!.locationId = value; break;
      case 'operation_service': (result.operation as { service: string }).service = value; break;
      case 'operation_name': result.operation!.operation = value as never; break;
      case 'operation_class': result.operation!.operationClass = value as never; break;
    }
    return result;
  };
  const stored = (field: Column, value: string) => buildResolutionAuditData('r', 'x', undefined, build(field, value))[field];

  const catalogue: Record<Column, string> = {
    domain_key: 'load-balancing',
    spec_key: 'lb-spec',
    location_id: 'AU-NSW-SYD-HOSP-001',
    operation_service: 'ic-ms',
    operation_name: 'createIntent',
    operation_class: 'create',
  };

  describe.each(Object.keys(catalogue) as Column[])('%s', (field) => {
    it('stores a catalogue value exactly as written', () => {
      expect(stored(field, catalogue[field])).toBe(catalogue[field]);
    });

    it('stores a value of exactly the bound as written, and cuts one character more', () => {
      const atBound = 'a'.repeat(IDENTIFIER_BOUND);
      expect(stored(field, atBound)).toBe(atBound);
      expect(stored(field, `${atBound}a`)!.length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
      expect(stored(field, `${atBound}a`)).not.toBe(`${atBound}a`);
    });

    it('cuts an over-long value to at most 64 characters, with the truncation marker', () => {
      const value = stored(field, `x${'y'.repeat(5000)}`)!;
      expect(value.length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
      expect(value).toMatch(/^xy+\.\.\.\(truncated\)$/);
    });

    it('stores a multi-line value on one line', () => {
      const value = stored(field, `${catalogue[field]}\nforged line\r\nsecond`)!;
      expect(value).not.toMatch(/[\r\n]/);
      expect(value).toContain(catalogue[field]);
    });

    it('redacts URL user-info', () => {
      const password = dummyValue('password');
      const value = stored(field, `https://user:${password}@host.example.test/x`)!;
      expect(value).not.toContain(password);
      expect(value).toContain('***@');
    });

    it('does not change the result it maps', () => {
      const result = build(field, `x${'y'.repeat(5000)}\nsecond`);
      const before = JSON.stringify(result);
      buildResolutionAuditData('r', 'x', undefined, result);
      expect(JSON.stringify(result)).toBe(before);
    });
  });

  it('stores null for each column when the specification, constraints and operation are absent', () => {
    const row = buildResolutionAuditData('r', 'x', undefined, { resolved: false });
    for (const field of Object.keys(catalogue) as Column[]) {
      expect(row[field]).toBeNull();
    }
  });

  it('stores an empty locationId as the empty string it was', () => {
    expect(stored('location_id', '')).toBe('');
  });

  it('leaves the JSON columns carrying the values as the result holds them', () => {
    const hostile = `x${'y'.repeat(5000)}`;
    const row = buildResolutionAuditData('r', 'x', undefined, build('location_id', hostile));
    expect((row.constraints as { locationId: string }).locationId).toBe(hostile);
  });

  it('leaves every other column as the mapping always produced it', () => {
    const control = buildResolutionAuditData('req-9', 'create', 'sess', build('location_id', 'AU-NSW-SYD-HOSP-001'), 'both');
    const row = buildResolutionAuditData('req-9', 'create', 'sess', build('location_id', `x${'y'.repeat(5000)}`), 'both');
    const withoutVarying = (data: typeof row) => ({ ...data, id: undefined, location_id: undefined, constraints: undefined });
    expect(withoutVarying(row)).toEqual(withoutVarying(control));
  });
});
