/**
 * One request through the real RestApiRouter.handleRequest, with no server and no AI: a fake request and a fake response that
 * records what the router wrote. Bearer auth runs before the router (in mcp.ts), so it is not part of this.
 *
 * Routes whose handlers reach a plugin, the AI or a database need those mocked by the importing file. Routes that answer before
 * reaching any of them (a validation error, an unconfigured upstream) need nothing.
 */
import { vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '../../../../src/core/error-handling';
import type { NlpMs } from '../../../../src/core/index';
import { RestApiRouter } from '../../../../src/interfaces/rest-api';
import { RestToolRegistry } from '../../../../src/interfaces/rest-registry';

export const routerLogger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

export interface RouterAnswer {
  status: number;
  // The parsed JSON body the router wrote (`undefined` when it wrote none).
  body: { success?: boolean; error?: { code?: string; message?: string } } & Record<string, unknown>;
}

/**
 * What the router answers to `method url`, with `headers` on the request and `body` as the parsed request body. `registry`
 * holds the tools the route may call; the default has none.
 */
export async function routerAnswer(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  registry: RestToolRegistry = new RestToolRegistry(routerLogger)
): Promise<RouterAnswer> {
  const router = new RestApiRouter(registry, {} as NlpMs, routerLogger);
  let status = 0;
  let text = '';
  const res = {
    setHeader: vi.fn(),
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as ServerResponse;

  await router.handleRequest({ method, url, headers } as unknown as IncomingMessage, res, body);
  return { status, body: text ? JSON.parse(text) : undefined };
}
