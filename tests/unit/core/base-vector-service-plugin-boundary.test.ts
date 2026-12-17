/**
 * Unit Tests (boundary level): BaseVectorService.healthCheck() against the REAL
 * PluginClient and plugin registry, with an in-process stub plugin.
 *
 * OpenSpec change log-vector-health-check-failure, design D4. The cluster
 * integration suite cannot make the plugin or Qdrant fail on demand, so this
 * file is the deterministic integration-level evidence: the real error texts a
 * failing plugin produces travel through the real PluginManager, PluginClient
 * and invokePlugin into the real healthCheck(), and what reaches the log is
 * asserted.
 *
 * What is real: PluginManager (discovery over the describe hook, routing),
 * PluginClient (HTTP, error funnel), the plugin registry, BaseVectorService.
 * What is stubbed: the plugin itself, a `node:http` server on 127.0.0.1 with an
 * ephemeral port that answers the describe hook and the invoke hook. No
 * Qdrant, no cluster, no embedding key.
 *
 * The contract pinned in both directions:
 * - the logged message is a bounded (at most 200 characters in total, marker
 *   included), single-line, best-effort-redacted excerpt of the error text;
 * - an ordinary response body such as `Qdrant collection is unavailable` IS in
 *   the log (it is the diagnostic), a credential-shaped value is NOT.
 *
 * Every secret in this file is a fake.
 */

import {
  describe,
  test,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BaseVectorService,
  resetHealthCheckWarnDedupe,
} from '../../../src/core/base-vector-service';
import { ConsoleLogger, type Logger } from '../../../src/core/error-handling';
import { PluginManager } from '../../../src/core/plugin-manager';
import {
  initializePluginRegistry,
  resetPluginRegistry,
} from '../../../src/core/plugin-registry';
import type { DescribeResponse } from '../../../src/core/plugin-types';
import { createEmbeddingStub } from './_helpers/vector-plugin-stub';

const SECRET = 'fake-secret-value-123';
const MARKER = '...(truncated)';
const WARN_MESSAGE = 'Vector DB health check failed';

const DESCRIBE_RESPONSE: DescribeResponse = {
  name: 'agentic-tools',
  version: '0.0.0-boundary-test',
  tools: [
    {
      name: 'collection_stats',
      type: 'agentic',
      description: 'Collection statistics',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
};

/** Minimal concrete subclass: only healthCheck() is exercised. */
class HealthProbe extends BaseVectorService<Record<string, never>> {
  protected createSearchText(): string {
    return '';
  }
  protected extractId(): string {
    return '';
  }
  protected createPayload(): Record<string, unknown> {
    return {};
  }
  protected payloadToData(): Record<string, never> {
    return {};
  }
}

type InvokeBehavior = (req: IncomingMessage, res: ServerResponse) => void;

interface InvokeCall {
  tool: string;
  args: Record<string, unknown>;
}

interface ExecuteRequest {
  hook?: string;
  payload?: InvokeCall;
}

const respondJson =
  (status: number, body: unknown): InvokeBehavior =>
  (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

const respondText =
  (status: number, body: string): InvokeBehavior =>
  (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(body);
  };

/** The stub drops the TCP connection instead of answering. */
const destroySocket: InvokeBehavior = req => {
  req.socket.destroy();
};

function readExecuteRequest(req: IncomingMessage): Promise<ExecuteRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', reject);
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
  });
}

