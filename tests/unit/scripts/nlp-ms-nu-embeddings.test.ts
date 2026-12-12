/**
 * Unit Test: which embeddings credential scripts/nlp-ms.nu (`main apply nlp-ms`, what `./nlp.nu setup` runs) gives the
 * dev cluster (GitHub issue #329 items 4 and 7; OpenSpec change kb-sync-embeddings-fallback, design D4, spec
 * dev-deploy-embeddings-credentials).
 *
 * KB ingest Jobs read the embeddings key only from the nlp-ms-secrets key custom-embeddings-api-key (the chart always
 * sets KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME, buildSecretOrValueEnv in src/core/knowledge-ingestion-job.ts),
 * and the KB-sync pod gets the server's embeddings env from the chart (nlp-ms.embeddingsEnv), never extraEnv. So
 * nlp-ms.nu, like scripts/deploy-dev-complete.sh's select_embeddings_credentials (#324), takes four paths:
 *  1. OPENAI_API_KEY set: the Secret gets openai-api-key, and Helm pins nlp-ms.ai.embeddings.baseURL empty;
 *  2. OPENAI_API_KEY unset or empty, EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL set: the key goes into the Secret as
 *     custom-embeddings-api-key and the URL into nlp-ms.ai.embeddings.baseURL, neither through extraEnv (#333 put the
 *     key in the Secret but left the URL in extraEnv, which the KB-sync pod does not receive);
 *  3. OPENAI_API_KEY unset, only one of the two set: an error naming the missing variable, before any kubectl or
 *     helm call;
 *  4. none of the three set: an empty openai-api-key and a warning naming all three.
 * EMBEDDINGS_MODEL / EMBEDDINGS_DIMENSIONS still go through extraEnv, with a warning on path 2 that the KB-sync pod
 * does not receive them. No path prints a key value or passes one to Helm.
 *
 * The real scripts/nlp-ms.nu and scripts/common.nu (its dotenv-set) run in nushell, copied byte for byte into a sandbox
 * project root next to an entry script that sources just those two, as nlp.nu does. Stub `kubectl` and `helm` first on
 * PATH record every call and exit 0, so no cluster is reached. The child process gets an explicit, minimal env, never
 * this process's: every key here is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json). The test finds `nu` on PATH or in this checkout's devbox profile; CI's unit
 * job runs after "Install Devbox". Without nushell the suite is skipped locally and fails in CI (CI is set), so CI can
 * never pass it silently.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSuiteDir,
  RECORDING_STUB,
  removeSuiteDir,
  writeExecutable,
} from '../ci/_helpers/bash-function';
import { applyNlpMs, findNu, type Apply } from './_helpers/nlp-ms-nu';
import { helmUpgradeArgs, NON_EMBEDDINGS_SECRET_KEYS, secretLiterals } from './_helpers/deploy-calls';

const REPO_ROOT = path.join(__dirname, '../../..');
const NU = findNu();

const OPENAI_API_KEY = 'fake-openai-key-329-aaaa1111';
const EMBEDDINGS_API_KEY = 'fake-embeddings-key-329-bbbb2222';
const AI_PROVIDER_KEY = 'fake-provider-key-329-cccc3333';
const EMBEDDINGS_BASE_URL = 'https://embeddings.example.test';
const KEY_VALUES = [OPENAI_API_KEY, EMBEDDINGS_API_KEY, AI_PROVIDER_KEY];

const BASE_URL_VALUE = 'nlp-ms.ai.embeddings.baseURL';

const OPENAI_PATH = "Embeddings: OPENAI_API_KEY, OpenAI's own endpoint (Secret key openai-api-key)";
const FALLBACK_PATH =
  'Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)';
const IGNORED_NOTE = 'EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL are ignored: OPENAI_API_KEY is set and wins';
const NO_KEY_WARNING =
  'No embeddings key: set OPENAI_API_KEY, or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL. Embeddings will fail';
const KEY_WITHOUT_URL =
  'EMBEDDINGS_API_KEY is set but EMBEDDINGS_BASE_URL is not, and OPENAI_API_KEY is not set: without a base URL the key would be sent to api.openai.com. Set EMBEDDINGS_BASE_URL too, or set OPENAI_API_KEY';
const URL_WITHOUT_KEY =
  'EMBEDDINGS_BASE_URL is set but EMBEDDINGS_API_KEY is not, and OPENAI_API_KEY is not set: no key would reach that endpoint. Set EMBEDDINGS_API_KEY too, or unset EMBEDDINGS_BASE_URL';
const notReceivedWarning = (variable: string): string =>
  `${variable} is set: the server and its KB ingest Jobs get it through nlp-ms.extraEnv, but the KB-sync pod does not receive it and embeds with the provider's default model and dimensions`;

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'nlp-ms-nu-embeddings-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

/** Run `main apply nlp-ms` with the AI provider settings below plus `embeddings`, and nothing else, in its env. */
function apply(embeddings: Record<string, string>): Apply {
  caseCounter += 1;
  return applyNlpMs(NU as string, suiteDir, String(caseCounter), { AI_PROVIDER: 'deepseek', AI_MODEL: 'deepseek-v4-flash', AI_PROVIDER_KEY, ...embeddings });
}

