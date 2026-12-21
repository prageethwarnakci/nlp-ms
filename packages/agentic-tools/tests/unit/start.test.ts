/**
 * Unit tests for how the plugin starts (GitHub #619, design D3): it loads the authentication config, fails
 * closed on a bad one (one error, non-zero exit, never listening) and warns loudly when the opt-out is set.
 *
 * `startServer` is what `src/index.ts` runs when it is the entry point; it takes the environment and an exit
 * function so these tests start nothing global: no signal handler, no real `process.exit`.
 *
 * Tokens are built at run time and never printed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { startServer } from '../../src/index';
import { rawExchange } from './_helpers/raw-http';

const newToken = (): string => randomBytes(32).toString('hex');
const holds = (text: string, secret: string): boolean => text.includes(secret);

let consoleCalls: Array<{ method: string; line: string }>;
let started: Server[];

beforeEach(() => {
  consoleCalls = [];
  started = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push({ method, line: args.map((a) => String(a)).join(' ') });
    });
  }
});

afterEach(async () => {
  for (const server of started) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.restoreAllMocks();
});

const allLines = (): string => consoleCalls.map((call) => call.line).join('\n');

async function listening(server: Server | undefined): Promise<Server> {
  if (!server) throw new Error('the plugin did not start a server');
  started.push(server);
  if (!server.listening) await once(server, 'listening');
  return server;
}

const baseEnv = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ PORT: '0', HOST: '127.0.0.1', ...extra });

describe('startServer', () => {
  describe('a bad authentication config', () => {
    it('writes one error that names the variables, exits non-zero, and never listens', () => {
      const exit = vi.fn();
      const server = startServer(baseEnv({}), exit);

      expect(server).toBeUndefined();
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);

      const errors = consoleCalls.filter((call) => call.method === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].line).toContain('AGENTIC_TOOLS_SERVER_TOKEN');
      expect(errors[0].line).toContain('AGENTIC_TOOLS_WORKER_TOKEN');
      // No "listening" line: the server was never created.
      expect(allLines()).not.toMatch(/listening/i);
    });

    it('does the same for one missing token, and does not copy the other one into the error', () => {
      const worker = newToken();
      const exit = vi.fn();
      expect(startServer(baseEnv({ AGENTIC_TOOLS_WORKER_TOKEN: worker }), exit)).toBeUndefined();
      expect(exit).toHaveBeenCalledWith(1);
      expect(holds(allLines(), worker)).toBe(false);
    });

    it('does the same for two equal tokens', () => {
      const same = newToken();
      const exit = vi.fn();
      expect(startServer(baseEnv({ AGENTIC_TOOLS_SERVER_TOKEN: same, AGENTIC_TOOLS_WORKER_TOKEN: same }), exit)).toBeUndefined();
      expect(exit).toHaveBeenCalledWith(1);
      expect(holds(allLines(), same)).toBe(false);
    });

    it('does the same for a short token and for a token with an inner space, copying neither', () => {
      const marker = randomBytes(6).toString('hex');
      for (const bad of ['short', `${'A'.repeat(20)}${marker} ${'B'.repeat(20)}`]) {
        const exit = vi.fn();
        const env = baseEnv({ AGENTIC_TOOLS_SERVER_TOKEN: bad, AGENTIC_TOOLS_WORKER_TOKEN: newToken() });
        expect(startServer(env, exit)).toBeUndefined();
        expect(exit).toHaveBeenCalledWith(1);
      }
      expect(holds(allLines(), marker)).toBe(false);
    });
  });

  describe('a valid authentication config', () => {
    it('listens, enforces authentication, and logs the mode without a token', async () => {
      const server = newToken();
      const worker = newToken();
      const exit = vi.fn();
      const instance = await listening(startServer(baseEnv({ AGENTIC_TOOLS_SERVER_TOKEN: server, AGENTIC_TOOLS_WORKER_TOKEN: worker }), exit));
      expect(exit).not.toHaveBeenCalled();

      const base = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
      expect((await fetch(`${base}/health`)).status).toBe(200);
      const refused = await fetch(`${base}/execute`, { method: 'POST', body: JSON.stringify({ hook: 'describe' }), headers: { 'Content-Type': 'application/json' } });
      expect(refused.status).toBe(401);
      const accepted = await fetch(`${base}/execute`, {
        method: 'POST',
        body: JSON.stringify({ hook: 'describe' }),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server}` },
      });
      expect(accepted.status).toBe(200);

      expect(allLines()).toMatch(/enforced/);
      expect(holds(allLines(), server)).toBe(false);
      expect(holds(allLines(), worker)).toBe(false);
    });

    // Audit finding A-002: the server startServer returns has the checkContinue listener registered. Without it Node answers
    // `100 Continue` before any handler runs and the client starts sending a body that the 401 will never read.
    describe('Expect: 100-continue on POST /execute', () => {
      const expectHead = (port: number, contentLength: number, authorization?: string): string[] => [
        'POST /execute HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Content-Type: application/json',
        `Content-Length: ${contentLength}`,
        'Expect: 100-continue',
        'Connection: close',
        ...(authorization === undefined ? [] : [`Authorization: ${authorization}`]),
      ];

      it('answers a caller without a valid token 401 and never sends 100 Continue, a huge Content-Length notwithstanding', async () => {
        const server = newToken();
        const instance = await listening(startServer(baseEnv({ AGENTIC_TOOLS_SERVER_TOKEN: server, AGENTIC_TOOLS_WORKER_TOKEN: newToken() }), vi.fn()));
        const port = (instance.address() as AddressInfo).port;

        for (const authorization of [undefined, `Bearer ${newToken()}`]) {
          const exchange = await rawExchange(port, expectHead(port, 1024 * 1024 * 1024, authorization));
          expect(exchange.statuses).toEqual([401]);
          expect(exchange.raw.includes('100 Continue')).toBe(false);
          expect(exchange.head.toLowerCase()).toContain('www-authenticate: bearer');
          expect(exchange.head.toLowerCase()).toContain('connection: close');
          expect(exchange.body).toBe('{"error":"Unauthorized"}');
        }
        expect(holds(allLines(), server)).toBe(false);
      });

      it('invites the body of a caller with a valid token, and then answers as it does without the header', async () => {
        const server = newToken();
        const instance = await listening(startServer(baseEnv({ AGENTIC_TOOLS_SERVER_TOKEN: server, AGENTIC_TOOLS_WORKER_TOKEN: newToken() }), vi.fn()));
        const port = (instance.address() as AddressInfo).port;
        const payload = JSON.stringify({ hook: 'describe' });

        const exchange = await rawExchange(port, expectHead(port, Buffer.byteLength(payload), `Bearer ${server}`), { body: payload, afterContinue: true });
        expect(exchange.statuses).toEqual([100, 200]);
        expect(JSON.parse(exchange.body)).toMatchObject({ name: 'agentic-tools' });
      });
    });
  });

  describe('the opt-out', () => {
    it('listens without authentication and writes a warning that says authentication is disabled', async () => {
      const exit = vi.fn();
      const instance = await listening(startServer(baseEnv({ AGENTIC_TOOLS_AUTH_DISABLED: 'true' }), exit));
      expect(exit).not.toHaveBeenCalled();

      const warnings = consoleCalls.filter((call) => call.method === 'warn');
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      expect(warnings.map((call) => call.line).join('\n')).toMatch(/disabled/i);
      expect(warnings.map((call) => call.line).join('\n')).toContain('AGENTIC_TOOLS_AUTH_DISABLED');

      const base = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
      const reply = await fetch(`${base}/execute`, { method: 'POST', body: JSON.stringify({ hook: 'describe' }), headers: { 'Content-Type': 'application/json' } });
      expect(reply.status).toBe(200);
    });

    it('invites the body of a caller with no token as well, because it serves every caller', async () => {
      const instance = await listening(startServer(baseEnv({ AGENTIC_TOOLS_AUTH_DISABLED: 'true' }), vi.fn()));
      const port = (instance.address() as AddressInfo).port;
      const payload = JSON.stringify({ hook: 'describe' });
      const exchange = await rawExchange(
        port,
        [
          'POST /execute HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(payload)}`,
          'Expect: 100-continue',
          'Connection: close',
        ],
        { body: payload, afterContinue: true }
      );
      expect(exchange.statuses).toEqual([100, 200]);
    });

    it('does not write the token of a release that sets both the opt-out and tokens', async () => {
      const server = newToken();
      const worker = newToken();
      await listening(
        startServer(baseEnv({ AGENTIC_TOOLS_AUTH_DISABLED: 'true', AGENTIC_TOOLS_SERVER_TOKEN: server, AGENTIC_TOOLS_WORKER_TOKEN: worker }), vi.fn())
      );
      expect(holds(allLines(), server)).toBe(false);
      expect(holds(allLines(), worker)).toBe(false);
    });
  });
});
