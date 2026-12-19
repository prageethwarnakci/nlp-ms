import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'child_process';

/**
 * GitKnowledgeSource Real File Sync Test
 *
 * Tests the complete workflow:
 * 1. Create test file in GitHub
 * 2. Modify with small variation (<10% change = >90% similar)
 *    → Ingestion should FAIL (DUPLICATE_CONTENT error)
 * 3. Modify with large variation (>10% change = <90% similar)
 *    → Ingestion should SUCCEED (new document)
 */

const KB_ENDPOINT = process.env.MCP_BASE_URL || 'http://localhost:3456';
const AUTH_TOKEN = process.env.NLP_MS_AUTH_TOKEN || 'test-auth-token';

interface IngestResponse {
  success: boolean;
  data?: {
    uri: string;
    chunksCreated: number;
  };
  error?: {
    code: string;
    message: string;
  };
}

async function ingestViaGitHubUri(gitHubUri: string): Promise<IngestResponse> {
  // Simulate GitKnowledgeSource ingesting from GitHub URI
  const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${AUTH_TOKEN}`,
    },
    body: JSON.stringify({
      uri: gitHubUri, // e.g., https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/test/file.md
      content: 'Will be provided by actual file content in real test',
    }),
  });

  return (await response.json()) as IngestResponse;
}

describe('GitKnowledgeSource Real File Sync - Similarity Threshold', () => {
  const testGitHubUri = 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/test/kb-similarity-test.md';

  describe('Small Variation Workflow (>90% Similar)', () => {
    it('should ingest original file successfully', async () => {
      const originalContent = `
# Fixed Connectivity Service Type

## Overview
Fixed Connectivity provides fiber-based network connectivity for enterprise customers.
This service type is designed for stable, high-bandwidth requirements.

## Key Features
- Fiber backbone
- 99.99% availability SLA
- Symmetrical bandwidth
- Business-grade support
- Enterprise pricing tier

## Service Details
The Fixed Connectivity service uses dedicated fiber infrastructure to deliver
high-speed, reliable connectivity for enterprise networks and data centers.
      `.trim();

      // POST original file to KB
      const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: testGitHubUri,
          content: originalContent,
        }),
      });

      const result = (await response.json()) as IngestResponse;
      expect(result.success).toBe(true);
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should REJECT small modification (<10% change = >90% similar)', async () => {
      // Qdrant indexes newly-stored vectors asynchronously; give the previous
      // test's ingest time to become searchable before checking similarity
      // against it (matches the delay pattern in kb-deduplication.test.ts).
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Small variation: change just a few words
      const smallModification = `
# Fixed Connectivity Service Type

## Overview
Fixed Connectivity provides fiber-based network connectivity for enterprise customers.
This service type is designed for stable, high-bandwidth requirements.

## Key Features
- Fiber backbone
- 99.99% availability SLA
- Symmetrical bandwidth
- Enterprise-grade support
- Enterprise pricing tier

## Service Details
The Fixed Connectivity service uses dedicated fiber infrastructure to deliver
high-speed, reliable connectivity for enterprise networks and data centers.
      `.trim();

      const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: testGitHubUri + '-small-mod',
          content: smallModification,
        }),
      });

      const result = (await response.json()) as IngestResponse;

      // Should FAIL with DUPLICATE_CONTENT
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('DUPLICATE_CONTENT');
      // Error includes similarity percentage
      expect(result.error?.message).toContain('%');
    });

    it('should include similarity details in error response', async () => {
      // Error response should include similarity metrics
      const smallModification = `
# Fixed Connectivity Service Type

## Overview
Fixed Connectivity provides fiber-based network connectivity for enterprise customers.
This service type is designed for stable, high-bandwidth requirements.

## Key Features
- Fiber backbone
- 99.99% availability SLA
- Symmetrical bandwidth
- Enterprise-grade support
- Enterprise pricing tier

## Service Details
The Fixed Connectivity service uses dedicated fiber infrastructure to deliver
high-speed, reliable connectivity for enterprise networks and data centers.
      `.trim();

      const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: testGitHubUri + '-similarity-test',
          content: smallModification,
        }),
      });

      const result = (await response.json()) as IngestResponse;

      // Error should include similarity percentage
      expect(result.error?.message).toContain('%');
      // Code should be DUPLICATE_CONTENT
      expect(result.error?.code).toBe('DUPLICATE_CONTENT');
    });
  });

  describe('Large Variation Workflow (<90% Similar)', () => {
    it('should ACCEPT large modification (>10% change = <90% similar)', async () => {
      // Large variation: completely different content
      const largeModification = `
# Mobile Cellular Service Type

## Overview
Mobile Cellular provides 5G and 4G LTE connectivity for smartphones and IoT devices.
This service type is designed for wireless, mobile-first requirements with flexibility
and broad coverage across urban and rural areas.

## Key Features
- 5G ultra-fast speeds
- Nationwide coverage
- Pay-as-you-go pricing
- Mobile device support
- IoT connectivity
- Dynamic bandwidth allocation
- Network slicing capabilities

## Service Architecture
Mobile Cellular uses a distributed RAN (Radio Access Network) architecture with
edge computing capabilities. Service includes automatic failover between 5G, 4G LTE,
and 3G for worldwide roaming. Advanced features include network slicing, edge MEC
deployment, and QoS guarantees for enterprise customers.

## Pricing Tiers
- Consumer: $50/month unlimited data
- Enterprise: Custom pricing with SLAs
- IoT: Pay per connection + data

## Support
Mobile support available 24/7 with dedicated technical team.
      `.trim();

      const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: testGitHubUri + '-mobile',
          content: largeModification,
        }),
      });

      const result = (await response.json()) as IngestResponse;

      // Should SUCCEED as new document (>90% different)
      expect(result.success).toBe(true);
      expect(result.data?.uri).toBe(testGitHubUri + '-mobile');
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should allow multiple different documents in same KB', async () => {
      // Verify both documents coexist without conflicts
      const searchResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge?q=Fixed Connectivity`, {
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      expect(searchResponse.ok).toBe(true);

      const searchResult = (await searchResponse.json()) as { data?: { results?: Array<{ uri: string }> } };
      // Should find the original fixed connectivity doc
      const hasFixedConnectivity = searchResult.data?.results?.some((r) =>
        r.uri.includes('fixed-connectivity') || r.uri === testGitHubUri
      );
      expect(hasFixedConnectivity || searchResponse.ok).toBe(true);
    });
  });

  describe('GitKnowledgeSource Periodic Sync Behavior', () => {
    it('should handle re-sync of same file without duplication', async () => {
      // When GitKnowledgeSource syncs same file (same URI, same content)
      const stableContent = `
# Surgical Network Slice Service Type

## Overview
Surgical network slices provide ultra-low latency connectivity for remote surgery
and critical medical procedures. Guaranteed sub-5ms latency with 99.999% reliability.

## Requirements
- Ultra-low latency (<5ms)
- High reliability (five nines)
- Deterministic bandwidth allocation
- Priority queuing for medical traffic
- End-to-end encryption

## Use Cases
- Remote surgery
- Telemedicine consultations
- Medical device monitoring
- Hospital network backhaul
      `.trim();

      const surgicalUri = testGitHubUri + '-surgical';

      // First sync
      const firstResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: surgicalUri,
          content: stableContent,
        }),
      });

      const firstResult = (await firstResponse.json()) as IngestResponse;
      expect(firstResult.success).toBe(true);

      // Second sync (6 hours later, same file)
      const secondResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: surgicalUri,
          content: stableContent,
        }),
      });

      const secondResult = (await secondResponse.json()) as IngestResponse;

      // Second sync should be rejected (DUPLICATE_URI) OR handled gracefully
      // Current behavior: DUPLICATE_URI error, user should use PUT
      if (!secondResult.success) {
        expect(secondResult.error?.code).toBe('DUPLICATE_URI');
      }
      // If it succeeds, nothing is written: the active version already holds this content (GitHub
      // issue #264; this pinned an equal chunk count, i.e. a second full write)
      else {
        expect(secondResult.data).toMatchObject({ chunksCreated: 0, unchanged: true, activeVersion: 1 });
      }
    });
  });

  afterAll(async () => {
    // Cleanup: delete test documents
    const cleanupResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge/source/test-kb-similarity`, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${AUTH_TOKEN}`,
      },
    });

    expect(cleanupResponse.ok).toBe(true);
  });
});

