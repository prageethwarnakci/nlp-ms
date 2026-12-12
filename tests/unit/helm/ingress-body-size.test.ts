/**
 * Unit Test: the ingress body limit follows the server's body cap (GitHub issue #345, OpenSpec change
 * bound-mcp-ingest-session-and-query-length, design D2).
 *
 * - The chart passes knowledge.validation.minContentLength / maxContentLength to the server as plain decimal integers.
 *   Helm reads a values-file number as a float64, which `quote` printed in exponent form ("1.048576e+07", "2e+07"); the
 *   server rejects that form and falls back to its default, so a values-file limit had no effect. Any other value is
 *   passed as its string form, as before, and the server's own fallback applies.
 * - With the ingress enabled, nginx.ingress.kubernetes.io/proxy-body-size is the server's body cap in bytes,
 *   6 × M + 1,048,576, where M is the content maximum the server ends up using (parsePositiveIntEnv and the min/max
 *   fallback of knowledgeContentLimits, src/interfaces/request-limits.ts). An effective maximum above 10^12 fails
 *   rendering. An annotation the operator sets, in ingress.annotations or the global annotations, wins.
 *
 * Every expected number is written out. Values files are piped to `helm template -f -`.
 */
import { describe, expect, test } from 'vitest';
import * as yaml from 'js-yaml';
import { parseYamlDocs, runHelmTemplate } from './_helpers/helm-template';

const ANNOTATION = 'nginx.ingress.kubernetes.io/proxy-body-size';
/** 6 × 10,485,760 + 1,048,576: the server's body cap with the default content maximum. */
const DEFAULT_CAP = '63963136';

interface K8sResource {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  spec?: { template?: { spec?: { containers?: Array<{ name: string; env?: Array<{ name: string; value?: string }> }> } } };
}

interface Render {
  status: number | null;
  stderr: string;
  docs: K8sResource[];
}

/** `helm template` of ./charts with `valuesYaml` piped as a values file and `args` appended. */
function helmTemplate(valuesYaml: string, args: string[] = []): Render {
  const run = runHelmTemplate({ values: valuesYaml, args });
  const docs = run.status === 0 ? (parseYamlDocs(run.stdout) as K8sResource[]) : [];
  return { status: run.status, stderr: run.stderr, docs };
}

/**
 * A values file: the ingress enabled, `validation` under knowledge.validation, and `extra` (its `ingress` merged into the
 * enabled ingress). js-yaml writes a string such as "010" quoted, so Helm reads it as a string, and a number unquoted.
 */
function withValidation(validation: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string {
  const ingress = { enabled: true, ...((extra.ingress as Record<string, unknown> | undefined) ?? {}) };
  return yaml.dump({ ...extra, ingress, knowledge: { validation } });
}

function ingressAnnotations(render: Render): Record<string, string> {
  expect(render.stderr, 'helm template must succeed').toBe('');
  expect(render.status).toBe(0);
  const ingress = render.docs.find((doc) => doc.kind === 'Ingress');
  expect(ingress, 'an Ingress must be rendered').toBeDefined();
  return ingress!.metadata.annotations ?? {};
}

const bodySize = (render: Render): string | undefined => ingressAnnotations(render)[ANNOTATION];

function contentEnv(render: Render): { min?: string; max?: string } {
  const deployment = render.docs.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === 'test-release-nlp-ms');
  expect(deployment, 'the server Deployment must be rendered').toBeDefined();
  const env = deployment!.spec!.template!.spec!.containers!.find((container) => container.name === 'mcp-server')!.env ?? [];
  const value = (name: string) => env.find((entry) => entry.name === name)?.value;
  return { min: value('KNOWLEDGE_CONTENT_MIN_LENGTH'), max: value('KNOWLEDGE_CONTENT_MAX_LENGTH') };
}

