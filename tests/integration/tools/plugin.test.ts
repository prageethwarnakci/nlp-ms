/**
 * Integration Test: Plugin System (PRD #343)
 *
 * Verifies the Helm chart creates plugin resources correctly.
 * HTTP/functionality testing is done in M4b/M5 when MCP tools use plugins.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

interface PluginConfig {
  name: string;
  url: string;
}

/**
 * Run a Node script inside the agentic-tools plugin pod (its image has `node`) and parse the JSON it prints. The
 * script is base64-encoded so no quote in it has to survive the host shell.
 */
async function runScriptInPluginPod<T>(integrationTest: IntegrationTest, script: string, caller: string): Promise<T> {
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const output = await integrationTest.kubectl(
    `exec -n nlp-ms deploy/nlp-ms-agentic-tools -- node -e "eval(Buffer.from('${encoded}', 'base64').toString('utf8'))"`
  );
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error(`${caller}: kubectl exec produced no output -- see test-base.ts#kubectl()`);
  }
  return JSON.parse(trimmed) as T;
}

/** What the in-pod script reports about one kubectl_exec_command call with a manifest on stdin. */
interface KubectlStdinSummary {
  invoked: boolean;
  toolSucceeded: boolean;
  error: string | null;
  kind: string | null;
  name: string | null;
  textIsUnchanged: boolean;
  eurosInOutput: number;
  replacementCharacters: number;
}

/**
 * Issue #355: invoke the agentic-tools plugin's kubectl_exec_command with `stdin`, which runs kubectl through
 * executeKubectl's spawn branch, and summarize the answer inside the plugin pod.
 *
 * The plugin Service is ClusterIP-only, so, as manage-knowledge.test.ts does for Qdrant, this execs into the
 * plugin's own pod (its image has `node`) and POSTs to its /execute endpoint on localhost. The manifest is a
 * ConfigMap whose `data.text` is `euros` € characters; the script compares the output with it there and prints only a
 * summary, so the host never handles the large output. The script is base64-encoded so no quote in it has to survive
 * the host shell.
 */
async function kubectlWithStdinInPluginPod(
  integrationTest: IntegrationTest,
  manifest: { kind: string; name: string; euros: number },
  kubectlArgs: string[]
): Promise<KubectlStdinSummary> {
  const script = `
    const text = '€'.repeat(${manifest.euros});
    const stdin = JSON.stringify({
      apiVersion: 'v1',
      kind: ${JSON.stringify(manifest.kind)},
      metadata: { name: ${JSON.stringify(manifest.name)} },
      data: { text },
    });
    fetch('http://127.0.0.1:' + (process.env.PORT || '8080') + '/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hook: 'invoke',
        sessionId: 'integration-355',
        payload: { tool: 'kubectl_exec_command', args: { args: ${JSON.stringify(kubectlArgs)}, stdin }, state: {} },
      }),
    })
      .then((r) => r.json())
      .then((r) => {
        const result = r.result || {};
        const output = result.data || '';
        let parsed = {};
        try { parsed = JSON.parse(output); } catch {}
        const seen = output + (result.error || '');
        process.stdout.write(JSON.stringify({
          invoked: r.success === true,
          toolSucceeded: result.success === true,
          error: result.error || null,
          kind: parsed.kind || null,
          name: (parsed.metadata && parsed.metadata.name) || null,
          textIsUnchanged: Boolean(parsed.data) && parsed.data.text === text,
          eurosInOutput: output.split('€').length - 1,
          replacementCharacters: seen.split('\\uFFFD').length - 1,
        }));
      });
  `;
  return runScriptInPluginPod(integrationTest, script, 'kubectlWithStdinInPluginPod');
}

/** What the in-pod script reports about the plugin's vector_search on a scratch collection of the real Qdrant. */
interface SearchCase {
  success: boolean;
  error: string | null;
  labels: string[];
  matchesLegacy: boolean;
  legacyLabels: string[];
}
interface QueryApiSearchSummary {
  setup: string[];
  cases: Record<'defaults' | 'threshold' | 'limit' | 'filter' | 'noneAbove', SearchCase>;
  negative: Record<'missingCollection' | 'wrongDimension', { success: boolean; error: string | null }>;
  cleanup: string | null;
  fatal?: string;
}

/**
 * Issue #379: the plugin's `search` moved from the client's removed `search` call to the Query API
 * (`POST /collections/{name}/points/query`). Inside the plugin pod, as kubectlWithStdinInPluginPod does, this
 * creates a scratch collection through the plugin's own tools (collection_initialize, vector_store: four 4-d points
 * A, B, C, D), then runs vector_search with the defaults, a threshold, a limit, a payload filter and a threshold no
 * point reaches, and runs the same search against Qdrant's legacy `POST /collections/{name}/points/search`, the
 * endpoint the plugin used before. `matchesLegacy` is true when ids, scores and payloads are identical. It also
 * searches a missing collection and with a wrong-size vector, then deletes the collection through Qdrant's REST API.
 */
