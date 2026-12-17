/**
 * Unit Test: the shared `helm template` helper of the Helm unit tests (GitHub issue #496)
 *
 * Each of the 16 test files under tests/unit/helm/ used to render the chart through a helper of its own, with small differences
 * (a values file on stdin, `--set` through a shell or an argument list, the failure kept as helm's stderr or as an exception).
 * They share tests/unit/helm/_helpers/helm-template.ts now. This file pins what they rely on:
 *
 *  - the arguments the helper builds: the release, `--set`, `--set-string` and `--set-json` in that order, a values file on
 *    stdin (an empty one too), and any other argument last, as given;
 *  - a render the chart refuses is a result for a caller that wants helm's own stderr (`runHelmTemplate`), and an exception
 *    for one that does not (`helmTemplateText`, `helmTemplateDocs`), with the message `execFileSync` gave: the command line,
 *    then stderr, so a `toThrow(/pattern/)` sees what it saw before;
 *  - helm itself missing is an error, not a refused render;
 *  - a value reaches helm as written, with no shell in between.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CHART_PATH,
  helmTemplateArgs,
  helmTemplateDocs,
  helmTemplateText,
  parseYamlDocs,
  runHelmTemplate,
  setEntries,
} from './_helpers/helm-template';

interface EnvEntry {
  name: string;
  value?: string;
}

interface Resource {
  kind: string;
  metadata: { name: string };
  /** A Secret's values, base64. */
  data?: Record<string, string>;
  spec?: {
    replicas?: number;
    template?: { spec?: { containers?: { name: string; env?: EnvEntry[] }[] } };
  };
}

/** replicaCount must be a whole number of at least 0 (the server Deployment template fails the render otherwise), so this render is refused. */
const REFUSED = 'replicaCount=-1';

const serverDeployment = (docs: Resource[], release: string): Resource | undefined =>
  docs.find(doc => doc.kind === 'Deployment' && doc.metadata.name === `${release}-nlp-ms`);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the chart path', () => {
  test('is where the chart is, relative to the repository root the unit tests run from', () => {
    expect(fs.existsSync(path.join(CHART_PATH, 'Chart.yaml'))).toBe(true);
  });
});

describe('helmTemplateArgs', () => {
  test('renders the default release from the chart, with nothing else', () => {
    expect(helmTemplateArgs()).toEqual(['template', 'test-release', CHART_PATH]);
  });

  test('uses the release it is given', () => {
    expect(helmTemplateArgs({ release: 'rel' })).toEqual(['template', 'rel', CHART_PATH]);
  });

  test('gives one flag per entry: --set, then --set-string, then --set-json, each in the order given', () => {
    expect(
      helmTemplateArgs({ set: ['a=1', 'b=2'], setString: ['c=3'], setJson: ['d=[1]', 'e=null'] })
    ).toEqual([
      'template', 'test-release', CHART_PATH,
      '--set', 'a=1', '--set', 'b=2',
      '--set-string', 'c=3',
      '--set-json', 'd=[1]', '--set-json', 'e=null',
    ]);
  });

  test('reads a values file from stdin, an empty one too, and none when there is none', () => {
    expect(helmTemplateArgs({ values: 'replicaCount: 0\n' })).toContain('-f');
    expect(helmTemplateArgs({ values: '' }).slice(3)).toEqual(['-f', '-']);
    expect(helmTemplateArgs({})).not.toContain('-f');
  });

  test('puts every other argument last, as given', () => {
    expect(
      helmTemplateArgs({ set: ['a=1'], values: 'x: 1\n', args: ['--show-only', 'templates/service.yaml', '--set', 'b=2'] }).slice(3)
    ).toEqual(['--set', 'a=1', '-f', '-', '--show-only', 'templates/service.yaml', '--set', 'b=2']);
  });
});

