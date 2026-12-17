/**
 * Unit Test: the KB git-sync pod's embeddings env (charts/templates/kb-sync-cronjob.yaml)
 *
 * GitHub issue #329 (items 7, 8), OpenSpec change kb-sync-embeddings-fallback (design D1, D5; spec
 * knowledge-git-sync, requirement "The KB-sync pod gets the server's embeddings configuration").
 *
 * The KB-sync pod spec (used by the CronJob and by its post-install/post-upgrade hook Job) passed only
 * EMBEDDINGS_PROVIDER and OPENAI_API_KEY, so on a cluster that embeds through EMBEDDINGS_BASE_URL and the
 * custom-embeddings-api-key Secret key every sync failed every file. Renders the chart with `helm template` and
 * checks, for each value combination of the spec, that:
 *  - the CronJob's and the hook Job's containers carry exactly the server container's embeddings entries;
 *  - no container has a duplicated env name;
 *  - the server's embeddings entries are those recorded on the unmodified chart before the shared template was
 *    introduced (fixtures/kb-sync-server-embeddings-env.json, task 1.2), so the refactor cannot change them.
 * An embeddings entry is one whose name starts with EMBEDDINGS_ or CUSTOM_EMBEDDINGS_, or is OPENAI_API_KEY, with
 * its value or Secret reference. Entries are compared sorted by name: the refactor may change their order.
 */

import { describe, test, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { helmTemplateDocs } from './_helpers/helm-template';

interface EnvEntry {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}
interface Container {
  name: string;
  env?: EnvEntry[];
}
interface PodTemplate {
  template: { spec: { containers: Container[] } };
}
interface Doc {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  spec: PodTemplate & { jobTemplate: { spec: PodTemplate } };
}
interface Combination {
  name: string;
  set: string[];
  serverEmbeddingsEnv: EnvEntry[];
}
interface Fixture {
  knowledgeSyncSet: string[];
  combinations: Combination[];
}

const FIXTURE: Fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/kb-sync-server-embeddings-env.json'), 'utf-8')
);
const byName = (name: string): Combination => {
  const combination = FIXTURE.combinations.find((c) => c.name === name);
  if (!combination) throw new Error(`no combination ${name} in the fixture`);
  return combination;
};

const IS_EMBEDDINGS = /^(?:EMBEDDINGS_|CUSTOM_EMBEDDINGS_)|^OPENAI_API_KEY$/;
/**
 * The KB-sync container's own entries, outside the embeddings set, for the fixture's one source (no corporate CA). Sorted by name.
 * PLUGIN_AUTH_AGENTIC_TOOLS is the worker credential of the agentic-tools plugin (GitHub #619, OpenSpec change
 * authenticate-plugin-execute-calls); plugin-auth-wiring.test.ts pins where it comes from.
 */
const KB_SYNC_OWN_ENV = [
  'KNOWLEDGE_SYNC_BASE_PATH',
  'KNOWLEDGE_SYNC_BRANCH',
  'KNOWLEDGE_SYNC_REPO_URL',
  'KNOWLEDGE_SYNC_SOURCE_IDENTIFIER',
  'NLP_MS_GIT_TOKEN',
  'NLP_MS_PLUGINS_CONFIG',
  'PLUGIN_AUTH_AGENTIC_TOOLS',
];

interface Rendered {
  server: Container;
  cronJob: Container;
  hookJob: Container;
}

const renders = new Map<string, Rendered>();
/** The server, CronJob and hook Job containers for the fixture's KB-sync values plus `set`. */
function render(set: string[]): Rendered {
  const key = set.join('\n');
  const cached = renders.get(key);
  if (cached) return cached;
  const docs = helmTemplateDocs<Doc>({ set: [...FIXTURE.knowledgeSyncSet, ...set] });
  const only = <T>(items: T[], what: string): T => {
    expect(items, what).toHaveLength(1);
    return items[0];
  };
  const kbSync = (pod: PodTemplate): Container =>
    only(pod.template.spec.containers.filter((c) => c.name === 'kb-sync'), 'one kb-sync container');
  const rendered = {
    server: only(
      docs.filter((d) => d.kind === 'Deployment').flatMap((d) => d.spec.template.spec.containers).filter((c) => c.name === 'server'),
      'one server container'
    ),
    cronJob: kbSync(only(docs.filter((d) => d.kind === 'CronJob' && d.metadata.name.includes('-kb-sync-')), 'one KB-sync CronJob').spec.jobTemplate.spec),
    hookJob: kbSync(
      only(
        docs.filter((d) => d.kind === 'Job' && d.metadata.name.includes('-kb-sync-') && d.metadata.annotations?.['helm.sh/hook'] === 'post-install,post-upgrade'),
        'one KB-sync hook Job'
      ).spec
    ),
  };
  renders.set(key, rendered);
  return rendered;
}

