/**
 * A server in per-caller mode (OpenSpec change add-per-caller-authentication) and the clients that call it as one caller or
 * another, for unit tests of the HTTP layer.
 */
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startTestServer, type TestServer } from './http-test-server';

export const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
export const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

const CALLER_ENV = ['NLP_MS_CALLERS_FILE', 'NLP_MS_SHARED_TOKEN_ENABLED', 'NLP_MS_SHARED_TOKEN_ROLES'];

/**
 * A server with `shared` as its shared token, in per-caller mode (or single-token mode when `file` is null). The caller
 * variables are read while it is built.
 */
export async function startCallerServer(shared: string, file: string | null, extra: Record<string, string> = {}, disabled?: string): Promise<TestServer> {
  for (const name of CALLER_ENV) delete process.env[name];
  if (file !== null) process.env.NLP_MS_CALLERS_FILE = file;
  Object.assign(process.env, extra);
  try {
    return await startTestServer({}, { token: shared, ...(disabled !== undefined && { disabled }) });
  } finally {
    for (const name of CALLER_ENV) delete process.env[name];
  }
}

export async function mcpClient(target: TestServer, token: string): Promise<Client> {
  const client = new Client({ name: 'per-caller-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${target.baseUrl}/`), { requestInit: { headers: bearer(token) } }));
  return client;
}

export interface ToolText {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

export async function mcpCall(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolText> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolText;
}