describe('runHelmTemplate', () => {
  test('a render that succeeds: status 0, the manifests on stdout, nothing on stderr', () => {
    const run = runHelmTemplate();

    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('kind: Deployment');
    expect(run.command).toBe(`helm template test-release ${CHART_PATH}`);
  });

  test('the release name reaches the names of the resources', () => {
    const docs = parseYamlDocs(runHelmTemplate({ release: 'my-rel' }).stdout) as Resource[];

    expect(serverDeployment(docs, 'my-rel')).toBeDefined();
    expect(serverDeployment(docs, 'test-release')).toBeUndefined();
  });

  test('a values file reaches helm on stdin, and an empty one is read as no values', () => {
    const replicas = (options: Parameters<typeof runHelmTemplate>[0]): number | undefined =>
      serverDeployment(parseYamlDocs(runHelmTemplate(options).stdout) as Resource[], 'test-release')?.spec?.replicas;

    expect(replicas({ values: 'replicaCount: 0\n' })).toBe(0);
    expect(replicas({ values: '' })).toBe(1);
    expect(runHelmTemplate({ values: '' }).command).toBe(`helm template test-release ${CHART_PATH} -f -`);
  });

  test('a render the chart refuses is a result, not an exception: a status, and helm\'s own stderr, without the command line', () => {
    const run = runHelmTemplate({ set: [REFUSED] });

    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^Error: execution error at \(nlp-ms\/templates\/[^)]+\): replicaCount is -1, but /);
    expect(run.stderr).not.toContain('Command failed');
    expect(run.stderr).not.toContain(CHART_PATH);
  });

  test('a refused values file is a result too', () => {
    const run = runHelmTemplate({ values: 'replicaCount: -1\n' });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('replicaCount is -1');
  });

  test('helm missing from PATH is an error, not a refused render', () => {
    vi.stubEnv('PATH', '/nonexistent-dir-for-the-helm-helper-test');

    expect(() => runHelmTemplate()).toThrow(/ENOENT/);
  });

  test('a value reaches helm as written, with no shell in between: double quotes are kept', () => {
    // Through a shell the quotes were removed and helm read the list [X-Custom:val]; helm gets the text as it is written here.
    const docs = helmTemplateDocs<Resource>({
      set: [
        'ai.customEndpoint.enabled=true',
        'ai.customEndpoint.baseURL=https://my-llm:443/v1',
        'ai.customEndpoint.headers={"X-Custom":"val"}',
      ],
    });
    // The headers can hold an API key, so the chart writes them into a Secret, not into the pod spec (GitHub #717).
    const secret = docs.find(doc => doc.kind === 'Secret' && doc.metadata.name === 'test-release-nlp-ms-env-credentials');

    expect(Buffer.from(secret?.data?.['custom-llm-headers'] ?? '', 'base64').toString('utf-8')).toBe('["X-Custom":"val"]');
  });
});

describe('helmTemplateText', () => {
  test('returns the manifests of a render that succeeds', () => {
    expect(helmTemplateText({ release: 'my-rel' })).toBe(runHelmTemplate({ release: 'my-rel' }).stdout);
  });

  test('a refused render throws what execFileSync threw: the command line, then helm\'s stderr', () => {
    const run = runHelmTemplate({ set: [REFUSED] });

    expect(run.command).toBe(`helm template test-release ${CHART_PATH} --set ${REFUSED}`);
    expect(() => helmTemplateText({ set: [REFUSED] })).toThrow(new Error(`Command failed: ${run.command}\n${run.stderr}`));
  });

  test('a refused render is matched by the pattern of the value it names, with the values file on stdin', () => {
    expect(() => helmTemplateText({ values: 'replicaCount: -1\n' })).toThrow(/replicaCount is -1/);
  });
});

describe('helmTemplateDocs', () => {
  test('returns the resources the chart renders, parsed', () => {
    const docs = helmTemplateDocs<Resource>({ release: 'my-rel' });

    expect(docs.length).toBeGreaterThan(1);
    expect(docs.every(doc => typeof doc.kind === 'string' && typeof doc.metadata.name === 'string')).toBe(true);
    expect(serverDeployment(docs, 'my-rel')?.spec?.replicas).toBe(1);
  });

  test('a refused render throws instead of returning no documents', () => {
    expect(() => helmTemplateDocs({ set: [REFUSED] })).toThrow(/replicaCount is -1/);
  });
});

describe('parseYamlDocs', () => {
  test('returns every document and drops the empty ones', () => {
    expect(parseYamlDocs('---\na: 1\n---\n# a document with only a comment\n---\nb: 2\n---\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test('returns nothing for no text', () => {
    expect(parseYamlDocs('')).toEqual([]);
  });
});

describe('setEntries', () => {
  test('writes each key and value as one --set entry, in order, with an empty value kept', () => {
    expect(setEntries({ 'postgres.enabled': false, 'postgres.instances': 3, 'cache.maxMemory': '512mb', 'gateway.className': '' })).toEqual([
      'postgres.enabled=false',
      'postgres.instances=3',
      'cache.maxMemory=512mb',
      'gateway.className=',
    ]);
  });

  test('has no entries for no values', () => {
    expect(setEntries({})).toEqual([]);
  });
});
