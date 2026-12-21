/**
 * Unit Test: knowledge.ingestionJob.maxConcurrent renders as KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT on the server container (GitHub
 * #621, OpenSpec change cap-concurrent-ingest-jobs, design D3).
 *
 * The most knowledge ingest Jobs one server process waits on at once is read from KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT. The chart sets
 * it from `knowledge.ingestionJob.maxConcurrent`, default 4, through the shared whole-number helper, as `mcp.maxSessions` is: a number
 * or a string of digits, read as decimal, of at least 1, and anything else fails the render and names the key.
 *
 * The chart reads the key with `dig`, as it reads `knowledge.ingestionJob.resources`: the values of a release upgraded with
 * `--reuse-values` from before the key have no `maxConcurrent` (or no `knowledge.ingestionJob` at all), and they must render with the
 * default. Helm deletes a key given as null, so the unit test renders such a release with the key set to null. For the same reason
 * a null `maxConcurrent` is not refused: it is the key's absence, and the value is 4. (A server given an unusable value outside the
 * chart ignores it and warns once: tests/unit/core/knowledge-ingestion-concurrency.test.ts.)
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs, runHelmTemplate } from './_helpers/helm-template';

const VARIABLE = 'KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT';
const KEY = 'knowledge.ingestionJob.maxConcurrent';

interface EnvEntry {
  name: string;
  value?: string;
}

interface Resource {
  kind?: string;
  metadata?: { name?: string };
  spec?: {
    template?: { spec?: { containers?: { name: string; env?: EnvEntry[] }[] } };
    jobTemplate?: { spec?: { template?: { spec?: { containers?: { name: string; env?: EnvEntry[] }[] } } } };
  };
}

interface Setting {
  args?: string[];
  values?: string;
}

const RELEASE = 'test-job-max-concurrent';

function docsOf({ args, values }: Setting = {}): Resource[] {
  return parseYamlDocs(helmTemplateText({ release: RELEASE, args, values })) as Resource[];
}

function serverEnv(setting: Setting = {}): EnvEntry[] {
  const containers = docsOf(setting)
    .filter((doc) => doc.kind === 'Deployment')
    .flatMap((doc) => doc.spec?.template?.spec?.containers ?? [])
    .filter((container) => container.name === 'server');
  expect(containers).toHaveLength(1);
  return containers[0].env ?? [];
}

const cap = (setting: Setting = {}): EnvEntry[] => serverEnv(setting).filter((entry) => entry.name === VARIABLE);

/** The other ingest entries of the server, by name: the ones a change of this value must leave alone. */
const otherIngestEntries = (setting: Setting = {}) =>
  Object.fromEntries(
    serverEnv(setting)
      .filter((entry) => entry.name.startsWith('KNOWLEDGE_INGESTION_') && entry.name !== VARIABLE)
      .map((entry) => [entry.name, entry.value])
  );

/**
 * What helm's refusal of a bad `knowledge.ingestionJob.maxConcurrent` must say: the key, then the rule, on one line (no `s` flag: helm
 * can write a warning of its own first, and a pattern that crosses lines could start there and end in an error that names another
 * key), and the key not the end of a longer name. The model is MAX_SESSIONS_REFUSAL in mcp-max-sessions.test.ts.
 */
const MAX_CONCURRENT_REFUSAL = /(?<![\w.])knowledge\.ingestionJob\.maxConcurrent is [^\n]*must be a whole number of at least 1/;

function expectRefusal(setting: Setting): void {
  const run = runHelmTemplate({ release: RELEASE, args: setting.args, values: setting.values });
  expect(run.status).not.toBe(0);
  expect(run.stderr).toMatch(MAX_CONCURRENT_REFUSAL);
}

const set = (value: string): Setting => ({ args: ['--set', `${KEY}=${value}`] });
const setString = (value: string): Setting => ({ args: ['--set-string', `${KEY}=${value}`] });
const file = (value: string): Setting => ({ values: `knowledge:\n  ingestionJob:\n    maxConcurrent: ${value}\n` });

describe('KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT on the server container (#621)', () => {
  test('the default render sets it to 4, once, as a string', () => {
    expect(cap()).toEqual([{ name: VARIABLE, value: '4' }]);
  });

  test('it is on the server container only, in no other workload', () => {
    const holders = docsOf().flatMap((doc) => {
      const pods = [doc.spec?.template?.spec, doc.spec?.jobTemplate?.spec?.template?.spec];
      return pods.flatMap((pod) => (pod?.containers ?? []).filter((c) => (c.env ?? []).some((e) => e.name === VARIABLE)).map((c) => `${doc.kind}/${c.name}`));
    });

    expect(holders).toEqual(['Deployment/server']);
  });

  test.each<[string, Setting, string]>([
    ['10 with --set', set('10'), '10'],
    ['1, the least', set('1'), '1'],
    ['2000000, as plain digits and not in scientific notation', set('2000000'), '2000000'],
    ['9007199254740991, the largest', set('9007199254740991'), '9007199254740991'],
    ['"250" as a string of digits', setString('250'), '250'],
    ['"2000000" as a string of digits', setString('2000000'), '2000000'],
    ['"010", read as decimal', setString('010'), '10'],
    ['12 in a values file', file('12'), '12'],
    ['"012" quoted in a values file, read as decimal', file('"012"'), '12'],
  ])('accepts %s', (_label, setting, rendered) => {
    expect(cap(setting)).toEqual([{ name: VARIABLE, value: rendered }]);
  });

  test('the value adds one entry and changes none of the other ingest entries', () => {
    expect(Object.keys(otherIngestEntries())).toEqual(expect.arrayContaining(['KNOWLEDGE_INGESTION_RESOURCES', 'KNOWLEDGE_INGESTION_MODE']));
    expect(otherIngestEntries(set('10'))).toEqual(otherIngestEntries());
  });
});