async function queryApiSearchInPluginPod(integrationTest: IntegrationTest, collection: string): Promise<QueryApiSearchSummary> {
  const script = `
    const COLLECTION = ${JSON.stringify(collection)};
    const plugin = 'http://127.0.0.1:' + (process.env.PORT || '8080') + '/execute';
    const qdrant = process.env.QDRANT_URL;
    const json = { 'Content-Type': 'application/json' };
    const ids = {
      A: '00000000-0000-4000-8000-000000000a79',
      B: '00000000-0000-4000-8000-000000000b79',
      C: '00000000-0000-4000-8000-000000000c79',
      D: '00000000-0000-4000-8000-000000000d79',
    };
    const points = [
      { id: ids.A, embedding: [1, 0, 0, 0], payload: { kind: 'x', label: 'A' } },
      { id: ids.B, embedding: [0.9, 0.1, 0, 0], payload: { kind: 'y', label: 'B' } },
      { id: ids.C, embedding: [0, 1, 0, 0], payload: { kind: 'x', label: 'C' } },
      { id: ids.D, embedding: [0.7, 0.7, 0, 0], payload: { kind: 'y', label: 'D' } },
    ];
    const q = [1, 0, 0, 0];

    async function tool(name, args) {
      const r = await fetch(plugin, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ hook: 'invoke', sessionId: 'integration-379', payload: { tool: name, args, state: {} } }),
      });
      const body = await r.json();
      const result = body.result || {};
      return { success: result.success === true, data: result.data, error: result.error || null };
    }

    // The REST endpoint the plugin's search used before the move to the Query API (client 1.18 called it).
    async function legacySearch(body) {
      const r = await fetch(qdrant + '/collections/' + COLLECTION + '/points/search', {
        method: 'POST',
        headers: json,
        body: JSON.stringify(Object.assign({ vector: q, with_payload: true }, body)),
      });
      const parsed = await r.json();
      if (!r.ok) throw new Error('legacy search HTTP ' + r.status + ': ' + JSON.stringify(parsed));
      return parsed.result.map((p) => ({ id: String(p.id), score: p.score, payload: p.payload || {} }));
    }

    async function compare(args, legacyBody) {
      const got = await tool('vector_search', Object.assign({ collection: COLLECTION, embedding: q }, args));
      const legacy = await legacySearch(legacyBody);
      const data = Array.isArray(got.data) ? got.data : [];
      return {
        success: got.success,
        error: got.error,
        labels: data.map((p) => p.payload && p.payload.label),
        matchesLegacy: JSON.stringify(data) === JSON.stringify(legacy),
        legacyLabels: legacy.map((p) => p.payload && p.payload.label),
      };
    }

    async function main() {
      const summary = { setup: [], cases: {}, negative: {}, cleanup: null };
      try {
        const init = await tool('collection_initialize', { collection: COLLECTION, vectorSize: 4, createTextIndex: false });
        summary.setup.push(init.success ? 'initialized' : 'initialize failed: ' + init.error);
        for (const p of points) {
          const stored = await tool('vector_store', { collection: COLLECTION, id: p.id, embedding: p.embedding, payload: p.payload });
          summary.setup.push(stored.success ? 'stored ' + p.payload.label : 'store failed: ' + stored.error);
        }
        const y = { must: [{ key: 'kind', match: { value: 'y' } }] };
        summary.cases.defaults = await compare({}, { limit: 10, score_threshold: 0.5 });
        summary.cases.threshold = await compare({ limit: 10, scoreThreshold: 0.9 }, { limit: 10, score_threshold: 0.9 });
        summary.cases.limit = await compare({ limit: 2, scoreThreshold: 0.1 }, { limit: 2, score_threshold: 0.1 });
        summary.cases.filter = await compare({ limit: 10, scoreThreshold: 0.1, filter: y }, { limit: 10, score_threshold: 0.1, filter: y });
        summary.cases.noneAbove = await compare({ limit: 10, scoreThreshold: 1.5 }, { limit: 10, score_threshold: 1.5 });
        const missing = await tool('vector_search', { collection: COLLECTION + '-missing', embedding: q });
        summary.negative.missingCollection = { success: missing.success, error: missing.error };
        const wrongSize = await tool('vector_search', { collection: COLLECTION, embedding: [1, 0] });
        summary.negative.wrongDimension = { success: wrongSize.success, error: wrongSize.error };
      } catch (error) {
        summary.fatal = String(error && error.stack ? error.stack : error);
      } finally {
        const r = await fetch(qdrant + '/collections/' + COLLECTION, { method: 'DELETE' }).catch((e) => ({ ok: false, status: String(e) }));
        summary.cleanup = r.ok ? 'deleted' : 'delete failed: ' + r.status;
      }
      process.stdout.write(JSON.stringify(summary));
    }

    main();
  `;
  return runScriptInPluginPod(integrationTest, script, 'queryApiSearchInPluginPod');
}