describe.concurrent('the ingress body limit follows the server body cap (#345)', () => {
  describe('the default values', () => {
    test('proxy-body-size is 63963136 bytes, and the content limits reach the server as plain integers', () => {
      const render = helmTemplate(withValidation());

      expect(bodySize(render)).toBe(DEFAULT_CAP);
      expect(contentEnv(render)).toEqual({ min: '50', max: '10485760' });
    });

    test('the other default ingress annotations are unchanged', () => {
      expect(ingressAnnotations(helmTemplate(withValidation()))).toEqual({
        [ANNOTATION]: DEFAULT_CAP,
        'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600',
        'nginx.ingress.kubernetes.io/proxy-send-timeout': '3600',
        'nginx.ingress.kubernetes.io/proxy-buffering': 'off',
        'nginx.ingress.kubernetes.io/proxy-request-buffering': 'off',
      });
    });

    test('with the ingress disabled the env vars are still plain integers, and no Ingress is rendered', () => {
      const render = helmTemplate('');

      expect(render.docs.some((doc) => doc.kind === 'Ingress')).toBe(false);
      expect(contentEnv(render)).toEqual({ min: '50', max: '10485760' });
    });
  });

  describe('a raised content limit raises the ingress limit', () => {
    test('a values-file maxContentLength of 20000000 gives 121048576, and the server gets "20000000", not "2e+07"', () => {
      const render = helmTemplate(withValidation({ maxContentLength: 20000000 }));

      expect(bodySize(render)).toBe('121048576');
      expect(contentEnv(render).max).toBe('20000000');
    });

    test('the same value from --set gives the same', () => {
      const render = helmTemplate(withValidation(), ['--set', 'knowledge.validation.maxContentLength=20000000']);

      expect(bodySize(render)).toBe('121048576');
      expect(contentEnv(render).max).toBe('20000000');
    });

    test('a string "20000000" gives the same', () => {
      const render = helmTemplate(withValidation({ maxContentLength: '20000000' }));

      expect(bodySize(render)).toBe('121048576');
      expect(contentEnv(render).max).toBe('20000000');
    });

    test('an invalid minimum falls back to 50, so a valid maximum still applies', () => {
      const render = helmTemplate(withValidation({ minContentLength: 'abc', maxContentLength: 20000000 }));

      expect(bodySize(render)).toBe('121048576');
      expect(contentEnv(render)).toEqual({ min: 'abc', max: '20000000' });
    });

    test('a lowered maximum lowers it: 400000 gives 3448576', () => {
      expect(bodySize(helmTemplate(withValidation({ maxContentLength: 400000 })))).toBe('3448576');
    });
  });

  describe('a maximum the server ignores gives the default cap, and is passed to the server as before', () => {
    test.each([
      ['a maximum not above the minimum', { minContentLength: 5000, maxContentLength: 4000 }, { min: '5000', max: '4000' }],
      ['a maximum equal to the minimum', { minContentLength: 5000, maxContentLength: 5000 }, { min: '5000', max: '5000' }],
      ['"10m"', { maxContentLength: '10m' }, { min: '50', max: '10m' }],
      ['0', { maxContentLength: 0 }, { min: '50', max: '0' }],
      ['a negative value', { maxContentLength: -5 }, { min: '50', max: '-5' }],
      ['a fractional value', { maxContentLength: 100.5 }, { min: '50', max: '100.5' }],
      ['an invalid minimum, with a maximum below the default minimum', { minContentLength: 'abc', maxContentLength: 40 }, { min: 'abc', max: '40' }],
      ['an empty string', { maxContentLength: '' }, { min: '50', max: '' }],
    ])('%s', (_name, validation, env) => {
      const render = helmTemplate(withValidation(validation));

      expect(bodySize(render)).toBe(DEFAULT_CAP);
      expect(contentEnv(render)).toEqual(env);
    });
  });

  describe('a digit string is read in decimal, as the server reads it, never in octal', () => {
    test('a maximum of "010" is 10 characters, not above the minimum of 50: the default cap', () => {
      const render = helmTemplate(withValidation({ maxContentLength: '010' }));

      expect(bodySize(render)).toBe(DEFAULT_CAP);
      expect(contentEnv(render).max).toBe('010');
    });

    test('a minimum of "010" with a maximum of 20 gives 6 × 20 + 1048576', () => {
      expect(bodySize(helmTemplate(withValidation({ minContentLength: '010', maxContentLength: 20 })))).toBe('1048696');
    });

    test('a minimum of "010" is 10, not 8: a maximum of 9 is not above it, so the default cap', () => {
      expect(bodySize(helmTemplate(withValidation({ minContentLength: '010', maxContentLength: 9 })))).toBe(DEFAULT_CAP);
    });

    test('a maximum of "010" is 10, not 8: above a minimum of 9, it gives 6 × 10 + 1048576', () => {
      expect(bodySize(helmTemplate(withValidation({ minContentLength: 9, maxContentLength: '010' })))).toBe('1048636');
    });
  });

  describe('an absurd maximum fails rendering', () => {
    test('a maximum of exactly 10^12 renders: 6000001048576', () => {
      const render = helmTemplate(withValidation({ maxContentLength: 1_000_000_000_000 }));

      expect(bodySize(render)).toBe('6000001048576');
      expect(contentEnv(render).max).toBe('1000000000000');
    });

    test.each([
      ['2000000000000', 2_000_000_000_000, '2000000000000'],
      ['one above 10^12', 1_000_000_000_001, '1000000000001'],
      ['a string over the bound', '2000000000000', '2000000000000'],
    ])('%s fails, with a message naming the value', (_name, maxContentLength, written) => {
      const render = helmTemplate(withValidation({ maxContentLength }));

      expect(render.status).not.toBe(0);
      expect(render.stderr).toContain('knowledge.validation.maxContentLength');
      expect(render.stderr).toContain(written);
    });

    test('a YAML 1e20 fails (over the bound), not wrapped into a negative or clamped number', () => {
      const render = helmTemplate('ingress:\n  enabled: true\nknowledge:\n  validation:\n    maxContentLength: 1e20\n');

      expect(render.status).not.toBe(0);
      expect(render.stderr).toContain('100000000000000000000');
      expect(render.stderr).not.toContain('9223372036854775807');
      expect(render.stderr).not.toContain('-9223372036854775808');
    });

    test('with the ingress disabled the bound does not apply: the value is passed to the server', () => {
      const render = helmTemplate('knowledge:\n  validation:\n    maxContentLength: 2000000000000\n');

      expect(render.status).toBe(0);
      expect(contentEnv(render).max).toBe('2000000000000');
    });
  });

  describe('an annotation the operator sets wins', () => {
    test('ingress.annotations', () => {
      const render = helmTemplate(withValidation({}, { ingress: { annotations: { [ANNOTATION]: '100m' } } }));

      expect(bodySize(render)).toBe('100m');
    });

    test('the global annotations', () => {
      const render = helmTemplate(withValidation({}, { annotations: { [ANNOTATION]: '50m' } }));

      expect(bodySize(render)).toBe('50m');
    });

    test('ingress.annotations over the global annotations', () => {
      const render = helmTemplate(withValidation({}, { annotations: { [ANNOTATION]: '50m' }, ingress: { annotations: { [ANNOTATION]: '100m' } } }));

      expect(bodySize(render)).toBe('100m');
    });

    test('an explicit "0" (nginx: no limit) is kept, not taken for unset', () => {
      expect(bodySize(helmTemplate(withValidation({}, { ingress: { annotations: { [ANNOTATION]: '0' } } })))).toBe('0');
    });
  });

  // Design D8 (review finding CR-002): the bound on the content maximum is evaluated whether the annotation is derived or
  // set by the operator. Before, an explicit annotation skipped it, and a maximum above 10^12 reached the server.
  describe('the bound applies with an explicit annotation (#345 D8)', () => {
    test.each([
      ['in ingress.annotations', { ingress: { annotations: { [ANNOTATION]: '100m' } } }],
      ['in the global annotations', { annotations: { [ANNOTATION]: '50m' } }],
      ['in both', { annotations: { [ANNOTATION]: '50m' }, ingress: { annotations: { [ANNOTATION]: '100m' } } }],
    ])('a maximum of 2000000000000 with the annotation set %s fails, with a message naming the value', (_name, extra) => {
      const render = helmTemplate(withValidation({ maxContentLength: 2_000_000_000_000 }, extra));

      expect(render.status).not.toBe(0);
      expect(render.stderr).toContain('knowledge.validation.maxContentLength');
      expect(render.stderr).toContain('2000000000000');
    });

    test('the same from --set-string with a --set-string local override fails (the reviewer\'s reproduction)', () => {
      const render = helmTemplate('', [
        '--set',
        'ingress.enabled=true',
        '--set-string',
        'knowledge.validation.maxContentLength=2000000000000',
        '--set-string',
        'ingress.annotations.nginx\\.ingress\\.kubernetes\\.io/proxy-body-size=100m',
      ]);

      expect(render.status).not.toBe(0);
      expect(render.stderr).toContain('2000000000000');
    });

    test.each([
      ['in ingress.annotations', { ingress: { annotations: { [ANNOTATION]: '100m' } } }, '100m'],
      ['in the global annotations', { annotations: { [ANNOTATION]: '50m' } }, '50m'],
    ])('an in-bound maximum with the annotation set %s still renders the override', (_name, extra, expected) => {
      const render = helmTemplate(withValidation({ maxContentLength: 1_000_000_000_000 }, extra));

      expect(bodySize(render)).toBe(expected);
      expect(contentEnv(render).max).toBe('1000000000000');
    });

    test('with the ingress disabled an override and an over-bound maximum still render, the value passed to the server', () => {
      const render = helmTemplate(
        yaml.dump({ ingress: { enabled: false, annotations: { [ANNOTATION]: '100m' } }, knowledge: { validation: { maxContentLength: 2_000_000_000_000 } } })
      );

      expect(render.status).toBe(0);
      expect(contentEnv(render).max).toBe('2000000000000');
    });
  });

  // Design D7 (audit N1): `null` is the usual Helm way to unset a key. Before, a null override rendered `null` (in
  // ingress.annotations) or dropped the annotation (in the global annotations), so nginx fell back to its 1m default.
  describe('a null or empty override counts as unset (#345 D7)', () => {
    test.each([
      ['ingress.annotations null', { ingress: { annotations: { [ANNOTATION]: null } } }],
      ['ingress.annotations ""', { ingress: { annotations: { [ANNOTATION]: '' } } }],
      ['the global annotations null', { annotations: { [ANNOTATION]: null } }],
      ['the global annotations ""', { annotations: { [ANNOTATION]: '' } }],
      ['both null', { annotations: { [ANNOTATION]: null }, ingress: { annotations: { [ANNOTATION]: null } } }],
      ['both ""', { annotations: { [ANNOTATION]: '' }, ingress: { annotations: { [ANNOTATION]: '' } } }],
    ])('%s gives the derived value', (_name, extra) => {
      const annotations = ingressAnnotations(helmTemplate(withValidation({}, extra)));

      expect(annotations[ANNOTATION]).toBe(DEFAULT_CAP);
      expect(annotations['nginx.ingress.kubernetes.io/proxy-read-timeout']).toBe('3600');
    });

    test('a null override with a raised content limit gives the raised derived value', () => {
      const render = helmTemplate(withValidation({ maxContentLength: 20000000 }, { ingress: { annotations: { [ANNOTATION]: null } } }));

      expect(bodySize(render)).toBe('121048576');
    });

    test.each([
      ['null', null],
      ['""', ''],
    ])('ingress.annotations %s with the global annotations set: the global value wins', (_name, local) => {
      const render = helmTemplate(withValidation({}, { annotations: { [ANNOTATION]: '50m' }, ingress: { annotations: { [ANNOTATION]: local } } }));

      expect(bodySize(render)).toBe('50m');
    });

    test.each([
      ['null', null],
      ['""', ''],
    ])('the global annotations %s with ingress.annotations set: the ingress value wins', (_name, global) => {
      const render = helmTemplate(withValidation({}, { annotations: { [ANNOTATION]: global }, ingress: { annotations: { [ANNOTATION]: '100m' } } }));

      expect(bodySize(render)).toBe('100m');
    });
  });
});