describe('a value the chart must refuse fails the render and names knowledge.ingestionJob.maxConcurrent (#621)', () => {
  // The chart refuses a value the server would read differently from what the operator wrote: `int64` truncates 2.5 to 2 and turns
  // `4k` into 0 before the server's own strict parse and warning could see them.
  test.each<[string, Setting]>([
    ['0', set('0')],
    ['-1', set('-1')],
    ['2.5', set('2.5')],
    ['0.9', set('0.9')],
    ['4k', set('4k')],
    ['true', set('true')],
    ['9007199254740992, past the largest', set('9007199254740992')],
    ['"500x" as a string', setString('500x')],
    ['"000", a string of zeros', setString('000')],
    ['"2.5" as a string', setString('2.5')],
    ['"" as a string', setString('')],
    ['2.7 in a values file', file('2.7')],
    ['abc in a values file', file('abc')],
    ['an empty string in a values file', file('""')],
    ['0 in a values file', file('0')],
  ])('a value of %s', (_label, setting) => {
    expectRefusal(setting);
  });

  test('the refusal pattern wants the key and the rule on one line, and the key not at the end of a longer name', () => {
    const rule = 'but it must be a whole number of at least 1 (the most knowledge ingest Jobs one server pod waits on at once)';
    expect(`Error: execution error at (nlp-ms/templates/deployment.yaml:340:27): knowledge.ingestionJob.maxConcurrent is "2.5", ${rule}`).toMatch(MAX_CONCURRENT_REFUSAL);
    // the command line has the key and no " is "
    expect(`Command failed: helm template ${RELEASE} ./charts --set ${KEY}=2.5`).not.toMatch(MAX_CONCURRENT_REFUSAL);
    // the key on one line, and on the next line an error that names another key
    expect(`${KEY} is a table.\nError: the cap is "2.5", ${rule}`).not.toMatch(MAX_CONCURRENT_REFUSAL);
    // a longer name that ends in the key
    expect(`Error: server.${KEY} is "2.5", ${rule}`).not.toMatch(MAX_CONCURRENT_REFUSAL);
  });
});

describe('the values of a release upgraded with --reuse-values from before the key still render, with the default (#621)', () => {
  // `helm upgrade --reuse-values` sets the chart's values to the old release's, so the new chart's default for a key the old chart
  // lacked is not applied, and `.Values.knowledge.ingestionJob.maxConcurrent` is absent. Helm deletes a key given as null, so a
  // render with the key set to null is a release that never had it. The chart reads it with `dig`: a direct read fails the render
  // with a nil pointer when `knowledge.ingestionJob` is gone.
  test.each<[string, Setting]>([
    ['no maxConcurrent in knowledge.ingestionJob', { args: ['--set', `${KEY}=null`] }],
    ['no maxConcurrent in knowledge.ingestionJob, given as JSON null', { args: ['--set-json', `${KEY}=null`] }],
    ['no maxConcurrent, null in a values file', { values: 'knowledge:\n  ingestionJob:\n    maxConcurrent: null\n' }],
    ['no knowledge.ingestionJob at all', { args: ['--set', 'knowledge.ingestionJob=null'] }],
    ['knowledge.ingestionJob with no resources', { args: ['--set', 'knowledge.ingestionJob.resources=null'] }],
    ['neither resources nor maxConcurrent', { args: ['--set', 'knowledge.ingestionJob.resources=null', '--set', `${KEY}=null`] }],
  ])('%s: renders, with the cap at 4', (_label, setting) => {
    expect(cap(setting)).toEqual([{ name: VARIABLE, value: '4' }]);
  });

  test('without knowledge.ingestionJob, or without its resources, the other ingest entries are those of the default render less the resources', () => {
    const { KNOWLEDGE_INGESTION_RESOURCES: resources, ...withoutResources } = otherIngestEntries();

    expect(resources).toBeDefined();
    expect(otherIngestEntries({ args: ['--set', 'knowledge.ingestionJob=null'] })).toEqual(withoutResources);
    expect(otherIngestEntries({ args: ['--set', 'knowledge.ingestionJob.resources=null'] })).toEqual(withoutResources);
    expect(otherIngestEntries({ args: ['--set', `${KEY}=null`] })).toEqual({ KNOWLEDGE_INGESTION_RESOURCES: resources, ...withoutResources });
  });

  test('the value is read whatever the resources are: set beside resources null, it still renders', () => {
    expect(cap({ args: ['--set', 'knowledge.ingestionJob.resources=null', '--set', `${KEY}=7`] })).toEqual([{ name: VARIABLE, value: '7' }]);
  });

  test('a knowledge.ingestionJob that is not a map still fails and names that key, not a template function', () => {
    const run = runHelmTemplate({ release: RELEASE, args: ['--set', 'knowledge.ingestionJob=oops'] });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/knowledge\.ingestionJob is "oops", but it must be a map/);
    expect(run.stderr).not.toContain('interface conversion');
  });
});
