/**
 * Unit Test: the chart renders more than one nlp-ms server replica only when Postgres is configured
 * (GitHub issue #406, OpenSpec change lift-single-replica-guard, design D3; the guard began as #350 item 2)
 *
 * Dispatch tokens and verdicts are spent in a store that is shared by every replica only when the audit Postgres is
 * configured (`postgres.enabled`, or `postgres.external.host`): that is the condition that makes the chart emit
 * `POSTGRES_HOST`, which selects the Postgres store. So:
 *   - `replicaCount` must be a whole number of at least 0;
 *   - a value above 1 renders only with Postgres configured, and then sets `MCP_STATELESS_FALLBACK=true` on the server
 *     container, so an MCP follow-up that reaches a replica which does not hold the session is served;
 *   - above 1 the render also refuses what would undo that at runtime: `extraEnv` (appended last, so a duplicate name wins)
 *     defining `MCP_STATELESS_FALLBACK` or `POSTGRES_HOST` in any form, and a `postgres.external.host` that Kubernetes would
 *     expand (`$(VAR)`).
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { parseYamlDocs, runHelmTemplate } from './_helpers/helm-template';
import type { HelmTemplateOptions } from './_helpers/helm-template';

interface EnvEntry {
  name: string;
  value?: string;
  valueFrom?: unknown;
}

interface Container {
  name: string;
  env?: EnvEntry[];
}

interface DeploymentResource {
  kind: 'Deployment';
  metadata: { name: string };
  spec: {
    replicas?: number;
    template: { spec: { containers: Container[] } };
  };
}

type RenderResult =
  | { ok: true; docs: unknown[]; text: string }
  | { ok: false; error: string };

/** `--set`, `--set-string` and `--set-json` entries (see HelmTemplateOptions): the only settings these tests render with. */
type RenderOptions = Pick<HelmTemplateOptions, 'set' | 'setString' | 'setJson'>;

/** Run `helm template` and return the parsed documents (and the text), or helm's error. */
function helmTemplate(options: RenderOptions = {}): RenderResult {
  const run = runHelmTemplate({ release: 'test-replicas', ...options });
  if (run.status !== 0) return { ok: false, error: run.stderr };
  return { ok: true, docs: parseYamlDocs(run.stdout), text: run.stdout };
}

/** The nlp-ms server Deployment: the one whose pod runs the `server` container. */
function serverDeployment(docs: unknown[]): DeploymentResource {
  const deployments = docs.filter(
    (doc): doc is DeploymentResource =>
      typeof doc === 'object' &&
      doc !== null &&
      (doc as { kind?: unknown }).kind === 'Deployment'
  );
  const server = deployments.filter(d =>
    d.spec.template.spec.containers.some(c => c.name === 'server')
  );
  expect(server).toHaveLength(1);
  return server[0];
}

function serverContainer(docs: unknown[]): Container {
  const container = serverDeployment(docs).spec.template.spec.containers.find(
    c => c.name === 'server'
  );
  expect(container).toBeDefined();
  return container as Container;
}

/** Every entry the server container declares for `name`, in rendered order. */
function envEntries(container: Container, name: string): EnvEntry[] {
  return (container.env ?? []).filter(e => e.name === name);
}

/**
 * The container environment by name. The chart renders each name once, an `extraEnv` entry in place of its own (GitHub #733);
 * should a name be listed twice, Kubernetes resolves it to the LAST definition, which is what this reads.
 */
function effectiveEnv(container: Container): Map<string, EnvEntry> {
  const effective = new Map<string, EnvEntry>();
  for (const entry of container.env ?? []) effective.set(entry.name, entry);
  return effective;
}

/** Render, expect success, and return the server container (and the rendered replica count). */
function renderServer(options: RenderOptions): {
  replicas: number | undefined;
  container: Container;
} {
  const result = helmTemplate(options);
  if (!result.ok)
    throw new Error(
      `expected the render to succeed, helm said: ${result.error}`
    );
  return {
    replicas: serverDeployment(result.docs).spec.replicas,
    container: serverContainer(result.docs),
  };
}

function expectRefused(result: RenderResult): string {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('unreachable');
  return result.error;
}