describe('BaseVectorService.healthCheck against a real PluginClient and an in-process stub plugin', () => {
  let server: Server;
  let baseUrl: string;
  let invokeBehavior: InvokeBehavior;
  let invokeCalls: InvokeCall[];
  let warn: ReturnType<typeof spyOnWarn>;

  function spyOnWarn() {
    return vi
      .spyOn(ConsoleLogger.prototype, 'warn')
      .mockImplementation(() => undefined);
  }

  function silentLogger(): Logger {
    return {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };
  }

  /** A fresh service on a fresh instance, as the version tool builds one per request. */
  function newService(): HealthProbe {
    return new HealthProbe('things', createEmbeddingStub().embeddingService);
  }

  function loggedContext(call = 0): Record<string, unknown> {
    const context = warn.mock.calls[call]?.[1];
    if (!context) throw new Error(`WARN call ${call} carried no context`);
    return context;
  }

  /**
   * What a single-WARN failure must satisfy whatever its source. The key set
   * of the context is exact, so the raw error cannot be logged under an extra
   * key (JSON.stringify of an Error omits its message, so a text search of the
   * logged arguments would not see it). `errorCode` is excluded from the check
   * where it depends on the Node and undici version.
   */
  function expectOneBoundedSingleLineWarn(
    options: { errorCodeUnpinned?: boolean } = {}
  ): string {
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(WARN_MESSAGE);
    expect(
      Object.keys(loggedContext())
        .filter(key => !(options.errorCodeUnpinned && key === 'errorCode'))
        .sort()
    ).toEqual(['collection', 'errorName', 'message']);
    expect(loggedContext().collection).toBe('things');
    const message = loggedContext().message;
    expect(typeof message).toBe('string');
    expect(message as string).not.toMatch(/[\r\n\t]/);
    expect((message as string).length).toBeLessThanOrEqual(200);
    return message as string;
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      readExecuteRequest(req)
        .then(request => {
          if (request.hook === 'describe') {
            respondJson(200, DESCRIBE_RESPONSE)(req, res);
            return;
          }
          invokeCalls.push({
            tool: request.payload?.tool ?? '',
            args: request.payload?.args ?? {},
          });
          invokeBehavior(req, res);
        })
        .catch(() => respondText(400, 'unreadable request')(req, res));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    );
  });

  beforeEach(async () => {
    invokeCalls = [];
    invokeBehavior = respondText(500, 'no behaviour configured for this case');

    // The real PluginManager discovers the stub over the describe hook, then
    // the real registry routes collection_stats to it through a real PluginClient.
    const manager = new PluginManager(silentLogger());
    await manager.discoverPlugins([
      { name: 'agentic-tools', url: baseUrl, required: true, timeout: 2000 },
    ]);
    expect(manager.getDiscoveredPluginNames()).toEqual(['agentic-tools']);
    expect(manager.isPluginTool('collection_stats')).toBe(true);
    initializePluginRegistry(manager);

    warn = spyOnWarn();
  });

  afterEach(() => {
    warn.mockRestore();
    resetPluginRegistry();
  });

  describe('control: the stub plugin harness', () => {
    test('a healthy answer reaches the stub once, resolves true and logs nothing', async () => {
      invokeBehavior = respondJson(200, {
        sessionId: 's1',
        success: true,
        result: { success: true, data: { exists: true, pointsCount: 0 } },
        state: {},
      });

      await expect(newService().healthCheck()).resolves.toBe(true);

      expect(invokeCalls).toEqual([
        { tool: 'collection_stats', args: { collection: 'things' } },
      ]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('a failing plugin: the real error text is logged as a bounded, redacted excerpt', () => {
    beforeEach(() => {
      resetHealthCheckWarnDedupe();
    });

    test.each([
      {
        label: 'a benign body (the permitted excerpt is in the log)',
        body: 'Qdrant collection is unavailable',
        expectedMessage: 'Plugin returned HTTP 500: Qdrant collection is unavailable',
        expectedExcerpt: 'Qdrant collection is unavailable',
        truncated: false,
      },
      {
        label:
          'a multi-line body with a token and 5,000 characters of padding (secret absent, line bounded)',
        body: `collection stats failed\ntoken=${SECRET}\nupstream detail follows\n${'p'.repeat(5000)}`,
        expectedMessage: undefined,
        expectedExcerpt: 'collection stats failed token=***',
        truncated: true,
      },
    ])(
      'HTTP 500 with $label',
      async ({ body, expectedMessage, expectedExcerpt, truncated }) => {
        invokeBehavior = respondText(500, body);

        await expect(newService().healthCheck()).resolves.toBe(false);

        // The failure came from the stub's 500 on the invoke hook, not from a
        // broken harness.
        expect(invokeCalls).toEqual([
          { tool: 'collection_stats', args: { collection: 'things' } },
        ]);
        const message = expectOneBoundedSingleLineWarn();
        expect(loggedContext().errorName).toBe('PluginClientError');
        expect(message).toContain('HTTP 500');
        expect(message).toContain(expectedExcerpt);
        expect(message.endsWith(MARKER)).toBe(truncated);
        if (expectedMessage !== undefined) {
          expect(message).toBe(expectedMessage);
        }
        // Not in the message and not anywhere else in the logged arguments.
        expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
      }
    );

    test('a tool-level error with an api-key: false, one WARN, secret absent, line bounded', async () => {
      invokeBehavior = respondJson(200, {
        sessionId: 's1',
        success: true,
        result: {
          success: false,
          error: `collection error while reading stats\n\tapi-key=${SECRET}\n${'q'.repeat(1000)}`,
        },
        state: {},
      });

      await expect(newService().healthCheck()).resolves.toBe(false);

      expect(invokeCalls).toEqual([
        { tool: 'collection_stats', args: { collection: 'things' } },
      ]);
      const message = expectOneBoundedSingleLineWarn();
      expect(loggedContext().errorName).toBe('Error');
      expect(message).toContain('collection error while reading stats api-key=***');
      expect(message.endsWith(MARKER)).toBe(true);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    });

    test('the stub destroys the socket: false, one WARN with an errorName and the bounded transport message', async () => {
      invokeBehavior = destroySocket;

      await expect(newService().healthCheck()).resolves.toBe(false);

      expect(invokeCalls).toEqual([
        { tool: 'collection_stats', args: { collection: 'things' } },
      ]);
      // errorCode (UND_ERR_SOCKET on current Node) is not pinned: it depends
      // on the Node and undici version.
      const message = expectOneBoundedSingleLineWarn({
        errorCodeUnpinned: true,
      });
      expect(loggedContext().errorName).toBe('PluginClientError');
      expect(message).toContain('Failed to communicate with plugin');
    });
  });
});