/** The `--from-literal` entries of the nlp-ms-secrets Secret the script writes, by key. */
const secretData = (run: Apply): Record<string, string> => secretLiterals(run.calls);

/** The arguments of the one `helm upgrade --install nlp-ms-stack` call. */
const stackUpgrade = (run: Apply): string[] => helmUpgradeArgs(run.calls, 'nlp-ms-stack');

/** Every `--set*` flag of `args` whose value sets something under nlp-ms.ai.embeddings, as [flag, value]. */
function embeddingsSettings(args: string[]): Array<[string, string]> {
  return args.flatMap((arg, i): Array<[string, string]> =>
    arg.startsWith('--set') && args[i + 1]?.startsWith('nlp-ms.ai.embeddings.') ? [[arg, args[i + 1]]] : []
  );
}

/** The nlp-ms.extraEnv entries `args` set, as name -> value. */
function extraEnv(args: string[]): Record<string, string> {
  const entries = new Map<string, { name?: string; value?: string }>();
  for (const arg of args) {
    const match = /^nlp-ms\.extraEnv\[(\d+)\]\.(name|value)=(.*)$/s.exec(arg);
    if (!match) continue;
    const entry = entries.get(match[1]) ?? {};
    entry[match[2] as 'name' | 'value'] = match[3];
    entries.set(match[1], entry);
  }
  return Object.fromEntries([...entries.values()].map((e) => [e.name ?? '', e.value ?? '']));
}

/** No key value in the script's output, and none in any argument it passes to Helm. */
function expectNoKeyLeaked(run: Apply): void {
  const helmArgs = run.calls
    .filter(([tool]) => tool === 'helm')
    .flat()
    .join('\n');
  for (const value of KEY_VALUES) {
    expect(run.output).not.toContain(value);
    expect(helmArgs).not.toContain(value);
  }
}

/** Neither fallback variable goes through extraEnv, whatever the path. */
function expectNoFallbackInExtraEnv(run: Apply): void {
  const names = Object.keys(extraEnv(stackUpgrade(run)));
  expect(names).not.toContain('EMBEDDINGS_API_KEY');
  expect(names).not.toContain('EMBEDDINGS_BASE_URL');
}

test('nushell is available to run scripts/nlp-ms.nu (required in CI)', () => {
  if (!NU && !process.env.CI) return; // locally, the suite below is skipped instead
  expect(NU, 'nu not found on PATH or in .devbox/nix/profile/default/bin (devbox install)').toBeDefined();
});