/** A configuration with no audit Postgres: nothing emits POSTGRES_HOST, so the spent-nonce store is per process. */
const noPostgres = ['postgres.enabled=false'];
// One credential (#423): these cases are about replicas, not about database roles (audit-database-roles.test.ts).
const oneCredential = 'postgres.credentials.mode=single';
const externalPostgres = [
  'postgres.enabled=false',
  'postgres.external.host=pooler.db.example.com',
  oneCredential,
];

/** The refusal for more than one replica with no Postgres (spec: names the value, the per-process store, #350 and #406). */
function expectRefusedWithoutPostgres(
  result: RenderResult,
  shownValue: string
): void {
  const error = expectRefused(result);
  expect(error).toContain(`replicaCount is ${shownValue}`);
  expect(error).toContain('spent-nonce store');
  expect(error).toContain('per process');
  expect(error).toContain('one write per replica');
  expect(error).toContain('#350');
  expect(error).toContain('#406');
  // The guard is about Postgres now; sessions are served by the fallback and are no longer a reason to refuse.
  expect(error.toLowerCase()).not.toContain('session');
}

const expansionHost = '$(KNOWLEDGE_URI_PATTERN)';

describe.concurrent(
  'nlp-ms chart: more than one server replica only with Postgres (issues #350, #406)',
  () => {
    describe('the default values and one or zero replicas', () => {
      test('the default values render one server replica and no MCP_STATELESS_FALLBACK', () => {
        const result = helmTemplate();
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(serverDeployment(result.docs).spec.replicas).toBe(1);
        expect(
          envEntries(serverContainer(result.docs), 'MCP_STATELESS_FALLBACK')
        ).toHaveLength(0);
        expect(result.text).not.toContain('MCP_STATELESS_FALLBACK');
      });

      test('replicaCount=1 renders one server replica and no flag', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=1'],
        });
        expect(replicas).toBe(1);
        expect(envEntries(container, 'MCP_STATELESS_FALLBACK')).toHaveLength(0);
      });

      test('replicaCount=0 renders zero server replicas and no flag', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=0'],
        });
        expect(replicas).toBe(0);
        expect(envEntries(container, 'MCP_STATELESS_FALLBACK')).toHaveLength(0);
      });

      test.each([0, 1])(
        'replicaCount=%i renders without Postgres, and sets no flag',
        count => {
          const { replicas, container } = renderServer({
            set: [`replicaCount=${count}`, ...noPostgres],
          });
          expect(replicas).toBe(count);
          expect(envEntries(container, 'MCP_STATELESS_FALLBACK')).toHaveLength(
            0
          );
          expect(envEntries(container, 'POSTGRES_HOST')).toHaveLength(0);
        }
      );
    });

    describe('more than one replica with Postgres configured', () => {
      test('replicaCount=2 with the chart Postgres (the default) renders two replicas and sets the flag on server', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=2'],
        });
        expect(replicas).toBe(2);
        const flag = envEntries(container, 'MCP_STATELESS_FALLBACK');
        expect(flag).toHaveLength(1);
        expect(flag[0].value).toBe('true');
      });

      test('replicaCount=3 with an external Postgres renders three replicas and sets the flag on server', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=3', ...externalPostgres],
        });
        expect(replicas).toBe(3);
        const flag = envEntries(container, 'MCP_STATELESS_FALLBACK');
        expect(flag).toHaveLength(1);
        expect(flag[0].value).toBe('true');
      });

      test('the flag is on the server container only, in no other workload', () => {
        const result = helmTemplate({ set: ['replicaCount=2'] });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const holders = result.docs.filter(doc =>
          JSON.stringify(doc).includes('MCP_STATELESS_FALLBACK')
        );
        expect(holders).toHaveLength(1);
        expect((holders[0] as { kind: string }).kind).toBe('Deployment');
        expect(serverDeployment([holders[0]]).metadata.name).toBe(
          serverDeployment(result.docs).metadata.name
        );
      });

      test('a replicaCount given as a numeric string ("2") is judged by its value and renders two replicas', () => {
        const { replicas, container } = renderServer({
          setString: ['replicaCount=2'],
        });
        expect(replicas).toBe(2);
        expect(envEntries(container, 'MCP_STATELESS_FALLBACK')[0]?.value).toBe(
          'true'
        );
      });

      test('a whole number written as a float (2.0) renders two replicas', () => {
        const { replicas, container } = renderServer({
          setJson: ['replicaCount=2.0'],
        });
        expect(replicas).toBe(2);
        expect(envEntries(container, 'MCP_STATELESS_FALLBACK')[0]?.value).toBe(
          'true'
        );
      });

      test('unrelated extraEnv entries are kept and do not stop the render', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=2'],
          setJson: ['extraEnv=[{"name":"LOG_LEVEL","value":"debug"}]'],
        });
        expect(replicas).toBe(2);
        expect(envEntries(container, 'LOG_LEVEL')[0]?.value).toBe('debug');
      });
    });

    describe('more than one replica without Postgres is refused', () => {
      test('replicaCount=2 with no Postgres names the value, the per-process store and both issues', () => {
        expectRefusedWithoutPostgres(
          helmTemplate({ set: ['replicaCount=2', ...noPostgres] }),
          '2'
        );
      });

      test('a large replicaCount with no Postgres is refused', () => {
        expectRefusedWithoutPostgres(
          helmTemplate({ set: ['replicaCount=10', ...noPostgres] }),
          '10'
        );
      });

      test('a replicaCount given as a string ("2") with no Postgres is refused', () => {
        expectRefusedWithoutPostgres(
          helmTemplate({ setString: ['replicaCount=2'], set: noPostgres }),
          '2'
        );
      });

      test('an empty postgres.external.host is not Postgres', () => {
        expectRefusedWithoutPostgres(
          helmTemplate({
            set: ['replicaCount=2', ...noPostgres],
            setString: ['postgres.external.host='],
          }),
          '2'
        );
      });

      test('POSTGRES_HOST set only through extraEnv does not count as Postgres, and the message says where to set it', () => {
        const error = expectRefused(
          helmTemplate({
            set: ['replicaCount=2', ...noPostgres],
            setJson: [
              'extraEnv=[{"name":"POSTGRES_HOST","value":"db.example.com"}]',
            ],
          })
        );
        expect(error).toContain('replicaCount is 2');
        expect(error).toContain('POSTGRES_HOST');
        expect(error).toContain('postgres.external.host');
      });
    });

    // The shapes issue #350's cross-agent review CR-001 pinned stay refused: nothing but a whole number renders as `replicas`.
    describe('refuses a replicaCount that is not a whole number of at least 0', () => {
      test.each([
        ['a fraction below one', '0.5'],
        ['a negative number', '-1'],
        ['a word', 'two'],
        ['a fraction above one', '1.5'],
        ['a decimal that helm keeps as the string 1.0', '1.0'],
        ['a boolean', 'true'],
      ])('%s (%s) fails the render', (_label, value) => {
        const error = expectRefused(
          helmTemplate({ set: [`replicaCount=${value}`] })
        );
        expect(error).toContain(`replicaCount is ${value}`);
        expect(error).toContain('whole number of at least 0');
      });

      test('a fraction written as a JSON number (1.5) fails the render', () => {
        const error = expectRefused(
          helmTemplate({ setJson: ['replicaCount=1.5'] })
        );
        expect(error).toContain('replicaCount is 1.5');
        expect(error).toContain('whole number of at least 0');
      });

      test('a null replicaCount fails the render', () => {
        const error = expectRefused(
          helmTemplate({ setJson: ['replicaCount=null'] })
        );
        expect(error).toContain('replicaCount is null');
        expect(error).toContain('whole number of at least 0');
      });

      // The replicas field is an int32: a larger number, or a digit string too long to convert, must not render (a long
      // digit string would otherwise read as 0 and silently scale the server to nothing).
      test.each(['2147483648', '99999999999', '99999999999999999999'])(
        'a whole number beyond the replicas field (%s) fails the render',
        value => {
          const error = expectRefused(
            helmTemplate({ set: [`replicaCount=${value}`] })
          );
          expect(error).toContain(`replicaCount is ${value}`);
          expect(error).toContain('whole number of at least 0');
        }
      );

      test('the largest value the replicas field takes (2147483647) renders with Postgres configured', () => {
        const { replicas } = renderServer({ set: ['replicaCount=2147483647'] });
        expect(replicas).toBe(2147483647);
      });

      test('a non-numeric string given with --set-string fails the render', () => {
        const error = expectRefused(
          helmTemplate({ setString: ['replicaCount=two'] })
        );
        expect(error).toContain('replicaCount is two');
        expect(error).toContain('whole number of at least 0');
      });

      test('a value that is not a whole number is refused even with Postgres configured and without it', () => {
        for (const extra of [[], noPostgres, externalPostgres]) {
          const error = expectRefused(
            helmTemplate({ set: ['replicaCount=-1', ...extra] })
          );
          expect(error).toContain('replicaCount is -1');
          expect(error).toContain('whole number of at least 0');
        }
      });
    });

    describe('extraEnv cannot undo the guard above one replica', () => {
      const postgresHostEntries: Array<[string, string]> = [
        ['an empty value', '{"name":"POSTGRES_HOST","value":""}'],
        [
          'a non-empty literal',
          '{"name":"POSTGRES_HOST","value":"db.example.com"}',
        ],
        [
          'a valueFrom secretKeyRef',
          '{"name":"POSTGRES_HOST","valueFrom":{"secretKeyRef":{"name":"db","key":"host"}}}',
        ],
        [
          'a value with an expansion',
          '{"name":"POSTGRES_HOST","value":"$(DB_HOST)"}',
        ],
      ];
      const flagEntries: Array<[string, string]> = [
        ['true', '{"name":"MCP_STATELESS_FALLBACK","value":"true"}'],
        ['false', '{"name":"MCP_STATELESS_FALLBACK","value":"false"}'],
        ['an empty value', '{"name":"MCP_STATELESS_FALLBACK","value":""}'],
      ];

      test.each(postgresHostEntries)(
        'POSTGRES_HOST as %s is refused at 2 replicas, naming the entry and postgres.external.host',
        (_label, entry) => {
          const error = expectRefused(
            helmTemplate({
              set: ['replicaCount=2'],
              setJson: [`extraEnv=[${entry}]`],
            })
          );
          expect(error).toContain('replicaCount is 2');
          expect(error).toContain('extraEnv');
          expect(error).toContain('POSTGRES_HOST');
          expect(error).toContain('postgres.external.host');
        }
      );

      test.each(postgresHostEntries)(
        'POSTGRES_HOST as %s is refused at 3 replicas with an external Postgres too',
        (_label, entry) => {
          const error = expectRefused(
            helmTemplate({
              set: ['replicaCount=3', ...externalPostgres],
              setJson: [`extraEnv=[${entry}]`],
            })
          );
          expect(error).toContain('extraEnv');
          expect(error).toContain('POSTGRES_HOST');
        }
      );

      test.each(flagEntries)(
        'MCP_STATELESS_FALLBACK set to %s in extraEnv is refused at 2 replicas, naming the entry',
        (_label, entry) => {
          const error = expectRefused(
            helmTemplate({
              set: ['replicaCount=2'],
              setJson: [`extraEnv=[${entry}]`],
            })
          );
          expect(error).toContain('replicaCount is 2');
          expect(error).toContain('extraEnv');
          expect(error).toContain('MCP_STATELESS_FALLBACK');
        }
      );

      test('an offending entry is found among unrelated ones', () => {
        const error = expectRefused(
          helmTemplate({
            set: ['replicaCount=2'],
            setJson: [
              'extraEnv=[{"name":"LOG_LEVEL","value":"debug"},{"name":"POSTGRES_HOST","value":""},{"name":"X","value":"y"}]',
            ],
          })
        );
        expect(error).toContain('POSTGRES_HOST');
      });

      test.each([...postgresHostEntries, ...flagEntries])(
        'at one replica extraEnv with %s renders, as it does today',
        (_label, entry) => {
          const { replicas } = renderServer({
            set: ['replicaCount=1'],
            setJson: [`extraEnv=[${entry}]`],
          });
          expect(replicas).toBe(1);
        }
      );

      test.each([...postgresHostEntries, ...flagEntries])(
        'at zero replicas extraEnv with %s renders',
        (_label, entry) => {
          const { replicas } = renderServer({
            set: ['replicaCount=0'],
            setJson: [`extraEnv=[${entry}]`],
          });
          expect(replicas).toBe(0);
        }
      );

      test('at one replica an extraEnv POSTGRES_HOST replaces the chart one', () => {
        const { container } = renderServer({
          set: ['replicaCount=1'],
          setJson: ['extraEnv=[{"name":"POSTGRES_HOST","value":""}]'],
        });
        expect(envEntries(container, 'POSTGRES_HOST')).toHaveLength(1);
        expect(effectiveEnv(container).get('POSTGRES_HOST')?.value).toBe('');
      });
    });

    describe('a postgres.external.host that Kubernetes would expand is refused above one replica', () => {
      test('$(KNOWLEDGE_URI_PATTERN) at 2 replicas is refused, naming the value and saying the host must be a literal', () => {
        const error = expectRefused(
          helmTemplate({
            set: ['replicaCount=2', 'postgres.enabled=false', oneCredential],
            setString: [`postgres.external.host=${expansionHost}`],
          })
        );
        expect(error).toContain(expansionHost);
        expect(error).toContain('postgres.external.host');
        expect(error).toContain('literal');
        expect(error).toContain('replicaCount is 2');
      });

      test('a host with an expansion in the middle is refused at 3 replicas', () => {
        const host = 'db-$(KNOWLEDGE_URI_PATTERN).example.com';
        const error = expectRefused(
          helmTemplate({
            set: ['replicaCount=3', 'postgres.enabled=false', oneCredential],
            setString: [`postgres.external.host=${host}`],
          })
        );
        expect(error).toContain(host);
        expect(error).toContain('literal');
      });

      test('it applies whenever the value is set above one replica, even beside postgres.enabled', () => {
        const error = expectRefused(
          helmTemplate({
            set: ['replicaCount=2'],
            setString: [`postgres.external.host=${expansionHost}`],
          })
        );
        expect(error).toContain(expansionHost);
        expect(error).toContain('literal');
      });

      test('at one replica the same host renders', () => {
        const { replicas, container } = renderServer({
          set: ['replicaCount=1', 'postgres.enabled=false', oneCredential],
          setString: [`postgres.external.host=${expansionHost}`],
        });
        expect(replicas).toBe(1);
        expect(envEntries(container, 'POSTGRES_HOST')[0]?.value).toBe(
          expansionHost
        );
      });

      test('a literal host that has a dollar sign but no expansion renders at 2 replicas', () => {
        const { replicas } = renderServer({
          set: ['replicaCount=2', 'postgres.enabled=false', oneCredential],
          setString: ['postgres.external.host=pooler$1.db.example.com'],
        });
        expect(replicas).toBe(2);
      });
    });

    describe('the effective container environment', () => {
      test('with the chart Postgres, POSTGRES_HOST is non-empty above one replica and the flag is true', () => {
        const { container } = renderServer({ set: ['replicaCount=2'] });
        const env = effectiveEnv(container);
        expect(typeof env.get('POSTGRES_HOST')?.value).toBe('string');
        expect(env.get('POSTGRES_HOST')?.value).not.toBe('');
        expect(env.get('POSTGRES_HOST')?.valueFrom).toBeUndefined();
        expect(env.get('MCP_STATELESS_FALLBACK')?.value).toBe('true');
      });

      test('with an external Postgres, POSTGRES_HOST is the configured literal above one replica and the flag is true', () => {
        const { container } = renderServer({
          set: ['replicaCount=3', ...externalPostgres],
        });
        const env = effectiveEnv(container);
        expect(env.get('POSTGRES_HOST')?.value).toBe('pooler.db.example.com');
        expect(envEntries(container, 'POSTGRES_HOST')).toHaveLength(1);
        expect(env.get('MCP_STATELESS_FALLBACK')?.value).toBe('true');
      });

      test('the flag is defined once, so the effective value is the chart value', () => {
        const { container } = renderServer({ set: ['replicaCount=2'] });
        expect(envEntries(container, 'MCP_STATELESS_FALLBACK')).toHaveLength(1);
      });

      // The guard's Postgres condition and the chart's POSTGRES_HOST must stay in step: a render above one replica is allowed
      // exactly when POSTGRES_HOST is emitted (nlp-ms.postgresConfigured against nlp-ms.auditPostgresEnv).
      test.each([
        ['postgres.enabled (the default)', [], true],
        [
          'postgres.external.host with postgres.enabled=false',
          externalPostgres,
          true,
        ],
        [
          'postgres.external.host beside postgres.enabled',
          ['postgres.external.host=pooler.db.example.com'],
          true,
        ],
        ['neither', noPostgres, false],
      ])(
        '%s: POSTGRES_HOST is emitted, and two replicas render, exactly when Postgres is configured',
        (_label, sets, configured) => {
          const single = renderServer({ set: ['replicaCount=1', ...sets] });
          expect(envEntries(single.container, 'POSTGRES_HOST').length > 0).toBe(
            configured
          );

          const two = helmTemplate({ set: ['replicaCount=2', ...sets] });
          expect(two.ok).toBe(configured);
          if (two.ok) {
            const env = effectiveEnv(serverContainer(two.docs));
            expect(env.get('POSTGRES_HOST')?.value).toBeTruthy();
          }
        }
      );
    });

    // GitHub issue #421 (OpenSpec change make-spent-nonce-store-mode-explicit): the chart says which spent-nonce store the
    // server uses, so a POSTGRES_HOST lost to an extraEnv or templating error fails closed instead of falling back to memory.
    describe('SPENT_NONCE_STORE names the spent-nonce store (issue #421)', () => {
      const modeOf = (container: Container) =>
        effectiveEnv(container).get('SPENT_NONCE_STORE')?.value;

      test.each([
        ['the default values (postgres.enabled)', []],
        ['an external Postgres', externalPostgres],
        ['postgres.external.host beside postgres.enabled', ['postgres.external.host=pooler.db.example.com']],
      ])('%s: SPENT_NONCE_STORE=postgres is rendered once, beside POSTGRES_HOST', (_label, sets) => {
        const { container } = renderServer({ set: sets });
        expect(envEntries(container, 'SPENT_NONCE_STORE')).toHaveLength(1);
        expect(modeOf(container)).toBe('postgres');
        expect(envEntries(container, 'POSTGRES_HOST')).toHaveLength(1);
      });

      // No chart Postgres: the chart sets nothing, so the server derives the mode from POSTGRES_* (none set: memory, as
      // before; some set through extraEnv alone: Postgres, as before, and a partial set fails closed).
      test.each([0, 1])('with no Postgres and replicaCount=%i no SPENT_NONCE_STORE is rendered, and no POSTGRES_HOST', count => {
        const { container } = renderServer({ set: [`replicaCount=${count}`, ...noPostgres] });
        expect(envEntries(container, 'SPENT_NONCE_STORE')).toHaveLength(0);
        expect(envEntries(container, 'POSTGRES_HOST')).toHaveLength(0);
      });

      test('POSTGRES_* given through extraEnv alone, with no chart Postgres, renders no SPENT_NONCE_STORE: the Postgres store is derived, as before', () => {
        const { container } = renderServer({
          set: noPostgres,
          setJson: ['extraEnv=[{"name":"POSTGRES_HOST","value":"db.example.com"},{"name":"POSTGRES_PORT","value":"5432"}]'],
        });
        expect(envEntries(container, 'SPENT_NONCE_STORE')).toHaveLength(0);
        expect(effectiveEnv(container).get('POSTGRES_HOST')?.value).toBe('db.example.com');
      });

      test('the default render has one SPENT_NONCE_STORE entry, placed before the Postgres settings (the diff against main is checked by hand, see the PR)', () => {
        const { container } = renderServer({});
        const names = (container.env ?? []).map(e => e.name);
        expect(names.filter(n => n === 'SPENT_NONCE_STORE')).toHaveLength(1);
        expect(names.indexOf('SPENT_NONCE_STORE')).toBeLessThan(names.indexOf('POSTGRES_HOST'));
      });

      test.each([
        ['memory', '{"name":"SPENT_NONCE_STORE","value":"memory"}'],
        ['postgres', '{"name":"SPENT_NONCE_STORE","value":"postgres"}'],
        ['an empty value', '{"name":"SPENT_NONCE_STORE","value":""}'],
        ['a valueFrom', '{"name":"SPENT_NONCE_STORE","valueFrom":{"configMapKeyRef":{"name":"m","key":"k"}}}'],
      ])('SPENT_NONCE_STORE as %s in extraEnv is refused at 2 replicas, naming the entry', (_label, entry) => {
        const error = expectRefused(
          helmTemplate({ set: ['replicaCount=2'], setJson: [`extraEnv=[${entry}]`] })
        );
        expect(error).toContain('replicaCount is 2');
        expect(error).toContain('extraEnv');
        expect(error).toContain('SPENT_NONCE_STORE');
      });

      test('at one replica an extraEnv SPENT_NONCE_STORE replaces the chart one, so the operator choice wins', () => {
        const { container } = renderServer({
          set: ['replicaCount=1'],
          setJson: ['extraEnv=[{"name":"SPENT_NONCE_STORE","value":"memory"}]'],
        });
        expect(envEntries(container, 'SPENT_NONCE_STORE')).toHaveLength(1);
        expect(modeOf(container)).toBe('memory');
      });
    });
  }
);