describe.concurrent('Plugin System Integration (PRD #343)', () => {
  const integrationTest = new IntegrationTest();
  let plugins: PluginConfig[] = [];

  beforeAll(async () => {
    // Discover configured plugins from ConfigMap
    const configMapData = await integrationTest.kubectl(
      'get configmap nlp-ms-plugins -n nlp-ms -o jsonpath="{.data.plugins\\.json}"'
    );

    if (configMapData && configMapData.trim() !== '""') {
      const jsonStr = configMapData.trim().replace(/^"|"$/g, '');
      plugins = JSON.parse(jsonStr);
    }
  });

  test('should have plugins ConfigMap with correct content', async () => {
    expect(plugins.length).toBeGreaterThan(0);

    // Verify each plugin has required fields
    for (const plugin of plugins) {
      expect(plugin.name).toBeDefined();
      expect(plugin.url).toMatch(/^http:\/\//);
    }
  });

  test('should have all configured plugin Deployments ready', async () => {
    for (const plugin of plugins) {
      const deploymentName = `nlp-ms-${plugin.name}`;

      const replicas = await integrationTest.kubectl(
        `get deployment ${deploymentName} -n nlp-ms -o jsonpath="{.status.availableReplicas}"`
      );

      expect(
        parseInt(replicas.trim(), 10),
        `Plugin ${plugin.name} deployment should be ready`
      ).toBeGreaterThanOrEqual(1);
    }
  });

  test('should have all configured plugin Services', async () => {
    for (const plugin of plugins) {
      const serviceName = `nlp-ms-${plugin.name}`;

      const servicePort = await integrationTest.kubectl(
        `get service ${serviceName} -n nlp-ms -o jsonpath="{.spec.ports[0].port}"`
      );

      expect(
        parseInt(servicePort.trim(), 10),
        `Plugin ${plugin.name} service should exist`
      ).toBeGreaterThan(0);
    }
  });

  test('should have MCP server with plugins ConfigMap mounted', async () => {
    const volumeMount = await integrationTest.kubectl(
      'get deployment nlp-ms -n nlp-ms -o jsonpath="{.spec.template.spec.containers[0].volumeMounts[?(@.name==\'plugins-config\')].mountPath}"'
    );

    expect(volumeMount.trim()).toBe('/etc/nlp-ms');
  });

  test('kubectl with stdin reads large non-ASCII output whole, though its chunks split characters (#355)', async () => {
    // About 900 KB of three-byte € on kubectl's stdout: the pipe hands it over in many chunks, and most chunk
    // boundaries fall inside a €. A client-side dry run prints the object back without changing the cluster.
    const summary = await kubectlWithStdinInPluginPod(
      integrationTest,
      { kind: 'ConfigMap', name: 'cm-355-utf8-chunks', euros: 300_000 },
      ['create', '-f', '-', '--dry-run=client', '--validate=false', '-o', 'json']
    );

    expect(summary).toMatchObject({
      invoked: true,
      toolSucceeded: true,
      error: null,
      kind: 'ConfigMap',
      name: 'cm-355-utf8-chunks',
      textIsUnchanged: true,
      eurosInOutput: 300_000,
      replacementCharacters: 0,
    });
  }, 120000);

  test('kubectl with stdin that fails still fails, and its error keeps non-ASCII text (#355)', async () => {
    const summary = await kubectlWithStdinInPluginPod(
      integrationTest,
      { kind: 'Kïnd355', name: 'cm-355-unknown-kind', euros: 10 },
      ['create', '-f', '-', '--dry-run=client', '--validate=false', '-o', 'json']
    );

    expect(summary).toMatchObject({
      invoked: true,
      toolSucceeded: false,
      error: expect.stringMatching(/^kubectl command failed: .*no matches for kind "Kïnd355"/s),
      kind: null,
      textIsUnchanged: false,
      eurosInOutput: 0,
      replacementCharacters: 0,
    });
  }, 120000);

  test('vector_search through the Query API returns what Qdrant\'s legacy search endpoint returns (#379)', async () => {
    // Points (cosine to the query [1,0,0,0]): A 1.0 (kind x), B 0.99 (y), D 0.71 (y), C 0 (x).
    const summary = await queryApiSearchInPluginPod(integrationTest, `itest-379-query-api-${Date.now()}`);

    expect(summary).toMatchObject({
      setup: ['initialized', 'stored A', 'stored B', 'stored C', 'stored D'],
      cases: {
        defaults: { success: true, error: null, labels: ['A', 'B', 'D'], matchesLegacy: true },
        threshold: { success: true, error: null, labels: ['A', 'B'], matchesLegacy: true },
        limit: { success: true, error: null, labels: ['A', 'B'], matchesLegacy: true },
        filter: { success: true, error: null, labels: ['B', 'D'], matchesLegacy: true },
        noneAbove: { success: true, error: null, labels: [], matchesLegacy: true },
      },
      negative: {
        missingCollection: { success: false, error: 'Not Found' },
        wrongDimension: { success: false, error: 'Bad Request' },
      },
      cleanup: 'deleted',
    });
  }, 120000);
});
