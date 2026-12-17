/**
 * Unit Tests: the knowledge ingestion worker against a plugin that refuses its credential
 * (GitHub #619, OpenSpec change authenticate-plugin-execute-calls, design D5 and task 2.3).
 *
 * `knowledge-ingest-worker.test.ts` fakes the plugin manager and the ingest at their module boundary, so no
 * test there sees what a refused `invoke` does. Here the worker's real code, the real PluginManager and
 * PluginClient, and the real ingest run against a synthetic plugin on 127.0.0.1:0. The plugin answers
 * `describe` normally and refuses every `invoke` with HTTP 403, once as the real plugin does (a fixed body)
 * and once as an impostor that echoes the Authorization header it received.
 *
 * What is pinned: a 403 on `invoke` is a thrown PluginClientError, the ingest ends as a failed result line
 * with exit status 1 (it neither hangs nor completes), the worker's output holds the fixed text of the error
 * and no form of the token, and the plugin really did receive the credential.
 *
 * The token is made at run time and asserted about through expectNoCredential, which prints a label and
 * never the value.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  expectNoCredential,
  newToken,
  startSyntheticPlugin,
  type SyntheticPlugin,
  type SyntheticReply,
} from '../core/_helpers/plugin-credential';

const TOKEN_VAR = 'PLUGIN_AUTH_AGENTIC_TOOLS';

const ENV_KEYS = [
  'KNOWLEDGE_INGESTION_CONTENT',
  'KNOWLEDGE_INGESTION_URI',
  'KNOWLEDGE_INGESTION_METADATA',
  'KNOWLEDGE_INGESTION_REQUEST_ID',
  'NLP_MS_PLUGINS_CONFIG',
  'OPENAI_API_KEY',
  TOKEN_VAR,
];

const DESCRIBE_ANSWER = {
  name: 'agentic-tools',
  version: '1.0.0',
  tools: [
    { name: 'vector_query', type: 'agentic', description: 'Query', inputSchema: { type: 'object', properties: {} } },
    { name: 'knowledge_chunk', type: 'agentic', description: 'Chunk', inputSchema: { type: 'object', properties: {} } },
  ],
};

const savedEnv: Record<string, string | undefined> = {};
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
let exit: ReturnType<typeof vi.spyOn>;
let plugin: SyntheticPlugin | undefined;
let token: string;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  token = newToken();
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  // The worker installs a SIGTERM handler per start; each test re-imports it, so record instead of installing.
  const realOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string | symbol, listener: (...args: unknown[]) => void) =>
    event === 'SIGTERM' ? process : realOn(event, listener)) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await plugin?.close();
  plugin = undefined;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('');
}

/** Run the worker's top-level main() against the synthetic plugin and wait until it has exited. */
async function runWorkerAgainst(answerInvoke: (authorization: string | undefined) => SyntheticReply): Promise<void> {
  plugin = await startSyntheticPlugin((authorization, hook) =>
    hook === 'describe'
      ? { status: 200, contentType: 'application/json', body: JSON.stringify(DESCRIBE_ANSWER) }
      : answerInvoke(authorization)
  );
  process.env.NLP_MS_PLUGINS_CONFIG = JSON.stringify([
    { name: 'agentic-tools', url: plugin.url, required: true, timeout: 5000, tokenEnvVar: TOKEN_VAR },
  ]);
  process.env[TOKEN_VAR] = token;
  process.env.OPENAI_API_KEY = 'sk-unit-test-not-a-real-key';
  process.env.KNOWLEDGE_INGESTION_CONTENT = '# A document\n\nSome body text to ingest.';
  process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  process.env.KNOWLEDGE_INGESTION_REQUEST_ID = 'req-619';

  vi.resetModules();
  await import('../../../src/jobs/knowledge-ingest-worker');
  // A hang would end here, at the timeout, rather than in a green test.
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 8000, interval: 20 });
}

function resultLine(): { success?: boolean; error?: { message?: string; error?: string } } {
  const lines = output(stdout).split('\n').filter((line) => line.trim() !== '');
  return JSON.parse(lines[lines.length - 1]);
}

const refusals: Array<[string, (authorization: string | undefined) => SyntheticReply]> = [
  ['the real plugin: a fixed body', () => ({ status: 403, contentType: 'application/json', body: '{"error":"Forbidden"}' })],
  [
    'an impostor that echoes the Authorization header',
    (authorization) => ({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Forbidden', presented: authorization }),
    }),
  ],
];

describe('knowledge-ingest-worker — a 403 on invoke ends the ingest as failed (#619)', () => {
  test.each(refusals)('%s: the result line is a failed ingest, the exit status is 1, and the worker did not hang', async (_label, answer) => {
    await runWorkerAgainst(answer);

    const result = resultLine();
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Document ingestion failed');
    // The caller's text is the fixed one naming the request, not the plugin's.
    expect(result.error?.error).toBe('An unexpected error occurred while ingesting the document (requestId req-619)');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  test.each(refusals)('%s: the plugin received the credential on describe and on invoke, and the worker\'s output holds the fixed error and no form of the token', async (_label, answer) => {
    await runWorkerAgainst(answer);

    const hooks = plugin?.received.map((request) => request.hook) ?? [];
    expect(hooks[0]).toBe('describe');
    expect(hooks).toContain('invoke');
    expect(plugin?.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);

    const logged = `${output(stdout)}\n${output(stderr)}`;
    expect(logged).toContain('Plugin returned HTTP 403');
    // The body of the answer is never copied into the worker's log.
    expect(logged.includes('Forbidden')).toBe(false);
    expectNoCredential('worker output', logged, token);
  });
});