describe.skipIf(!NU)(
  'scripts/nlp-ms.nu: the embeddings credential `main apply nlp-ms` gives the dev cluster (GitHub issue #329)',
  () => {
    beforeAll(() => {
      suiteDir = createSuiteDir(BASE_DIR);
      const stubs = path.join(suiteDir, 'stubs');
      fs.mkdirSync(stubs);
      writeExecutable(path.join(stubs, 'kubectl'), RECORDING_STUB);
      writeExecutable(path.join(stubs, 'helm'), RECORDING_STUB);
    });

    afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

    test('1. OPENAI_API_KEY set: the Secret gets openai-api-key and no custom-embeddings-api-key, Helm pins nlp-ms.ai.embeddings.baseURL empty, and the log names the OpenAI path', () => {
      const run = apply({ OPENAI_API_KEY });

      expect(run.status).toBe(0);
      const data = secretData(run);
      expect(Object.keys(data).sort()).toEqual([...NON_EMBEDDINGS_SECRET_KEYS, 'openai-api-key'].sort());
      expect(data['openai-api-key']).toBe(OPENAI_API_KEY);
      expect(embeddingsSettings(stackUpgrade(run))).toEqual([['--set-string', `${BASE_URL_VALUE}=`]]);
      expect(run.output).toContain(OPENAI_PATH);
      expect(run.output).not.toContain(IGNORED_NOTE);
      expectNoFallbackInExtraEnv(run);
      expectNoKeyLeaked(run);
    });

    test.each([
      ['both EMBEDDINGS_* set', { EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL }],
      ['only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }],
      ['only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }],
    ])(
      '1. OPENAI_API_KEY set and %s: OPENAI_API_KEY wins with the same Secret and values, no EMBEDDINGS_API_KEY or EMBEDDINGS_BASE_URL in extraEnv, and the log says they are ignored',
      (_name, embeddings) => {
        const run = apply({ OPENAI_API_KEY, ...embeddings });

        expect(run.status).toBe(0);
        const data = secretData(run);
        expect(Object.keys(data).sort()).toEqual([...NON_EMBEDDINGS_SECRET_KEYS, 'openai-api-key'].sort());
        expect(data['openai-api-key']).toBe(OPENAI_API_KEY);
        expect(embeddingsSettings(stackUpgrade(run))).toEqual([['--set-string', `${BASE_URL_VALUE}=`]]);
        expect(run.output).toContain(OPENAI_PATH);
        expect(run.output).toContain(IGNORED_NOTE);
        expectNoFallbackInExtraEnv(run);
        expectNoKeyLeaked(run);
      }
    );

    test.each([
      ['OPENAI_API_KEY unset', {}],
      ['OPENAI_API_KEY empty', { OPENAI_API_KEY: '' }],
    ])(
      '2. %s, EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL set: the Secret gets custom-embeddings-api-key and no openai-api-key, Helm sets the base URL as a string, and neither goes through extraEnv',
      (_name, openai) => {
        const run = apply({ ...openai, EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL });

        expect(run.status).toBe(0);
        const data = secretData(run);
        expect(Object.keys(data).sort()).toEqual([...NON_EMBEDDINGS_SECRET_KEYS, 'custom-embeddings-api-key'].sort());
        expect(data['custom-embeddings-api-key']).toBe(EMBEDDINGS_API_KEY);
        expect(embeddingsSettings(stackUpgrade(run))).toEqual([['--set-string', `${BASE_URL_VALUE}=${EMBEDDINGS_BASE_URL}`]]);
        expect(extraEnv(stackUpgrade(run))).toEqual({});
        expect(run.output).toContain(FALLBACK_PATH);
        expect(run.output).not.toContain(OPENAI_PATH);
        expect(run.output).not.toContain('KB-sync pod does not receive');
        expectNoKeyLeaked(run);
        // The local MCP client's .env settings are written as before (design D4).
        expect(run.dotenv).toContain(`export EMBEDDINGS_API_KEY=${EMBEDDINGS_API_KEY}\n`);
        expect(run.dotenv).toContain(`export EMBEDDINGS_BASE_URL=${EMBEDDINGS_BASE_URL}\n`);
      }
    );

    test.each([['EMBEDDINGS_MODEL', 'm'], ['EMBEDDINGS_DIMENSIONS', '768']])(
      '2. fallback pair set with %s: it still goes through extraEnv, and a warning says the KB-sync pod does not receive it',
      (variable, value) => {
        const run = apply({ EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL, [variable]: value });

        expect(run.status).toBe(0);
        expect(extraEnv(stackUpgrade(run))).toEqual({ [variable]: value });
        expect(run.output).toContain(notReceivedWarning(variable));
        expect(secretData(run)['custom-embeddings-api-key']).toBe(EMBEDDINGS_API_KEY);
        expectNoKeyLeaked(run);
      }
    );

    test.each([
      ['only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }, KEY_WITHOUT_URL],
      ['only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }, URL_WITHOUT_KEY],
      ['only EMBEDDINGS_API_KEY set, OPENAI_API_KEY empty', { OPENAI_API_KEY: '', EMBEDDINGS_API_KEY }, KEY_WITHOUT_URL],
    ])(
      '3. OPENAI_API_KEY unset and %s: the script stops non-zero with an error naming the missing variable, before any kubectl or helm call',
      (_name, embeddings, error) => {
        const run = apply(embeddings);

        expect(run.status).not.toBe(0);
        expect(run.output).toContain(error);
        expect(run.calls).toEqual([]);
        expectNoKeyLeaked(run);
      }
    );

    test('4. none of the three set: the Secret has an empty openai-api-key and no custom-embeddings-api-key, Helm sets no nlp-ms.ai.embeddings value, and a warning names all three variables', () => {
      const run = apply({});

      expect(run.status).toBe(0);
      const data = secretData(run);
      expect(Object.keys(data).sort()).toEqual([...NON_EMBEDDINGS_SECRET_KEYS, 'openai-api-key'].sort());
      expect(data['openai-api-key']).toBe('');
      expect(embeddingsSettings(stackUpgrade(run))).toEqual([]);
      expect(run.output).toContain(NO_KEY_WARNING);
      expect(run.output).not.toContain(OPENAI_PATH);
      expect(run.output).not.toContain(FALLBACK_PATH);
      expectNoFallbackInExtraEnv(run);
      expectNoKeyLeaked(run);
    });
  }
);
