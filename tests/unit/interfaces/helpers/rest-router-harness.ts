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
import { requestContext, type UserIdentity } from '../../../../src/interfaces/request-context';

export const routerLogger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

export interface RouterAnswer {
  status: number;
  // The parsed JSON body the router wrote (`undefined` when it wrote none).
  body: { success?: boolean; error?: { code?: string; message?: string } } & Record<string, unknown>;
  // The response headers the router set, by lower-cased name: those given to `setHeader` and those given to `writeHead`.
  headers: Record<string, unknown>;
}

/**
 * What the router answers to `method url`, with `headers` on the request and `body` as the parsed request body. `registry`
 * holds the tools the route may call; the default has none. With `caller`, the router is in per-caller mode and the request
 * is that caller's, as mcp.ts puts it in the request context.
 */
export async function routerAnswer(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  registry: RestToolRegistry = new RestToolRegistry(routerLogger),
  caller?: UserIdentity
): Promise<RouterAnswer> {
  const router = new RestApiRouter(registry, {} as NlpMs, routerLogger, undefined, { perCallerAccess: caller !== undefined });
  let status = 0;
  let text = '';
  const responseHeaders: Record<string, unknown> = {};
  const res = {
    setHeader: (name: string, value: unknown) => {
      responseHeaders[name.toLowerCase()] = value;
    },
    writeHead: (code: number, written?: Record<string, unknown>) => {
      status = code;
      for (const [name, value] of Object.entries(written ?? {})) responseHeaders[name.toLowerCase()] = value;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as ServerResponse;

  const handle = () => router.handleRequest({ method, url, headers } as unknown as IncomingMessage, res, body);
  await (caller ? requestContext.run({ identity: caller }, handle) : handle());
  return { status, body: text ? JSON.parse(text) : undefined, headers: responseHeaders };
}