const embeddingsEnv = (container: Container): EnvEntry[] =>
  (container.env ?? []).filter((e) => IS_EMBEDDINGS.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
const entry = (container: Container, name: string): EnvEntry | undefined => container.env?.find((e) => e.name === name);
const duplicateNames = (container: Container): string[] => {
  const names = (container.env ?? []).map((e) => e.name);
  return names.filter((name, i) => names.indexOf(name) !== i);
};
const optionalSecret = (key: string): EnvEntry['valueFrom'] => ({ secretKeyRef: { name: 'nlp-ms-secrets', key, optional: true } });

const COMBINATIONS = FIXTURE.combinations.map((c) => [c.name, c] as const);

describe('KB-sync pod embeddings env (#329, kb-sync-embeddings-fallback)', () => {
  test('the fixture covers every value combination of the knowledge-git-sync spec', () => {
    expect(FIXTURE.combinations.map((c) => c.name)).toEqual([
      'default',
      'embeddings-base-url',
      'local-embeddings',
      'custom-endpoint',
      'custom-endpoint-and-local-embeddings',
    ]);
  });

  test.each(COMBINATIONS)('%s: the server container keeps the embeddings entries recorded before the refactor', (_name, combination) => {
    expect(embeddingsEnv(render(combination.set).server)).toEqual(combination.serverEmbeddingsEnv);
  });

  test.each(COMBINATIONS)('%s: the CronJob container carries exactly the server container\'s embeddings entries', (_name, combination) => {
    const { server, cronJob } = render(combination.set);
    expect(embeddingsEnv(cronJob)).toEqual(embeddingsEnv(server));
  });

  test.each(COMBINATIONS)('%s: the hook Job container carries exactly the server container\'s embeddings entries', (_name, combination) => {
    const { server, hookJob } = render(combination.set);
    expect(embeddingsEnv(hookJob)).toEqual(embeddingsEnv(server));
  });

  test.each(COMBINATIONS)('%s: no env name appears twice in the server, CronJob or hook Job container', (_name, combination) => {
    const { server, cronJob, hookJob } = render(combination.set);
    expect({ server: duplicateNames(server), cronJob: duplicateNames(cronJob), hookJob: duplicateNames(hookJob) }).toEqual({
      server: [],
      cronJob: [],
      hookJob: [],
    });
  });

  test.each(COMBINATIONS)('%s: the KB-sync containers keep their own entries and get nothing else', (_name, combination) => {
    const { cronJob, hookJob } = render(combination.set);
    for (const container of [cronJob, hookJob]) {
      const others = (container.env ?? []).map((e) => e.name).filter((name) => !IS_EMBEDDINGS.test(name));
      expect(others.sort()).toEqual(KB_SYNC_OWN_ENV);
    }
  });

  test('fallback endpoint through chart values: both KB-sync containers get EMBEDDINGS_BASE_URL and the optional custom-embeddings-api-key Secret reference', () => {
    const { cronJob, hookJob } = render(byName('embeddings-base-url').set);
    for (const container of [cronJob, hookJob]) {
      expect(entry(container, 'EMBEDDINGS_BASE_URL')).toEqual({ name: 'EMBEDDINGS_BASE_URL', value: 'https://embeddings.example.test' });
      expect(entry(container, 'CUSTOM_EMBEDDINGS_API_KEY')).toEqual({
        name: 'CUSTOM_EMBEDDINGS_API_KEY',
        valueFrom: optionalSecret('custom-embeddings-api-key'),
      });
    }
  });

  test('default values: both KB-sync containers get EMBEDDINGS_PROVIDER=openai, both keys from optional Secret references, and no EMBEDDINGS_BASE_URL', () => {
    const { cronJob, hookJob } = render(byName('default').set);
    for (const container of [cronJob, hookJob]) {
      expect(entry(container, 'EMBEDDINGS_PROVIDER')?.value).toBe('openai');
      expect(entry(container, 'OPENAI_API_KEY')?.valueFrom).toEqual(optionalSecret('openai-api-key'));
      expect(entry(container, 'CUSTOM_EMBEDDINGS_API_KEY')?.valueFrom).toEqual(optionalSecret('custom-embeddings-api-key'));
      expect(entry(container, 'EMBEDDINGS_BASE_URL')).toBeUndefined();
    }
  });

  test.each([['local-embeddings'], ['custom-endpoint-and-local-embeddings']])(
    '%s: both KB-sync containers get the local CUSTOM_EMBEDDINGS_* and EMBEDDINGS_DIMENSIONS values, with no Secret reference for the key',
    (name) => {
      const { server, cronJob, hookJob } = render(byName(name).set);
      for (const container of [cronJob, hookJob]) {
        for (const variable of ['CUSTOM_EMBEDDINGS_BASE_URL', 'CUSTOM_EMBEDDINGS_API_KEY', 'EMBEDDINGS_DIMENSIONS']) {
          expect(entry(container, variable), variable).toEqual(entry(server, variable));
        }
        expect(entry(container, 'CUSTOM_EMBEDDINGS_API_KEY')).toEqual({ name: 'CUSTOM_EMBEDDINGS_API_KEY', value: 'local-embeddings-no-key-required' });
      }
    }
  );

  test('custom endpoint: both KB-sync containers get its embeddings settings, and the LLM\'s CUSTOM_LLM_* variables stay on the server only', () => {
    const { server, cronJob, hookJob } = render(byName('custom-endpoint').set);
    expect(entry(server, 'CUSTOM_LLM_BASE_URL')?.value).toBe('https://llm.example.test/v1');
    for (const container of [cronJob, hookJob]) {
      expect(entry(container, 'CUSTOM_EMBEDDINGS_BASE_URL')?.value).toBe('https://custom-embeddings.example.test/v1');
      expect(entry(container, 'EMBEDDINGS_MODEL')?.value).toBe('custom-embed');
      expect(entry(container, 'EMBEDDINGS_DIMENSIONS')?.value).toBe('768');
      expect((container.env ?? []).filter((e) => e.name.startsWith('CUSTOM_LLM_'))).toEqual([]);
    }
  });

  test('a variable set only through extraEnv reaches the server but not the KB-sync containers', () => {
    const { server, cronJob, hookJob } = render(['extraEnv[0].name=EMBEDDINGS_MODEL', 'extraEnv[0].value=extra-env-model']);
    expect(entry(server, 'EMBEDDINGS_MODEL')?.value).toBe('extra-env-model');
    expect(entry(cronJob, 'EMBEDDINGS_MODEL')).toBeUndefined();
    expect(entry(hookJob, 'EMBEDDINGS_MODEL')).toBeUndefined();
  });
});
