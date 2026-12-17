/**
 * Shared by the two unit tests of the AI key rule (GitHub issue #419): tests/unit/ci/runner-ai-key-provider.test.ts
 * (run-integration-tests.sh, validate_environment) and tests/unit/scripts/deploy-dev-complete-ai-key-provider.test.ts
 * (deploy-dev-complete.sh, validate_ai_provider_config). Both scripts must accept an AI key exactly where the server
 * (AIProviderFactory.createFromEnv, src/core/ai-provider-factory.ts) reads it, so both run the same table of cases:
 *  - ANTHROPIC_API_KEY is the key only for AI_PROVIDER unset or anthropic, anthropic_opus and anthropic_haiku;
 *  - AI_PROVIDER_KEY is the key for every provider, and OPENAI_API_KEY stands in for it for openai only (the chart
 *    gives the server just AI_PROVIDER_KEY, ANTHROPIC_API_KEY and OPENAI_API_KEY, so DEEPSEEK_API_KEY never arrives);
 *  - an openrouter.ai AI_PROVIDER_BASE_URL makes the server use openrouter, which reads only AI_PROVIDER_KEY;
 *  - host and amazon_bedrock are not read by the server, but the scripts now require AI_PROVIDER_KEY for them.
 * The scripts differ in their messages and in what a pass looks like; each test file passes those in. Every key value
 * here is a made-up fixture, and a run's output may never contain one.
 */

import { describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { extractBashFunction } from './bash-function';

export const REPO_ROOT = path.join(__dirname, '../../../..');

/** A made-up stand-in for a key, built from its label at run time, so no key-looking literal sits in this file. */
export const dummyValue = (label: string): string => ['dummy', label, 'value', '419'].join('-');

export const ANTHROPIC_API_KEY = dummyValue('anthropic');
export const AI_PROVIDER_KEY = dummyValue('provider');
export const OPENAI_API_KEY = dummyValue('openai');
export const DEEPSEEK_API_KEY = dummyValue('deepseek');
export const EMBEDDINGS_API_KEY = dummyValue('embeddings');
const KEY_VALUES = [ANTHROPIC_API_KEY, AI_PROVIDER_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, EMBEDDINGS_API_KEY];

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
export const OTHER_URL = 'https://llm.example.test/v1';
export const ANTHROPIC_PROVIDERS = ['anthropic', 'anthropic_opus', 'anthropic_haiku'];

export type Env = Record<string, string>;
export interface Run {
  status: number | null;
  output: string;
}

/** Which message a refused case expects (each script words them its own way, see AiKeyMessages). */
export type Refusal = 'needsKey' | 'anthropicMissing' | 'openrouter' | 'keyless';

export interface KeyCase {
  name: string;
  env: Env;
  /** Absent: the script accepts. Present: it refuses with this message. */
  refusal?: Refusal;
  /** The provider name the message shows, when it is not env.AI_PROVIDER. */
  messageProvider?: string;
  /** A script that does not take the case (its own file covers what it does instead). */
  skip?: 'runner' | 'deploy';
}

/** The text a script's error holds for each refusal, for the provider the message names. */
export interface AiKeyMessages {
  needsKey(provider: string): string;
  anthropicMissing(provider: string): string;
  openrouter(provider: string): string;
  keyless(provider: string): string;
}

export interface AiKeyHarness {
  /** Runs the script's own check with `env` (and whatever else the script needs to get that far). */
  validate(env: Env): Run;
  messages: AiKeyMessages;
  /** What a pass must look like for `env`. */
  expectAccepted(run: Run, env: Env): void;
  /** What a refusal must also look like (nothing more by default). */
  expectRefusedToo?(run: Run): void;
  /** Which script this is: the cases marked skip for it are left out. */
  script: 'runner' | 'deploy';
}

/** The table: every provider x key x base URL combination both scripts must judge alike. */
export function keyCases(): KeyCase[] {
  const cases: KeyCase[] = [];
  const accept = (name: string, env: Env, skip?: KeyCase['skip']) => cases.push({ name, env, skip });
  const refuse = (name: string, env: Env, refusal: Refusal, messageProvider?: string, skip?: KeyCase['skip']) =>
    cases.push({ name, env, refusal, messageProvider, skip });

  for (const provider of ANTHROPIC_PROVIDERS) {
    accept(`${provider} with only ANTHROPIC_API_KEY`, { AI_PROVIDER: provider, ANTHROPIC_API_KEY });
    refuse(`${provider} with only OPENAI_API_KEY: that legacy key is for openai alone`, { AI_PROVIDER: provider, OPENAI_API_KEY }, 'anthropicMissing');
  }
  accept('AI_PROVIDER unset with only ANTHROPIC_API_KEY (the zero-config path)', { ANTHROPIC_API_KEY });
  accept('AI_PROVIDER empty with only ANTHROPIC_API_KEY (the zero-config path)', { AI_PROVIDER: '', ANTHROPIC_API_KEY });

  for (const provider of ['deepseek', 'google', 'xai', 'kimi', 'copilot', 'custom', 'openai']) {
    refuse(`${provider} with only ANTHROPIC_API_KEY`, { AI_PROVIDER: provider, ANTHROPIC_API_KEY }, 'needsKey');
  }
  for (const provider of ['deepseek', 'google', 'xai', 'kimi', 'copilot', 'custom']) {
    refuse(`${provider} with only OPENAI_API_KEY: that legacy key is for openai alone`, { AI_PROVIDER: provider, OPENAI_API_KEY }, 'needsKey');
  }
  refuse('deepseek with only DEEPSEEK_API_KEY: the chart does not give it to the server', { AI_PROVIDER: 'deepseek', DEEPSEEK_API_KEY }, 'needsKey');
  refuse('deepseek with no key at all', { AI_PROVIDER: 'deepseek' }, 'needsKey');
  refuse('anthropic with no key at all', { AI_PROVIDER: 'anthropic' }, 'anthropicMissing');
  refuse('AI_PROVIDER empty with no key at all', { AI_PROVIDER: '' }, 'anthropicMissing', '', 'deploy');
  refuse('AI_PROVIDER empty with only OPENAI_API_KEY: that legacy key is for openai alone', { AI_PROVIDER: '', OPENAI_API_KEY }, 'anthropicMissing', '', 'deploy');

  for (const provider of ['deepseek', 'anthropic']) {
    accept(`${provider} with AI_PROVIDER_KEY`, { AI_PROVIDER: provider, AI_PROVIDER_KEY });
    accept(`${provider} with AI_PROVIDER_KEY and ANTHROPIC_API_KEY`, { AI_PROVIDER: provider, AI_PROVIDER_KEY, ANTHROPIC_API_KEY });
  }
  accept('AI_PROVIDER unset with AI_PROVIDER_KEY (the server reads it for anthropic)', { AI_PROVIDER_KEY }, 'deploy');

  accept('openai with only OPENAI_API_KEY: the factory falls back to it and the chart gives it to the server', { AI_PROVIDER: 'openai', OPENAI_API_KEY });
  accept('openai with ANTHROPIC_API_KEY and OPENAI_API_KEY', { AI_PROVIDER: 'openai', ANTHROPIC_API_KEY, OPENAI_API_KEY });

  for (const provider of ['host', 'amazon_bedrock']) {
    const extras: Env[] = [{}, { ANTHROPIC_API_KEY }];
    for (const extra of extras) {
      const withKey = 'ANTHROPIC_API_KEY' in extra ? 'with ANTHROPIC_API_KEY' : 'without a key';
      refuse(`${provider} ${withKey}: the server ignores AI_PROVIDER_KEY, the script requires it`, { AI_PROVIDER: provider, ...extra }, 'keyless');
    }
    accept(`${provider} with any AI_PROVIDER_KEY`, { AI_PROVIDER: provider, AI_PROVIDER_KEY });
  }

  // An openrouter.ai base URL: the server uses openrouter, whatever AI_PROVIDER says.
  refuse('openrouter URL with anthropic and only ANTHROPIC_API_KEY', { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'openrouter');
  refuse('openrouter URL with openai and only OPENAI_API_KEY', { AI_PROVIDER: 'openai', OPENAI_API_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'openrouter');
  refuse('openrouter URL with host and no key', { AI_PROVIDER: 'host', AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'openrouter');
  refuse('openrouter URL, AI_PROVIDER unset and only ANTHROPIC_API_KEY', { ANTHROPIC_API_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'openrouter', '', 'deploy');
  for (const provider of ['anthropic', 'openai', 'host']) {
    accept(`openrouter URL with ${provider} and AI_PROVIDER_KEY`, { AI_PROVIDER: provider, AI_PROVIDER_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL });
  }
  accept('openrouter URL, AI_PROVIDER unset and AI_PROVIDER_KEY', { AI_PROVIDER_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'deploy');
  const urls: Env[] = [{}, { AI_PROVIDER_BASE_URL: OPENROUTER_URL }];
  for (const url of urls) {
    const where = 'AI_PROVIDER_BASE_URL' in url ? 'with an openrouter URL' : 'without a base URL';
    refuse(`openrouter ${where} and only ANTHROPIC_API_KEY`, { AI_PROVIDER: 'openrouter', ANTHROPIC_API_KEY, ...url }, 'needsKey', 'openrouter');
  }
  accept('another base URL changes nothing: anthropic with only ANTHROPIC_API_KEY', { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY, AI_PROVIDER_BASE_URL: OTHER_URL });
  return cases;
}

/** The text of a refusal: a script's message for the provider the case names. */
function expectedRefusal(harness: AiKeyHarness, kase: KeyCase): string {
  const provider = kase.messageProvider ?? kase.env.AI_PROVIDER ?? '';
  return harness.messages[kase.refusal!](provider);
}

/** Registers the shared table as one describe block of tests, for the script `harness` runs. */
export function describeAiKeyCases(title: string, harness: AiKeyHarness): void {
  const mine = keyCases().filter((kase) => kase.skip !== harness.script);
  describe(title, () => {
    test.each(mine.filter((kase) => !kase.refusal).map((kase) => [kase.name, kase] as const))('passes: %s', (_name, kase) => {
      const run = harness.validate(kase.env);

      expect(run.status).toBe(0);
      harness.expectAccepted(run, kase.env);
    });

    test.each(mine.filter((kase) => kase.refusal).map((kase) => [kase.name, kase] as const))('stops and names AI_PROVIDER_KEY: %s', (_name, kase) => {
      const run = harness.validate(kase.env);

      expect(run.status).toBe(1);
      expect(run.output).toContain(expectedRefusal(harness, kase));
      harness.expectRefusedToo?.(run);
    });
  });
}

/**
 * Runs the script's own text of `functions` in bash, then `call`, with only `env` set (and no key value allowed in what
 * it prints). `prelude` is bash that comes first (the script's log helpers and shell options).
 */
export function runScriptFunctions(options: {
  scriptPath: string;
  functions: string[];
  prelude: string[];
  call: string[];
  env: Env;
}): Run {
  const source = fs.readFileSync(path.join(REPO_ROOT, options.scriptPath), 'utf-8');
  const script = [
    ...options.prelude,
    ...options.functions.map((name) => extractBashFunction(source, name, options.scriptPath)),
    ...options.call,
  ].join('\n');
  // A fixed command: the script goes in on stdin and every case value through the environment, so nothing is
  // interpolated into a command line and no PATH lookup picks the shell.
  const result = spawnSync('/bin/bash', ['-s'], {
    input: script,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: path.join(REPO_ROOT, 'tmp'), ...options.env },
  });
  const output = `${result.stdout}${result.stderr}`;
  for (const value of KEY_VALUES) expect(output).not.toContain(value);
  return { status: result.status, output };
}