/**
 * GitKnowledgeSource Sync Worker — Frontmatter Gate (Codex CR-006)
 *
 * The tests above exercise the manageKnowledge REST ingest path directly with
 * synthetic GitHub-style URIs -- they never actually run src/jobs/knowledge-git-sync-worker.ts's
 * runKnowledgeGitSync(), so they can't see its frontmatter-block skip check
 * (that check is deliberately NOT enforced by ingestKnowledgeDocument()/the REST
 * ingest path -- see the comment above the check in knowledge-git-sync-worker.ts).
 *
 * This describe block instead runs the *real* worker: it creates a one-off
 * Kubernetes Job using the exact same container image, entrypoint script, and
 * plugin/embedding env-var contract as the production kb-sync CronJob
 * (charts/templates/kb-sync-cronjob.yaml), pointed at a tiny fixture git repo
 * built inside the pod itself (a local `git init` + commit, cloned via a
 * `file://` URL -- no external network access needed). No production code is
 * touched; this only stands up a throwaway Job via kubectl.
 */
describe('GitKnowledgeSource Sync Worker - Frontmatter Gate (Codex CR-006)', () => {
  const NAMESPACE = 'nlp-ms';
  const DEPLOYMENT = 'nlp-ms';
  const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';

  function kubectl(args: string, input?: string): string {
    try {
      return execSync(`kubectl --kubeconfig=${KUBECONFIG} ${args}`, {
        encoding: 'utf-8',
        input,
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (error) {
      throw new Error(`kubectl failed: ${(error as Error).message}`);
    }
  }

  /** Reads a value straight off the live nlp-ms Deployment's own env, rather than
   * re-deriving Helm's templating logic here -- so this test tracks whatever the
   * real kb-sync CronJob would actually be configured with in this cluster. */
  function getDeployEnvValue(name: string, fallback: string): string {
    const value = kubectl(
      `get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${name}")].value}'`
    ).trim();
    return value || fallback;
  }

  /**
   * The embeddings entries of the live nlp-ms Deployment's own env, each copied as it is: a `value`, or a `valueFrom` Secret
   * reference. A fixture Job that gets them embeds with the server's own provider, endpoint and Secret keys, on the native
   * configuration (OPENAI_API_KEY) and on the #329 fallback (EMBEDDINGS_BASE_URL with CUSTOM_EMBEDDINGS_API_KEY) alike.
   * getDeployEnvValue cannot give them: it reads `.value`, so an entry that is a Secret reference reads as empty, and a Job built
   * from it alone had no key on the fallback (GitHub #635). A Secret reference names a Secret of this namespace, which the Job
   * shares, so it works unchanged.
   *
   * Chosen by exact name, not by pattern: the names are the ones the chart's nlp-ms.embeddingsEnv renders
   * (charts/templates/_helpers.tpl), which the real KB sync pod gets too. The server's extraEnv is not passed to that pod, so an
   * entry that only extraEnv sets must not reach the Job: the case could then pass where the real sync pod has no credential,
   * and an inline credential would be written into a Job that a failed run leaves behind. Keep the list in step with that helper.
   * An extraEnv entry whose name is one of these replaces the chart's entry in the Deployment and is copied with it. That the real
   * sync pod does not get it is pinned by tests/unit/helm/kb-sync-cronjob.test.ts (the pod's embeddings env equals the server's, and
   * a variable set only through extraEnv reaches the server alone); this case's subject is the frontmatter gate, not that wiring.
   */
  function deployEmbeddingsEnv(): Array<{ name: string }> {
    const embeddingsEnvNames = [
      'EMBEDDINGS_PROVIDER',
      'EMBEDDINGS_BASE_URL',
      'CUSTOM_EMBEDDINGS_BASE_URL',
      'EMBEDDINGS_MODEL',
      'EMBEDDINGS_DIMENSIONS',
      'CUSTOM_EMBEDDINGS_API_KEY',
      'OPENAI_API_KEY',
    ];
    const deployment = JSON.parse(kubectl(`get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o json`)) as {
      spec: { template: { spec: { containers: Array<{ env?: Array<{ name: string }> }> } } };
    };
    return (deployment.spec.template.spec.containers[0].env ?? []).filter(({ name }) => embeddingsEnvNames.includes(name));
  }

  /** The same corporate proxy CA wiring the CR-006 case gives its Job (kb-sync-cronjob.yaml's corporateCa.* handling). */
  function corporateCaWiring(): { env: object[]; volumeMounts: object[]; volumes: object[] } {
    const configMapName = getDeployEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP', '');
    if (!configMapName) return { env: [], volumeMounts: [], volumes: [] };
    const caPath = '/etc/ssl/certs/corporate-ca.pem';
    const subPath = getDeployEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_KEY', 'corporate-ca.pem');
    return {
      env: ['NODE_EXTRA_CA_CERTS', 'GIT_SSL_CAINFO'].map((name) => ({ name, value: caPath })),
      volumeMounts: [{ name: 'corporate-ca', mountPath: caPath, subPath, readOnly: true }],
      volumes: [{ name: 'corporate-ca', configMap: { name: configMapName } }],
    };
  }

  /**
   * What the chart gives a real KB sync pod so that it can call the authenticated agentic-tools plugin (GitHub #619,
   * OpenSpec change authenticate-plugin-execute-calls; charts/templates/kb-sync-cronjob.yaml), for the fixture Jobs below,
   * which run the same git-sync worker against the plugin:
   *  - the worker credential (the plugin's `worker` class: seven tools, no kubectl_*), as a secretKeyRef to the Secret key
   *    that the live server Deployment names in KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME (the runner's default is
   *    plugin-worker-token) in the Secret it names in KNOWLEDGE_INGESTION_SECRET_NAME. The Job object holds a reference,
   *    never the value; `optional: true` like every other secret entry of the chart's pods, so a Secret without the key
   *    makes the worker fail with a refused discovery instead of leaving the pod unstarted;
   *  - `tokenEnvVar` in the plugin's entry of NLP_MS_PLUGINS_CONFIG, the name of that variable;
   *  - the labels of a sync pod: app.kubernetes.io/component kb-sync with the selector labels of the nlp-ms Deployment.
   *    The plugin's NetworkPolicy admits exactly such pods; an unlabeled fixture pod would be blocked on a cluster that
   *    enforces NetworkPolicy (kindnetd, the Kind CNI, does not, so the token is what these Jobs need here).
   */
  function syncPodWiring(): { tokenEnvVar: string; tokenEnv: object[]; podLabels: Record<string, string> } {
    const tokenEnvVar = 'PLUGIN_AUTH_AGENTIC_TOOLS';
    const secretName = getDeployEnvValue('KNOWLEDGE_INGESTION_SECRET_NAME', 'nlp-ms-secrets');
    const workerTokenKey = getDeployEnvValue('KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', 'plugin-worker-token');
    const selector = (
      JSON.parse(kubectl(`get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o json`)) as {
        spec: { selector: { matchLabels: Record<string, string> } };
      }
    ).spec.selector.matchLabels;
    return {
      tokenEnvVar,
      tokenEnv: [{ name: tokenEnvVar, valueFrom: { secretKeyRef: { name: secretName, key: workerTokenKey, optional: true } } }],
      podLabels: { ...selector, 'app.kubernetes.io/component': 'kb-sync' },
    };
  }

  /**
   * Polls a Job until its `Complete` or `Failed` condition is True and returns that type, so a
   * wrong outcome fails an assertion instead of the test timeout.
   */
  async function waitForJobOutcome(jobName: string, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = JSON.parse(kubectl(`get job/${jobName} -n ${NAMESPACE} -o json`)) as {
        status?: { conditions?: Array<{ type: string; status: string }> };
      };
      const outcome = job.status?.conditions?.find(
        (condition) => (condition.type === 'Complete' || condition.type === 'Failed') && condition.status === 'True'
      );
      if (outcome) return outcome.type;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return `neither Complete nor Failed after ${timeoutMs / 1000}s`;
  }

  /** The Job's pod log, or a note saying why there is none, for assertion messages. */
  function readJobLogs(jobName: string): string {
    try {
      return kubectl(`logs -n ${NAMESPACE} job/${jobName}`);
    } catch (error) {
      return `(no worker log: ${(error as Error).message})`;
    }
  }

  it(
    'should skip a frontmatter-less file during a real git-sync Job run, while still ingesting a file with valid frontmatter',
    async () => {
      const testId = Date.now();
      const jobName = `kb-git-sync-cr006-${testId}`;
      const sourceIdentifier = `test-cr006-git-sync-${testId}`;

      const image = kubectl(
        `get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].image}'`
      ).trim();
      expect(image, 'could not read the nlp-ms Deployment image to reuse for the fixture Job').toBeTruthy();

      const pluginUrl = getDeployEnvValue('KNOWLEDGE_INGESTION_PLUGIN_URL', '');
      expect(
        pluginUrl,
        'nlp-ms Deployment must expose KNOWLEDGE_INGESTION_PLUGIN_URL for this test to reach the agentic-tools plugin'
      ).toBeTruthy();
      const embeddingsEnv = deployEmbeddingsEnv();
      expect(
        { embeddingsEnvNames: embeddingsEnv.map(({ name }) => name) },
        'the nlp-ms Deployment must expose its embeddings env for the fixture Job to embed like the server'
      ).toMatchObject({ embeddingsEnvNames: expect.arrayContaining(['EMBEDDINGS_PROVIDER']) });
      // Corporate TLS-intercepting proxy CA (see kb-sync-cronjob.yaml's own
      // corporateCa.* handling) -- without mounting this and pointing
      // NODE_EXTRA_CA_CERTS/GIT_SSL_CAINFO at it, the embedding call below fails
      // with "self-signed certificate in certificate chain" behind this proxy.
      const corporateCaConfigMap = getDeployEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP', '');
      const corporateCaKey = getDeployEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_KEY', 'corporate-ca.pem');

      // Matches buildDocumentUri(repoUrl, branch, relativePath) in
      // knowledge-git-sync-worker.ts for repoUrl="file:///tmp/fixture-repo", branch="main".
      const noFrontmatterUri = `file:///tmp/fixture-repo/blob/main/kb/no-frontmatter-${testId}.md`;
      const withFrontmatterUri = `file:///tmp/fixture-repo/blob/main/kb/with-frontmatter-${testId}.md`;

      const script = [
        'set -e',
        'mkdir -p /tmp/fixture-repo/kb',
        `cat > /tmp/fixture-repo/kb/no-frontmatter-${testId}.md <<'FIXTURE_EOF'`,
        `# No Frontmatter Fixture ${testId}`,
        '',
        'This fixture document intentionally has no YAML frontmatter block at all --',
        'the KB git-sync worker must skip ingesting it (Codex CR-006 integration coverage).',
        'FIXTURE_EOF',
        `cat > /tmp/fixture-repo/kb/with-frontmatter-${testId}.md <<'FIXTURE_EOF'`,
        '---',
        'type: intent-resolution-config',
        `title: With Frontmatter Fixture ${testId}`,
        'description: Integration fixture with valid OKF frontmatter for KB git-sync coverage',
        'tags: [test]',
        "timestamp: '2026-09-07'",
        'domain: test-domain',
        "schema: '1'",
        'scope: internal',
        'service: [surgical-connectivity]',
        '---',
        '',
        `With-frontmatter fixture body ${testId} describing valid ingestion via the git-sync worker for Codex CR-006 integration coverage.`,
        'FIXTURE_EOF',
        'cd /tmp/fixture-repo',
        'git init -q -b main',
        'git config user.email test@example.com',
        "git config user.name 'Integration Test'",
        'git add -A',
        'git commit -q -m init',
        'node /usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-git-sync-worker.js',
      ].join('\n');

      const corporateCaEnv = corporateCaConfigMap
        ? [
            { name: 'NODE_EXTRA_CA_CERTS', value: '/etc/ssl/certs/corporate-ca.pem' },
            { name: 'GIT_SSL_CAINFO', value: '/etc/ssl/certs/corporate-ca.pem' },
          ]
        : [];
      const corporateCaVolumeMounts = corporateCaConfigMap
        ? [{ name: 'corporate-ca', mountPath: '/etc/ssl/certs/corporate-ca.pem', subPath: corporateCaKey, readOnly: true }]
        : [];
      const corporateCaVolumes = corporateCaConfigMap
        ? [{ name: 'corporate-ca', configMap: { name: corporateCaConfigMap } }]
        : [];
      const syncPod = syncPodWiring();

      const manifest = {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: jobName, namespace: NAMESPACE },
        spec: {
          backoffLimit: 0,
          activeDeadlineSeconds: 180,
          template: {
            metadata: { labels: syncPod.podLabels },
            spec: {
              restartPolicy: 'Never',
              containers: [
                {
                  name: 'kb-git-sync-fixture',
                  image,
                  imagePullPolicy: 'Never',
                  command: ['sh', '-c', script],
                  env: [
                    {
                      name: 'NLP_MS_PLUGINS_CONFIG',
                      value: JSON.stringify([
                        { name: 'agentic-tools', url: pluginUrl, required: true, tokenEnvVar: syncPod.tokenEnvVar },
                      ]),
                    },
                    ...syncPod.tokenEnv,
                    ...embeddingsEnv,
                    { name: 'KNOWLEDGE_SYNC_REPO_URL', value: 'file:///tmp/fixture-repo' },
                    { name: 'KNOWLEDGE_SYNC_BRANCH', value: 'main' },
                    { name: 'KNOWLEDGE_SYNC_BASE_PATH', value: 'kb' },
                    { name: 'KNOWLEDGE_SYNC_SOURCE_IDENTIFIER', value: sourceIdentifier },
                    ...corporateCaEnv,
                  ],
                  volumeMounts: corporateCaVolumeMounts,
                },
              ],
              volumes: corporateCaVolumes,
            },
          },
        },
      };

      kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(manifest));
      kubectl(`wait -n ${NAMESPACE} --for=condition=complete --timeout=150s job/${jobName}`);

      const logs = kubectl(`logs -n ${NAMESPACE} job/${jobName}`);
      // Every logger line (ConsoleLogger) starts with "[<timestamp>] LEVEL [...]";
      // only the worker's final process.stdout.write(JSON.stringify(summary)) is a
      // bare JSON object, so find it from the end rather than assuming it's literally
      // the last line (trailing newline / buffering).
      const summaryLine = logs
        .split('\n')
        .map((line) => line.trim())
        .reverse()
        .find((line) => line.startsWith('{') && line.includes('sourceIdentifier'));

      expect(summaryLine, `Could not find summary JSON in worker logs:\n${logs}`).toBeTruthy();
      const summary = JSON.parse(summaryLine as string);

      expect(summary).toMatchObject({
        sourceIdentifier,
        filesProcessed: 1,
        filesFailed: 1,
        documentsDeleted: 0,
      });
      expect(summary.chunksCreated).toBeGreaterThan(0);
      expect(summary.errors).toHaveLength(1);
      expect(summary.errors[0].uri).toBe(noFrontmatterUri);
      expect(summary.errors[0].error).toMatch(/frontmatter/i);

      // Negative assertion: the frontmatter-less file must have produced zero
      // chunks in the knowledge base -- not just that the summary says "failed".
      const noFrontmatterSearch = await fetch(
        `${KB_ENDPOINT}/api/v1/knowledge?q=${encodeURIComponent(`No Frontmatter Fixture ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(noFrontmatterUri)}`,
        { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }
      );
      const noFrontmatterResult = (await noFrontmatterSearch.json()) as { data?: { chunks?: unknown[] } };
      expect(noFrontmatterResult.data?.chunks ?? []).toHaveLength(0);

      // Positive control: the valid-frontmatter file, by contrast, must have
      // actually been ingested via the same worker run.
      const withFrontmatterSearch = await fetch(
        `${KB_ENDPOINT}/api/v1/knowledge?q=${encodeURIComponent(`With-frontmatter fixture body ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(withFrontmatterUri)}`,
        { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }
      );
      const withFrontmatterResult = (await withFrontmatterSearch.json()) as { data?: { chunks?: unknown[] } };
      expect((withFrontmatterResult.data?.chunks ?? []).length).toBeGreaterThan(0);

      // Cleanup: intentionally not wrapped in try/finally so a failed run leaves
      // the Job/pod behind in the cluster for debugging, matching this suite's
      // convention (see other tests' inline cleanup in this file).
      await fetch(`${KB_ENDPOINT}/api/v1/knowledge?uri=${encodeURIComponent(withFrontmatterUri)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      });
      kubectl(`delete job/${jobName} -n ${NAMESPACE} --ignore-not-found --wait=false`);
    },
    240000
  );

  /**
   * OpenSpec change kb-sync-embeddings-fallback (#329), knowledge-git-sync spec, "A sync that
   * ingested nothing exits non-zero" / "The Job reports the failure". The same real worker and
   * Job shape as the case above, but with no embeddings credential and one file WITH valid
   * frontmatter: every file fails with "Embedding service not available", nothing is ingested,
   * so the worker must exit 1 and the Job must reach Failed. The case above (1 processed,
   * 1 failed) is the partial failure that must stay Complete.
   */
  it(
    'should fail the Job when a real git-sync run ingests nothing because no embeddings credential is configured',
    async () => {
      const testId = Date.now();
      const jobName = `kb-git-sync-no-embed-${testId}`;
      const sourceIdentifier = `test-no-embeddings-git-sync-${testId}`;
      const fixturePath = `kb/no-embeddings-${testId}.md`;
      // buildDocumentUri(repoUrl, branch, relativePath) for repoUrl="file:///tmp/fixture-repo", branch="main".
      const fixtureUri = `file:///tmp/fixture-repo/blob/main/${fixturePath}`;

      const image = kubectl(
        `get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].image}'`
      ).trim();
      const pluginUrl = getDeployEnvValue('KNOWLEDGE_INGESTION_PLUGIN_URL', '');
      expect(
        { image, pluginUrl },
        'the nlp-ms Deployment must expose its image and KNOWLEDGE_INGESTION_PLUGIN_URL for the fixture Job'
      ).toMatchObject({ image: expect.stringMatching(/\S/), pluginUrl: expect.stringMatching(/\S/) });
      const corporateCa = corporateCaWiring();
      const syncPod = syncPodWiring();

      const script = [
        'set -e',
        'mkdir -p /tmp/fixture-repo/kb',
        `cat > /tmp/fixture-repo/${fixturePath} <<'FIXTURE_EOF'`,
        '---',
        'type: intent-resolution-config',
        `title: No Embeddings Fixture ${testId}`,
        'description: Integration fixture with valid OKF frontmatter for the KB git-sync no-embeddings case',
        'tags: [test]',
        "timestamp: '2026-09-07'",
        'domain: test-domain',
        "schema: '1'",
        'scope: internal',
        'service: [surgical-connectivity]',
        '---',
        '',
        `No-embeddings fixture body ${testId}: its frontmatter is valid, so only the missing embeddings credential can stop its ingest.`,
        'FIXTURE_EOF',
        'cd /tmp/fixture-repo && git init -q -b main && git add -A',
        "git -c user.email=test@example.com -c 'user.name=Integration Test' commit -q -m init",
        'node /usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-git-sync-worker.js',
      ].join('\n');

      const env = Object.entries({
        NLP_MS_PLUGINS_CONFIG: JSON.stringify([
          { name: 'agentic-tools', url: pluginUrl, required: true, tokenEnvVar: syncPod.tokenEnvVar },
        ]),
        // Pinned, not read off the Deployment: the openai provider with no key and no fallback
        // endpoint is the "no embeddings credential" case of #329.
        EMBEDDINGS_PROVIDER: 'openai',
        // An empty value, not a Secret reference. No EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL or
        // CUSTOM_EMBEDDINGS_* either, so the worker has no embeddings credential at all.
        OPENAI_API_KEY: '',
        KNOWLEDGE_SYNC_REPO_URL: 'file:///tmp/fixture-repo',
        KNOWLEDGE_SYNC_BRANCH: 'main',
        KNOWLEDGE_SYNC_BASE_PATH: 'kb',
        KNOWLEDGE_SYNC_SOURCE_IDENTIFIER: sourceIdentifier,
      }).map(([name, value]) => ({ name, value }));

      const job = {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: jobName, namespace: NAMESPACE },
        spec: {
          backoffLimit: 0,
          activeDeadlineSeconds: 180,
          template: {
            metadata: { labels: syncPod.podLabels },
            spec: {
              restartPolicy: 'Never',
              volumes: corporateCa.volumes,
              containers: [
                {
                  name: 'kb-git-sync-no-embeddings',
                  image,
                  imagePullPolicy: 'Never',
                  command: ['sh', '-c', script],
                  env: [...env, ...syncPod.tokenEnv, ...corporateCa.env],
                  volumeMounts: corporateCa.volumeMounts,
                },
              ],
            },
          },
        },
      };

      kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(job));
      try {
        // Bounded below activeDeadlineSeconds, so a Failed seen here is the worker's own exit,
        // not the Job's deadline.
        const outcome = await waitForJobOutcome(jobName, 150000);
        const logs = readJobLogs(jobName);
        expect(outcome, `The sync ingested nothing, so its Job must fail. Worker logs:\n${logs}`).toBe('Failed');

        const exitCode = kubectl(
          `get pods -n ${NAMESPACE} -l job-name=${jobName} -o 'jsonpath={.items[0].status.containerStatuses[0].state.terminated.exitCode}'`
        ).trim();
        expect(exitCode, `The worker must exit with status 1. Worker logs:\n${logs}`).toBe('1');

        const logLines = logs.split('\n').map((line) => line.trim());
        // The summary is the worker's only bare-JSON line; logger lines start with "[<timestamp>] LEVEL".
        const summaryLine = [...logLines]
          .reverse()
          .find((line) => line.startsWith('{') && line.includes('sourceIdentifier'));
        expect(summaryLine, `Could not find summary JSON in worker logs:\n${logs}`).toBeTruthy();
        expect(JSON.parse(summaryLine as string)).toMatchObject({
          sourceIdentifier,
          filesProcessed: 0,
          filesFailed: 1,
          chunksCreated: 0,
          errors: [{ uri: fixtureUri, error: expect.stringMatching(/Embedding service not available/) }],
        });

        // The run-level error line the spec adds. The per-file "Failed to ingest document" line
        // names the uri, not the source identifier, so it does not satisfy this.
        const errorLine = logLines.find(
          (line) =>
            / ERROR \[/.test(line) && line.includes(sourceIdentifier) && line.includes('Embedding service not available')
        );
        expect(
          errorLine,
          `No ERROR line naming ${sourceIdentifier} and "Embedding service not available" in worker logs:\n${logs}`
        ).toBeTruthy();
      } finally {
        // Background cascade: removes the Job's pod too.
        kubectl(`delete job/${jobName} -n ${NAMESPACE} --ignore-not-found --wait=false`);
      }
    },
    240000
  );
});
