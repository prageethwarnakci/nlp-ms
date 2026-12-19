/**
 * Integration Test: ManageKnowledge Tool
 *
 * Tests the knowledge base functionality via REST API with a comprehensive
 * workflow test covering ingest, search, re-ingest, and deleteByUri.
 *
 * Endpoints: POST/PUT/GET/DELETE /api/v1/knowledge. DELETE accepts an
 * optional `uri` query param for deleteByUri semantics (omitting it deletes
 * everything). The generic /api/v1/knowledge/operations escape hatch has been
 * removed in favor of these RESTful endpoints.
 *
 * PRD #356: Knowledge Base System
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { getAuthenticatedUrl, scrubCredentials } from '../../../src/core/git-utils.js';
import {
  ANNOTATION_BOUND_MAX_SLACK_BYTES,
  ANNOTATION_MAX_BYTES,
  JOB_CONTENT_MAX_BYTES,
  JOB_METADATA_MAX_BYTES,
  SUBJECTS,
  controlCharacterMarkdown,
  escapeHeavyMarkdown,
  escapeOnlyDocument,
  euroDocument,
  ingestThroughMcp,
  listIngestionJobsByUri,
  markdownOfBytes,
  measureAnnotationAgainstBound,
  metadataOfJsonBytes,
  putKnowledge,
  uniqueToken,
  type AnnotationMeasure,
} from './helpers/job-ingest-limits.js';

// Issue #345: the longest knowledge query (askQueries, manageKnowledge search) accepted, in characters.
const MAX_KNOWLEDGE_QUERY_LENGTH = 2000;

/** A query of exactly `length` characters: `head`, then 'x' padding (no trailing whitespace). */
function queryOfLength(length: number, head: string): string {
  return `${head}${'x'.repeat(length - head.length)}`;
}

// The namespace the chart installs into and the server creates its ingest Jobs in (KNOWLEDGE_INGESTION_NAMESPACE).
const INGESTION_JOB_NAMESPACE = 'nlp-ms';

/** The parts of an ingest Job (batch/v1) that the tests read; the Job has more fields. */
interface IngestionJobObject {
  metadata?: { name?: string };
  spec: {
    template: {
      spec: {
        securityContext?: Record<string, unknown>;
        serviceAccountName?: string;
        automountServiceAccountToken?: boolean;
        containers: Array<{ securityContext?: Record<string, unknown> }>;
      };
    };
  };
}

/** One pod of an ingest Job, as the parts the #618 assertions read. */
interface IngestionJobPod {
  name: string;
  serviceAccountName: string;
  /** The pod's `spec.automountServiceAccountToken` as kubectl prints it: `false`, `true`, or an empty string when unset. */
  automountServiceAccountToken: string;
  volumeNames: string[];
}

/**
 * Reads the pods of one ingest Job (the Job controller labels them `job-name=<jobName>`) with a jsonpath, so only the
 * few fields the test reads come back (a pod's env carries the document's content). A Job's pod outlives the Job's
 * completion by `ttlSecondsAfterFinished` (300 s by default), so the caller reads it right after the ingest returns.
 * Throws, with what it saw, when kubectl returns no pod: IntegrationTest.kubectl() returns an empty string when kubectl
 * fails, and "no pod has a token volume" must never pass because no pod was read.
 */
async function getIngestionJobPods(integrationTest: IntegrationTest, jobName: string): Promise<IngestionJobPod[]> {
  const jsonpath =
    '{range .items[*]}{.metadata.name}{"|"}{.spec.serviceAccountName}{"|"}{.spec.automountServiceAccountToken}{"|"}' +
    '{range .spec.volumes[*]}{.name}{","}{end}{"\\n"}{end}';
  const listing = await integrationTest.kubectl(
    `get pods -n ${INGESTION_JOB_NAMESPACE} -l job-name=${jobName} -o jsonpath='${jsonpath}'`
  );
  const pods = listing
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [name, serviceAccountName, automountServiceAccountToken, volumes] = line.split('|');
      return {
        name,
        serviceAccountName: serviceAccountName ?? '',
        automountServiceAccountToken: automountServiceAccountToken ?? '',
        volumeNames: (volumes ?? '').split(',').filter((volume) => volume !== ''),
      };
    });
  if (pods.length === 0) {
    throw new Error(
      `No pod labelled job-name=${jobName} in namespace ${INGESTION_JOB_NAMESPACE}; the listing ` +
        `(name|serviceAccountName|automountServiceAccountToken|volumes per line) was: ${JSON.stringify(listing)}`
    );
  }
  return pods;
}

/**
 * Finds the ingest Job whose container carries exactly this URI (`KNOWLEDGE_INGESTION_URI`) and returns that Job as
 * the API server stores it. Two reads, as tests/integration/tools/manage-knowledge-failed-ingest-job.test.ts does for
 * its own lookup: a jsonpath listing to find the Job's name (a `-o json` of every ingest Job embeds each document's
 * content twice, in the env and in the last-applied annotation, and can exceed execSync's 1 MiB buffer), then
 * `-o json` of that one Job. Throws, with what it saw, when no Job carries the URI: IntegrationTest.kubectl() returns
 * an empty string when kubectl fails, and a bare JSON.parse('') would hide that behind a SyntaxError. With `strict`
 * both reads use kubectlStrict(), so a kubectl that failed is reported as that and not as a missing Job.
 */
async function getIngestionJobByUri(
  integrationTest: IntegrationTest,
  uri: string,
  { strict = false }: { strict?: boolean } = {}
): Promise<IngestionJobObject> {
  const read = (command: string) =>
    strict ? integrationTest.kubectlStrict(command) : integrationTest.kubectl(command);
  const jsonpath =
    '{range .items[*]}{.metadata.name}{"|"}' +
    '{.spec.template.spec.containers[0].env[?(@.name=="KNOWLEDGE_INGESTION_URI")].value}{"\\n"}{end}';
  const listing = await read(
    `get jobs -n ${INGESTION_JOB_NAMESPACE} -l component=knowledge-ingestion -o jsonpath='${jsonpath}'`
  );
  const jobName = listing
    .split('\n')
    .map((line) => line.split('|'))
    .find(([name, jobUri]) => name && jobUri === uri)?.[0];
  if (!jobName) {
    throw new Error(
      `No Job labelled component=knowledge-ingestion in namespace ${INGESTION_JOB_NAMESPACE} carries ` +
        `KNOWLEDGE_INGESTION_URI=${uri}; the listing (name|uri per line) was: ${JSON.stringify(listing)}`
    );
  }

  const jobJson = await read(`get job/${jobName} -n ${INGESTION_JOB_NAMESPACE} -o json`);
  if (jobJson.trim() === '') {
    throw new Error(`kubectl get job/${jobName} -n ${INGESTION_JOB_NAMESPACE} -o json returned nothing`);
  }
  return JSON.parse(jobJson);
}

/**
 * Every ingest request runs as a real Kubernetes Job
 * (runKnowledgeIngestionJob(), src/tools/manage-knowledge.ts) -- issuing
 * many of them via a single unbounded Promise.all overwhelms the CI Kind
 * cluster's single-node scheduler and can push an unrelated Job (in this
 * same batch/worker, competing for the same node) past its 600s
 * kubectl-wait timeout (KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS,
 * src/core/knowledge-ingestion-job.ts). Caps in-flight ingest requests
 * instead of firing all of them at once.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * PRD #108 Milestone 3 (okf-qdrant-payload-metadata): direct raw-payload
 * inspection of Qdrant points. `searchKnowledgeBase()`'s REST/MCP search
 * path (KnowledgeSearchResultItem) only ever echoes `metadata`/`content`/
 * `uri`/`chunkIndex`/`totalChunks` -- it does NOT surface the new top-level
 * `domain`/`scope`/`service`/`trustLevel`/`lifecycleState`/`constraints`
 * payload fields this milestone adds, so asserting on a normal search
 * response can't prove they exist as first-class keys (as opposed to still
 * only nested inside `metadata`, which was already true before this
 * milestone). This queries the real Qdrant REST API directly instead.
 *
 * No `curl`/`wget` exists inside the qdrant pod's own image (confirmed:
 * neither binary is on PATH there), and there's no in-repo port-forward
 * precedent for integration tests to reach Qdrant's ClusterIP-only service
 * from the host. Instead this execs into the already-running `nlp-ms`
 * deployment pod (which does have `node`, and sits in the same cluster
 * network as `qdrant.nlp-ms.svc.cluster.local:6333`) and runs a small
 * inline Node script there that calls Qdrant's `/points/scroll` REST
 * endpoint directly and prints the matching payloads as JSON.
 *
 * The script is base64-encoded before being embedded in the `kubectl exec`
 * command string that `IntegrationTest#kubectl()` runs via the host shell
 * (`execSync`) -- avoids any quoting/escaping hazard from the script's own
 * single/double quotes surviving both the host shell's parsing and node's
 * `-e` argument, since a base64 alphabet has no shell-special characters.
 */
async function scrollKnowledgeBasePayloadsByUri(
  integrationTest: IntegrationTest,
  uri: string
): Promise<Array<Record<string, unknown>>> {
  const script = `
    fetch('http://qdrant:6333/collections/knowledge-base/points/scroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filter: { must: [{ key: 'uri', match: { value: ${JSON.stringify(uri)} } }] },
        limit: 100,
        with_payload: true,
        with_vector: false,
      }),
    })
      .then((r) => r.json())
      .then((d) => process.stdout.write(JSON.stringify(d.result.points.map((p) => p.payload))));
  `;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const output = await integrationTest.kubectl(
    `exec -n nlp-ms deploy/nlp-ms -- node -e "eval(Buffer.from('${encoded}', 'base64').toString('utf8'))"`
  );
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error('scrollKnowledgeBasePayloadsByUri: kubectl exec produced no output -- see test-base.ts#kubectl()');
  }
  return JSON.parse(trimmed);
}

/**
 * PRD #108 Milestone 4: directly overwrites the `lifecycleState` payload
 * field on every chunk point for a given uri, bypassing the ingestion API
 * entirely -- Milestone 6 (document lifecycle/versioning) hasn't shipped an
 * update mechanism yet, so this is the only way to produce a `retired`
 * chunk for the "retired documents excluded from default retrieval" test.
 * Mirrors scrollKnowledgeBasePayloadsByUri's kubectl-exec-a-base64-script
 * pattern, but scrolls WITH point ids (needed for Qdrant's
 * /points/payload set endpoint) and follows up with the actual set call.
 */
async function setLifecycleStateByUri(
  integrationTest: IntegrationTest,
  uri: string,
  lifecycleState: string
): Promise<void> {
  // Polls the scroll query for up to ~10s (10 x 1s) before giving up: the
  // ingest call just above this in the calling test only waits for
  // manageKnowledge's own response, not for Qdrant's scroll index to reflect
  // the newly-written point. A scroll issued immediately after can race
  // that indexing and return zero points, which made the follow-up
  // /points/payload call a silent no-op against an empty id list --
  // "succeeding" (status: ok) while never actually setting lifecycleState,
  // so the test's later explicit-filter assertion failed with sources: []
  // (observed in CI run 34591012851, PR #124: "Explicit lifecycleState
  // 'retired' filter sources: []: expected [] to include ...").
  const script = `
    (async () => {
      let points = [];
      for (let attempt = 0; attempt < 10; attempt++) {
        const scrollResponse = await fetch('http://qdrant:6333/collections/knowledge-base/points/scroll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filter: { must: [{ key: 'uri', match: { value: ${JSON.stringify(uri)} } }] },
            limit: 100,
            with_payload: false,
            with_vector: false,
          }),
        });
        const scrollResult = await scrollResponse.json();
        points = scrollResult.result.points;
        if (points.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (points.length === 0) {
        process.stdout.write(JSON.stringify({ status: 'error', error: 'no points found for uri after retrying' }));
        return;
      }
      const ids = points.map((p) => p.id);
      const setResponse = await fetch('http://qdrant:6333/collections/knowledge-base/points/payload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload: { lifecycleState: ${JSON.stringify(lifecycleState)} }, points: ids }),
      });
      const setResult = await setResponse.json();
      process.stdout.write(JSON.stringify(setResult));
    })();
  `;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const output = await integrationTest.kubectl(
    `exec -n nlp-ms deploy/nlp-ms -- node -e "eval(Buffer.from('${encoded}', 'base64').toString('utf8'))"`
  );
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error('setLifecycleStateByUri: kubectl exec produced no output -- see test-base.ts#kubectl()');
  }
  const result = JSON.parse(trimmed);
  if (result.status !== 'ok') {
    throw new Error(`setLifecycleStateByUri: Qdrant set-payload did not return ok: ${trimmed}`);
  }
}

/**
 * PRD #108 Milestone 3: shared preamble for the "OKF Payload Metadata"
 * cases below -- ingest a frontmatter fixture, assert the ingest response
 * shape, scroll the raw Qdrant payloads back by uri, and assert at least
 * one chunk payload was stored. Each caller then applies its own
 * distinguishing assertions to the returned payload array (structural
 * dedup only; SonarCloud new_duplicated_lines_density, PR #116).
 */
async function ingestAndScroll(
  integrationTest: IntegrationTest,
  testUri: string,
  content: string
): Promise<Array<Record<string, unknown>>> {
  const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
    uri: testUri,
    content,
  });

  expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
    success: true,
    data: {
      uri: testUri,
      chunksCreated: expect.any(Number),
    },
  });
  expect(ingestResponse.data.chunksCreated).toBeGreaterThan(0);

  const payloads = await scrollKnowledgeBasePayloadsByUri(integrationTest, testUri);
  expect(
    payloads.length,
    `Expected at least one stored chunk payload for ${testUri}, found ${payloads.length}`
  ).toBeGreaterThan(0);

  return payloads;
}

async function ingestNLPKnowledgeBase(httpClient: any) {
  try {
    const tmpDir = '/tmp/nlp-kb-test';

    // Clone NLP-KB from GitHub (with better error reporting)
    try {
      execSync(`rm -rf ${tmpDir}`, { stdio: 'pipe' });
      console.log('Cloning NLP-KB repository...');
      // examples/knowledgebase/im is a private repo; anonymous https clone
      // fails in CI, so authenticate with the same PAT CI already exports for
      // this job (NLP_MS_GIT_TOKEN -> GITHUB_TOKEN -> anonymous).
      const gitToken = process.env.NLP_MS_GIT_TOKEN || process.env.GITHUB_TOKEN;
      const repoUrl = 'https://github.com/prageethwarnak/im.git';
      const cloneUrl = gitToken ? getAuthenticatedUrl(repoUrl, gitToken) : repoUrl;
      execSync(
        `git clone --depth 1 --filter=blob:none --sparse ${cloneUrl} ${tmpDir}`,
        { stdio: 'pipe', cwd: '/tmp' }
      );
      execSync(`cd ${tmpDir} && git sparse-checkout set baseline/nlp-kb && git checkout main`, {
        stdio: 'pipe',
      });
      console.log('✓ Repository cloned successfully');
    } catch (gitError) {
      // Scrub the token before logging -- execSync's error message embeds
      // the full failed command line, which otherwise includes the clone URL.
      console.warn(
        '⚠ Git clone failed, skipping NLP KB pre-population:',
        scrubCredentials((gitError as Error).message)
      );
      return;
    }

    const kbPath = join(tmpDir, 'baseline', 'nlp-kb');

    // Ingest location-registry.md
    try {
      const locationRegistry = readFileSync(join(kbPath, 'location-registry.md'), 'utf-8');
      const response = await httpClient.post('/api/v1/knowledge', {
        uri: 'nlp-kb:location-registry',
        content: locationRegistry,
      });
      if (response.success) {
        console.log('✓ Ingested location-registry');
      }
    } catch (e) {
      console.warn('⚠ Failed to ingest location-registry:', (e as Error).message);
    }

    // Ingest domain-specific documents
    const domains = ['fixed-connectivity', 'load-balancer', 'mobile-connectivity', 'ran-energy', 'surgical-slice'];
    for (const domain of domains) {
      const specPath = join(kbPath, domain, 'spec-identity-catalogue.md');
      const configPath = join(kbPath, domain, 'resolution-config.md');

      try {
        const specContent = readFileSync(specPath, 'utf-8');
        const response = await httpClient.post('/api/v1/knowledge', {
          uri: `nlp-kb:${domain}/spec-identity-catalogue.md`,
          content: specContent,
        });
        if (response.success) {
          console.log(`✓ Ingested ${domain}/spec-identity`);
        }
      } catch (e) {
        // Skip if file doesn't exist or ingestion fails
      }

      try {
        const configContent = readFileSync(configPath, 'utf-8');
        const response = await httpClient.post('/api/v1/knowledge', {
          uri: `nlp-kb:${domain}/resolution-config`,
          content: configContent,
        });
        if (response.success) {
          console.log(`✓ Ingested ${domain}/resolution-config`);
        }
      } catch (e) {
        // Skip if file doesn't exist or ingestion fails
      }
    }

    console.log('✓ NLP Knowledge Base pre-population complete');
  } catch (error) {
    console.warn('⚠ Unexpected error during NLP KB pre-population:', (error as Error).message);
    // Don't fail tests if KB population fails
  }
}

describe.concurrent('ManageKnowledge Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    const kubeconfig = process.env.KUBECONFIG;
    expect(kubeconfig).toContain('kubeconfig-test.yaml');

    // Pre-populate KB with NLP domain knowledge
    await ingestNLPKnowledgeBase(integrationTest.httpClient);
  }, 600000); // 10 minutes: git clone (~20s) + 11 sequential Job-mode ingestions.
  // Each ingestion spins up its own Kubernetes Job (create + schedule + wait +
  // log fetch), not a cheap in-process call -- under real CI resource pressure
  // (CNPG/ingress/Qdrant/nlp-ms all sharing the runner's 2 cores) a single
  // ingestion can take well over the previous 180s budget's per-doc share,
  // and 11 of them compound. This was the actual cause of this batch's
  // recurring "Hook timed out in 180000ms" CI flakiness.

  describe('Job Mode Workflow', () => {
    // GitHub #616: the server must run the ingest as a Kubernetes Job (the chart sets KNOWLEDGE_INGESTION_MODE=job; the
    // server's own default ingests in-process). The Job is read from the cluster, so nothing here waits on the test
    // process's environment, and a refused ingest (including "Plugin system not available") fails the test.
    test('should submit ingest as a Kubernetes Job and complete successfully', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/job-mode-${testId}.md`;

      try {
        const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
          uri: testUri,
          content: `Job mode ingestion test ${testId}.\n\nThis document should be handled by a Kubernetes Job.`,
          metadata: { testId, mode: 'job' },
        });

        expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
          success: true,
          data: {
            uri: testUri,
            chunksCreated: expect.any(Number),
          },
        });

        // Throws, naming the URI no Job carries, when the server ingested in-process. The Job's pod and the Job
        // itself are kept for 300 s after it completes (ttlSecondsAfterFinished), so it is still there.
        const job = await getIngestionJobByUri(integrationTest, testUri, { strict: true });
        expect(job, `Job ${job.metadata?.name} of ${testUri}`).toMatchObject({
          status: {
            conditions: expect.arrayContaining([expect.objectContaining({ type: 'Complete', status: 'True' })]),
          },
        });
      } finally {
        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
      }
    }, 120000);

    // GitHub #584, OpenSpec change ingest-job-security-context-and-resources (requirement "The ingestion Job still
    // completes under the context"). The Job the server builds for every ingest (buildKnowledgeIngestionJobManifest,
    // src/core/knowledge-ingestion-job.ts) must carry the chart's pod security context, container security context and
    // resources: the chart hands the server the top-level `podSecurityContext` and `securityContext` values and
    // `knowledge.ingestionJob.resources` as KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT,
    // KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT and KNOWLEDGE_INGESTION_RESOURCES. This cluster is deployed by
    // tests/integration/infrastructure/run-integration-tests.sh (helm_install_nlp_ms), which overrides none of
    // `podSecurityContext`, `securityContext` or `knowledge.ingestionJob.resources`, so the numbers below are the chart's
    // defaults (charts/values.yaml). The test reads the Job as the API server stores it, so it holds whatever the
    // server really submitted, and it asserts that the ingest still worked under a read-only root filesystem.
    //
    // GitHub #618, OpenSpec change ingest-job-no-service-account-token (requirement "The ingestion Job's pod mounts no
    // ServiceAccount token"). The same Job runs as the chart's ServiceAccount. By default (#642) that account holds a
    // Role in the release namespace (Jobs, pods and pod logs) and four named reads (the Kyverno CRD, validating webhook
    // configuration and admission controller, and the Namespace kube-system); only with
    // `serviceAccount.wildcardClusterRole=true` does it hold the old cluster-wide wildcard ClusterRole. The worker
    // never calls the Kubernetes API, and a mounted token would hand code running in the pod whatever the account holds,
    // so its pod must mount no token: the Job's pod template says `automountServiceAccountToken: false` and keeps
    // `serviceAccountName`, and the live pod has no `kube-api-access-*`
    // volume, the projected volume Kubernetes adds when it mounts a token. The pod is read as well as the Job because the
    // volume is added at admission: only the pod shows that the control worked on this cluster, not just that the manifest
    // carried the field. This needs the server image of this change, so a run that reuses an older server (`--skip-cluster`
    // without a rebuild) fails here, as it should.
    //
    // As in the test above, an ingest that is refused (including "Plugin system not available") fails it, and no
    // assertion waits on KNOWLEDGE_INGESTION_MODE, which the test process never has.
    test('should give the ingest Job the chart security context and resources, mount no ServiceAccount token, and still complete (#584, #618)', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/job-security-context-${testId}.md`;

      try {
        const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
          uri: testUri,
          content:
            `Job security context test ${testId}.\n\n` +
            'The Kubernetes Job that ingests this document runs as a non-root user with every capability dropped, ' +
            'a read-only root filesystem and explicit resource requests and limits.',
          metadata: { testId, mode: 'job-security-context' },
        });

        // The ingest worked under the context: it reports the chunks it stored (a worker that fails to write under a
        // read-only root filesystem would end the Job Failed and the response would be an INGEST_ERROR instead).
        expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
          success: true,
          data: {
            uri: testUri,
            chunksCreated: expect.any(Number),
          },
        });
        expect(ingestResponse.data.chunksCreated).toBeGreaterThan(0);

        const job = await getIngestionJobByUri(integrationTest, testUri);
        const jobName = job.metadata?.name;

        // The Job's pod template and its one container, with the chart's defaults; `Complete` is the condition the
        // server waited on before it answered. The Job's other fields (labels, backoffLimit, restartPolicy, the
        // container's name) are unchanged by the context, so a regression that rebuilt the Job would show here too.
        expect(job, `Job ${jobName} as stored by the API server`).toMatchObject({
          metadata: {
            labels: { app: 'nlp-ms', component: 'knowledge-ingestion' },
          },
          spec: {
            backoffLimit: 1,
            template: {
              spec: {
                restartPolicy: 'Never',
                automountServiceAccountToken: false,
                serviceAccountName: expect.any(String),
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 10001,
                  runAsGroup: 10001,
                  seccompProfile: { type: 'RuntimeDefault' },
                },
                containers: [
                  {
                    name: 'knowledge-ingest',
                    securityContext: {
                      allowPrivilegeEscalation: false,
                      readOnlyRootFilesystem: true,
                      capabilities: { drop: ['ALL'] },
                    },
                    resources: {
                      requests: { cpu: '50m', memory: '128Mi' },
                      limits: { cpu: '500m', memory: '1Gi' },
                    },
                  },
                ],
              },
            },
          },
          status: {
            conditions: expect.arrayContaining([expect.objectContaining({ type: 'Complete', status: 'True' })]),
          },
        });

        // Negative: nothing widens what the chart grants. toMatchObject above is a subset match, so it cannot see a
        // field the chart did not set: the container has no `privileged` flag, and the pod does not run as UID 0.
        const podSpec = job.spec.template.spec;
        expect(podSpec.containers[0].securityContext ?? {}, `Job ${jobName} container security context`).not.toMatchObject({
          privileged: true,
        });
        expect(podSpec.securityContext ?? {}, `Job ${jobName} pod security context`).not.toMatchObject({
          runAsUser: 0,
        });

        // #618: the Job's pod mounts no ServiceAccount token. `serviceAccountName` is set, because the chart hands the
        // server its ServiceAccount (the pod keeps that account for its imagePullSecrets), yet no pod of the Job has the
        // `kube-api-access-*` volume. A pod whose volume list is empty passes the `every` below, which is why the pod
        // list must not be empty (getIngestionJobPods throws on none) and why the field itself is asserted too.
        const pods = await getIngestionJobPods(integrationTest, jobName as string);
        for (const pod of pods) {
          expect(pod, `Pod ${pod.name} of Job ${jobName}`).toMatchObject({
            serviceAccountName: job.spec.template.spec.serviceAccountName,
            automountServiceAccountToken: 'false',
          });
          expect(
            pod.volumeNames.filter((volume) => volume.startsWith('kube-api-access-')),
            `Pod ${pod.name} of Job ${jobName} has a ServiceAccount token volume (volumes: ${JSON.stringify(pod.volumeNames)})`
          ).toEqual([]);
        }
      } finally {
        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
      }
    }, 720000); // The server waits up to 600s for an ingest Job (DEFAULT_JOB_TIMEOUT_SECONDS) + 120s for the Job lookup and cleanup; the global testTimeout is 1200000, neighbouring Job tests use up to 180000 because their Jobs are not under contention.
  });

  // GitHub #617, OpenSpec change ingest-job-content-byte-limit (spec knowledge-ingestion-job-content-limit). A Job-mode
  // ingest puts the document in ONE environment value of the Job's container, and the kernel takes at most 131,072 bytes
  // for one environment string (`NAME=value` and its NUL): 131,043 bytes of content, counted in UTF-8 bytes (43,681 x U+20AC
  // run, 43,682 do not). The Job is also submitted by client-side apply, which copies the whole object, with `<`, `>` and
  // `&` as six-byte escapes, into one annotation, and the cluster refuses an object whose annotations total more than
  // 262,144 bytes. Before the change a document over either limit that passed the request's own validation (on REST the
  // uri format and empty content, on MCP the parameters) and the character rules became a Job that could not start (the
  // pod ends StartError, the Job Failed some seconds later) or an apply the cluster refused, both answered 500; after
  // it, such a request is refused with 400 INVALID_CONTENT before any Job exists. A document over the 10,485,760
  // character maximum was and is refused by the character rule, with the character message and without the byte
  // details.
  //
  // What each case pins is what a caller observes: the HTTP status and body of PUT /api/v1/knowledge (or the MCP tool's
  // answer), and the Jobs on the cluster for the request's uri (every uri here is unique to its test, so a Job carrying
  // it was submitted for that request). The documents are generated in tests/integration/tools/helpers/job-ingest-limits.ts,
  // which checks the exact byte length of each. No case reads KNOWLEDGE_INGESTION_MODE or accepts "Plugin system not
  // available": the cluster this runner deploys is in Job mode, and an ingest that cannot run fails the case.
  //
  // The two success cases (131,043 bytes; an escape-heavy 125,000 bytes) pass before the change too: they pin the edge
  // that must keep working. The four refusal cases are the ones that fail before it. After a success the two cases also read
  // the Job's annotation and compare it with the server's bound for that Job (jobAnnotationBoundBytes): the real annotation,
  // key included, is never above the bound and the bound is not loose. The last case is such a comparison alone, for a document
  // of U+0008 and U+000C characters, whose size in the annotation depends on the Go version of kubectl.
  describe('Job Mode Content Byte Limit (#617)', () => {
    const DOCS_URI_BASE = 'https://github.com/test-org/test-repo/blob/main/docs';
    const CHARACTERS_OF_THE_EURO_CASE = 43_682;

    /** A string matcher that needs every pattern to occur in the string, in any order. */
    const mentioning = (...patterns: string[]) =>
      expect.stringMatching(new RegExp(`^${patterns.map((pattern) => `(?=[\\s\\S]*(?:${pattern}))`).join('')}`, 'i'));
    // A number of bytes as the message writes it: 131,043 or 131043.
    const BYTES_131043 = '131,?043';

    /** PUT the document, then list the Jobs the request left on the cluster. Every refusal case asserts on this. */
    async function putAndObserveJobs(request: { uri: string; content: string; metadata?: unknown }) {
      const reply = await putKnowledge(request);
      const jobs = await listIngestionJobsByUri(integrationTest, request.uri);
      return { status: reply.status, body: reply.body, jobCount: jobs.length, jobs };
    }

    const deleteDocument = (uri: string) =>
      integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);

    /**
     * The OpenSpec scenario "The bound is never below the real annotation" (design D2), against the annotation the cluster stored:
     * the real annotation, its value and its key, is never above the server's bound for that Job, and the bound is not loose
     * (at most ANNOTATION_BOUND_MAX_SLACK_BYTES above it; it is 1,024 + 17 = 1,041 above it for the Job recovered from the
     * annotation). A bound that undercounted the escapes would put the real annotation above it; one that overcounted them, or
     * a margin that grew, would put the bound too far above it. Both failure messages carry every number.
     */
    function expectBoundToCoverAnnotation(measured: AnnotationMeasure, jobName: string): void {
      const realBytes = measured.annotationBytes + measured.keyBytes;
      const slackBytes = measured.bound - realBytes;
      const numbers =
        `job/${jobName}: annotation value ${measured.annotationBytes} bytes + key ${measured.keyBytes} bytes = ${realBytes} bytes, ` +
        `server bound ${measured.bound} bytes, bound - annotation = ${slackBytes} bytes`;
      expect(realBytes, `The real annotation must not exceed the server's bound: ${numbers}`).toBeLessThanOrEqual(measured.bound);
      expect(slackBytes, `The server's bound must be at most ${ANNOTATION_BOUND_MAX_SLACK_BYTES} bytes above the real annotation: ${numbers}`).toBeLessThanOrEqual(
        ANNOTATION_BOUND_MAX_SLACK_BYTES
      );
    }

    test('should ingest markdown of exactly 131,043 bytes through PUT as a Job that completes (#617)', async () => {
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-at-limit-${token}.md`;
      const content = markdownOfBytes(JOB_CONTENT_MAX_BYTES, SUBJECTS.saltMarsh, token);

      try {
        const reply = await putKnowledge({ uri, content });
        expect(reply, `PUT answered: ${JSON.stringify(reply.body).slice(0, 600)}`).toMatchObject({
          status: 200,
          body: { success: true, data: { uri, contentLength: JOB_CONTENT_MAX_BYTES, chunksCreated: expect.any(Number) } },
        });
        expect(reply.body.data.chunksCreated).toBeGreaterThan(0);

        // The Job's pod started and ingested the document: the Job reports Complete (it is kept for the integration TTL).
        const jobs = await listIngestionJobsByUri(integrationTest, uri);
        expect(jobs, `Jobs carrying ${uri}`).toMatchObject([{ uri, complete: true, failed: false }]);

        // The Job's annotation is far under 262,144 here; what is pinned is that the server's bound for it covers it and is not loose.
        const annotation = await measureAnnotationAgainstBound(integrationTest, jobs[0].name);
        console.info(
          `#617 measured: ${JOB_CONTENT_MAX_BYTES} bytes of ordinary markdown give a last-applied-configuration annotation of ${annotation.annotationBytes} bytes ` +
            `(and its ${annotation.keyBytes}-byte key), the server's bound for it ${annotation.bound} bytes (limit ${ANNOTATION_MAX_BYTES})`
        );
        expectBoundToCoverAnnotation(annotation, jobs[0].name);
      } finally {
        await deleteDocument(uri);
      }
      // The server waits up to 600 s for an ingest Job (DEFAULT_JOB_TIMEOUT_SECONDS) for about 165 chunks, as the #584 test above.
    }, 720000);

    test('should refuse markdown of 131,044 bytes through PUT with 400 INVALID_CONTENT, naming 131,043 bytes, and submit no Job (#617)', async () => {
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-one-over-${token}.md`;
      const content = markdownOfBytes(JOB_CONTENT_MAX_BYTES + 1, SUBJECTS.glacier, token);

      const observed = await putAndObserveJobs({ uri, content });

      expect(observed, `PUT of ${uri}`).toMatchObject({
        status: 400,
        body: {
          success: false,
          error: {
            code: 'INVALID_CONTENT',
            message: mentioning(BYTES_131043, 'bytes'),
            details: { contentLength: JOB_CONTENT_MAX_BYTES + 1, contentBytes: JOB_CONTENT_MAX_BYTES + 1, maxBytes: JOB_CONTENT_MAX_BYTES },
          },
        },
        jobCount: 0,
      });
      // The refusal does not echo the document: its heading carries the token that only this document holds.
      expect(JSON.stringify(observed.body)).not.toContain(token);
    }, 180000);

    test('should count bytes, not characters: refuse 43,682 x U+20AC (131,046 bytes) through PUT with 400 INVALID_CONTENT and submit no Job (#617)', async () => {
      const uri = `${DOCS_URI_BASE}/job-limit-euro-${uniqueToken()}.md`;
      const content = euroDocument(CHARACTERS_OF_THE_EURO_CASE);

      const observed = await putAndObserveJobs({ uri, content });

      // 43,682 characters are far under the character limit (10,485,760) and under 131,043: only the byte count refuses them.
      expect(observed, `PUT of ${uri}`).toMatchObject({
        status: 400,
        body: {
          success: false,
          error: {
            code: 'INVALID_CONTENT',
            message: mentioning(BYTES_131043, 'bytes'),
            details: { contentLength: CHARACTERS_OF_THE_EURO_CASE, contentBytes: 131_046, maxBytes: JOB_CONTENT_MAX_BYTES },
          },
        },
        jobCount: 0,
      });
    }, 180000);

    test('should refuse the same 131,044 bytes through the MCP manageKnowledge ingest with INVALID_CONTENT and submit no Job (#617)', async () => {
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-one-over-mcp-${token}.md`;
      const content = markdownOfBytes(JOB_CONTENT_MAX_BYTES + 1, SUBJECTS.glacier, token);

      const reply = await ingestThroughMcp({ uri, content });
      const jobs = await listIngestionJobsByUri(integrationTest, uri);

      // The tool's existing error result: `error.code`, `error.message` and `error.operation`, with the numbers beside them.
      expect({ answer: reply.answer, jobCount: jobs.length, jobs }, `manageKnowledge ingest of ${uri}; MCP message: ${JSON.stringify(reply.rpc).slice(0, 600)}`).toMatchObject({
        answer: {
          success: false,
          error: {
            code: 'INVALID_CONTENT',
            operation: 'ingest',
            message: mentioning(BYTES_131043, 'bytes'),
            contentLength: JOB_CONTENT_MAX_BYTES + 1,
            contentBytes: JOB_CONTENT_MAX_BYTES + 1,
            maxBytes: JOB_CONTENT_MAX_BYTES,
          },
        },
        jobCount: 0,
      });
      expect(JSON.stringify(reply.answer)).not.toContain(token);
    }, 180000);

    test('should refuse 131,000 bytes of < > & through PUT with 400 INVALID_CONTENT, naming 262,144 bytes, and submit no Job (#617)', async () => {
      // 131,000 bytes is under the 131,043-byte content limit, but each of these characters is a six-byte escape in the
      // Job's last-applied annotation: about 786,000 bytes, far over the 262,144 the cluster takes.
      const uri = `${DOCS_URI_BASE}/job-limit-escapes-${uniqueToken()}.md`;
      const content = escapeOnlyDocument(131_000);

      const observed = await putAndObserveJobs({ uri, content });

      expect(observed, `PUT of ${uri}`).toMatchObject({
        status: 400,
        body: {
          success: false,
          error: {
            code: 'INVALID_CONTENT',
            message: mentioning('262,?144', 'bytes'),
            details: {
              contentLength: 131_000,
              contentBytes: 131_000,
              annotationBytes: expect.any(Number),
              maxAnnotationBytes: ANNOTATION_MAX_BYTES,
            },
          },
        },
        jobCount: 0,
      });
      expect(observed.body.error.details.annotationBytes, 'the bound of the annotation the Job would have').toBeGreaterThan(ANNOTATION_MAX_BYTES);
    }, 180000);

    test('should refuse metadata whose JSON text is 131,043 bytes through PUT with 400 INVALID_CONTENT, naming the metadata and 131,042 bytes, and submit no Job (#617)', async () => {
      // The content is valid and small; the metadata travels as its own environment value (KNOWLEDGE_INGESTION_METADATA,
      // 28 bytes of name), so one byte over 131,042 is a value the pod could not start with if the Job reached the
      // cluster (the apply could refuse a big enough Job first). metadataOfJsonBytes checks the length.
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-metadata-${token}.md`;
      const content = markdownOfBytes(4_000, SUBJECTS.bees, token);
      const metadata = metadataOfJsonBytes(JOB_METADATA_MAX_BYTES + 1);

      const observed = await putAndObserveJobs({ uri, content, metadata });

      expect(observed, `PUT of ${uri}`).toMatchObject({
        status: 400,
        body: {
          success: false,
          error: { code: 'INVALID_CONTENT', message: mentioning('metadata', '131,?042', 'bytes') },
        },
        jobCount: 0,
      });
      // The refusal does not echo the metadata: its only field is a long run of 'p'.
      expect(JSON.stringify(observed.body)).not.toContain('pppppppppppppppp');
    }, 180000);

    test('should accept an escape-heavy document of 125,000 bytes through PUT as a Job that completes, and measure its annotation under 262,144 bytes (#617)', async () => {
      // About 24,000 of < > & in 125,000 bytes: the Job's last-applied annotation holds each as a six-byte escape, so it is
      // about 245,000 bytes, which the cluster takes. This is the measured reality that the server's upper bound of that
      // annotation must never be below; if the document drifts out of the 200,000 to 262,144 window, change the generator
      // (escapeHeavyMarkdown), not these numbers.
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-escape-heavy-${token}.md`;
      const { content, specialCount } = escapeHeavyMarkdown(125_000, SUBJECTS.watch, token);

      try {
        const reply = await putKnowledge({ uri, content });
        expect(reply, `PUT answered: ${JSON.stringify(reply.body).slice(0, 600)}`).toMatchObject({
          status: 200,
          body: { success: true, data: { uri, contentLength: 125_000, chunksCreated: expect.any(Number) } },
        });
        expect(reply.body.data.chunksCreated).toBeGreaterThan(0);

        const jobs = await listIngestionJobsByUri(integrationTest, uri);
        expect(jobs, `Jobs carrying ${uri}`).toMatchObject([{ uri, complete: true, failed: false }]);

        const annotation = await measureAnnotationAgainstBound(integrationTest, jobs[0].name);
        console.info(
          `#617 measured: ${specialCount} of < > & in 125,000 bytes give a last-applied-configuration annotation of ${annotation.annotationBytes} bytes ` +
            `(and its ${annotation.keyBytes}-byte key), the server's bound for it ${annotation.bound} bytes (limit ${ANNOTATION_MAX_BYTES})`
        );
        // It is the apply's copy of the Job, and it holds the escapes, so the document really took the escape-heavy path.
        expect(annotation.text).toContain('"kind":"Job"');
        expect(annotation.text).toContain('\\u003c');
        expect(annotation.annotationBytes, `annotation of ${jobs[0].name} with ${specialCount} of < > &`).toBeLessThanOrEqual(ANNOTATION_MAX_BYTES);
        expect(annotation.annotationBytes, `annotation of ${jobs[0].name} with ${specialCount} of < > &`).toBeGreaterThan(200_000);
        // The server's bound of the Job covers that real annotation, key included, and is not loose: the escapes are where it could undercount.
        expectBoundToCoverAnnotation(annotation, jobs[0].name);
      } finally {
        await deleteDocument(uri);
      }
    }, 720000);

    test('should keep the server bound within 4,096 bytes above, and never below, the annotation of 100,000 bytes holding 2,000 U+0008 and 2,000 U+000C (#617)', async () => {
      // U+0008 (backspace) and U+000C (form feed) are the two characters whose size in the Job's last-applied annotation depends
      // on the Go version of kubectl: Go 1.22 and later write them as `\b` and `\f`, two bytes, as JSON.stringify does (the images
      // pin kubectl v1.36.0); older Go versions write `\u0008` and `\u000c`, six bytes. The bound counts them at the two bytes
      // (OpenSpec change ingest-job-content-byte-limit, design D2), and nothing but this comparison measures that on the real kubectl.
      //
      // 2,000 + 2,000 characters, one about every 25 bytes through the text, because each way the bound can be wrong then moves it
      // far outside both margins: the old term that added 5 bytes for each such character over-counted by 5 x 4,000 = 20,000 bytes,
      // far above the 4,096-byte slack window (assertion 2; the slack would be 21,041 instead of 1,041), and an older Go that writes
      // six bytes where the bound counts two puts the real annotation 4 x 4,000 = 16,000 bytes above the bound, far above its 1 KiB
      // margin (assertion 1). With a few dozen characters either error would hide in the margin or in the window.
      //
      // The test is about the Job's annotation, not about what the worker makes of the characters: it does not assert that the
      // ingest succeeded or that the Job completed (whatever the PUT answers is logged), only that a Job exists for the uri, which
      // proves that the server's guard let the document through (it is 100,000 bytes, under the 131,043-byte content limit, and its
      // bound is about 107,000 bytes, about 127,000 with the old +5 for each character: far under 262,144 either way, so a refusal
      // with INVALID_CONTENT is not the failure mode of this case). The characters follow a space and precede a letter, so no line
      // starts with one and the document stays plain prose.
      const CONTROL_DOCUMENT_BYTES = 100_000;
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-limit-control-chars-${token}.md`;
      const { content, backspaceCount, formFeedCount } = controlCharacterMarkdown(CONTROL_DOCUMENT_BYTES, SUBJECTS.lighthouse, token, 2_000);

      try {
        const reply = await putKnowledge({ uri, content });
        console.info(
          `#617 control characters: PUT of ${CONTROL_DOCUMENT_BYTES} bytes holding ${backspaceCount} U+0008 and ${formFeedCount} U+000C answered HTTP ${reply.status}`
        );

        const jobs = await listIngestionJobsByUri(integrationTest, uri);
        const refused = reply.status === 400 && reply.body?.error?.code === 'INVALID_CONTENT';
        expect(
          jobs,
          `Jobs carrying ${uri}; PUT answered HTTP ${reply.status}: ${(JSON.stringify(reply.body) ?? '').slice(0, 600)}` +
            (refused
              ? `. The server refused ${CONTROL_DOCUMENT_BYTES} bytes holding ${backspaceCount + formFeedCount} control characters, although that is under the ` +
                `${JOB_CONTENT_MAX_BYTES}-byte content limit and its annotation is about 107,000 bytes, under the ${ANNOTATION_MAX_BYTES}-byte limit even with 5 extra bytes ` +
                `for each of those characters`
              : '')
        ).toMatchObject([{ uri }]);

        const annotation = await measureAnnotationAgainstBound(integrationTest, jobs[0].name);
        console.info(
          `#617 measured: ${CONTROL_DOCUMENT_BYTES} bytes with ${backspaceCount} U+0008 and ${formFeedCount} U+000C give a last-applied-configuration annotation of ${annotation.annotationBytes} bytes ` +
            `(and its ${annotation.keyBytes}-byte key), the server's bound for it ${annotation.bound} bytes (limit ${ANNOTATION_MAX_BYTES})`
        );

        // The annotation really holds the characters (whichever escape kubectl wrote for them, it parses back to the same text), so
        // the comparison below is made on the document this case is about.
        const applied = JSON.parse(annotation.text) as { spec: { template: { spec: { containers: Array<{ env?: Array<{ name: string; value?: string }> }> } } } };
        const carried = applied.spec.template.spec.containers[0].env?.find((variable) => variable.name === 'KNOWLEDGE_INGESTION_CONTENT')?.value ?? '';
        expect(
          { bytes: Buffer.byteLength(carried, 'utf8'), backspaces: carried.split('\u0008').length - 1, formFeeds: carried.split('\u000c').length - 1 },
          `content in the annotation of ${jobs[0].name}`
        ).toMatchObject({ bytes: CONTROL_DOCUMENT_BYTES, backspaces: backspaceCount, formFeeds: formFeedCount });

        expectBoundToCoverAnnotation(annotation, jobs[0].name);
      } finally {
        await deleteDocument(uri);
      }
    }, 720000);
  });

  // GitHub #712 and #629, OpenSpec change carry-ingest-text-unchanged-in-job-env. A Job-mode ingest carries the caller's uri,
  // content and metadata in env values of the Job's container. Kubernetes expands `$$` and `$(NAME)` in such a value
  // (EMBEDDINGS_PROVIDER is an earlier variable of the Job, KUBERNETES_SERVICE_HOST a service variable of every pod), and,
  // before 1.36, writes back one byte of a non-ASCII character that follows a `$`; and a container cannot start with U+0000
  // in its environment. So each `$` is written as `$$`, and a request with a U+0000 is refused before any Job.
  describe('Job Mode Caller Text (#712, #629)', () => {
    const DOCS_URI_BASE = 'https://github.com/test-org/test-repo/blob/main/docs';

    test('should store a uri, content and metadata holding $$, $(NAME) and a lone $ exactly as sent (#712)', async () => {
      const token = uniqueToken();
      // The MCP tool has no uri pattern, so its uri can hold what Kubernetes would expand too.
      const uri = `${DOCS_URI_BASE}/job-dollar-$$-$(EMBEDDINGS_PROVIDER)-${token}.md`;
      const content = [
        `Shell process ids and dollar signs ${token}.`,
        'Run `echo $$` to print the id of the shell, or `echo $$$` for the id and a dollar.',
        'The provider is written $(EMBEDDINGS_PROVIDER) and the API host $(KUBERNETES_SERVICE_HOST).',
        'A price of $5, the variables $HOME and ${HOME}, an unclosed $( and dollars before $€ and $é.',
      ].join('\n');
      const snippet = 'echo $$ && echo $(EMBEDDINGS_PROVIDER) $€';

      try {
        const reply = await ingestThroughMcp({ uri, content, metadata: { snippet } });
        expect(reply.answer, `manageKnowledge ingest of ${uri}; MCP message: ${JSON.stringify(reply.rpc).slice(0, 600)}`).toMatchObject({
          success: true,
          chunksCreated: 1,
        });

        const search = await integrationTest.httpClient.get(
          `/api/v1/knowledge?q=${encodeURIComponent(`shell process ids ${token}`)}&limit=5&uriFilter=${encodeURIComponent(uri)}`
        );
        expect(search, `search of ${uri}: ${JSON.stringify(search).slice(0, 900)}`).toMatchObject({
          success: true,
          data: { chunks: [{ uri, content, metadata: { snippet } }] },
        });
      } finally {
        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
      }
    }, 300000);

    test('should count each $ twice against the byte limit: refuse 131,002 bytes that the Job would write as 131,102 (#712)', async () => {
      const token = uniqueToken();
      const uri = `${DOCS_URI_BASE}/job-dollar-limit-${token}.md`;
      // 130,900 bytes of markdown, a blank line and 100 dollars.
      const content = `${markdownOfBytes(130_900, SUBJECTS.kiln, token)}\n\n${'$'.repeat(100)}`;

      // A build that accepts the document stores it: delete it, so it cannot trip a later run's duplicate search.
      try {
        const reply = await putKnowledge({ uri, content });
        const jobs = await listIngestionJobsByUri(integrationTest, uri);

        expect({ status: reply.status, body: reply.body, jobCount: jobs.length }, `PUT of ${uri}`).toMatchObject({
          status: 400,
          body: {
            success: false,
            error: {
              code: 'INVALID_CONTENT',
              message: expect.stringContaining('each $ counts as two'),
              details: { contentLength: 131_002, contentBytes: 131_102, maxBytes: JOB_CONTENT_MAX_BYTES },
            },
          },
          jobCount: 0,
        });
      } finally {
        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
      }
    }, 180000);

    test('should refuse U+0000 in the content or the uri with INVALID_CONTENT naming the cause, and submit no Job (#629)', async () => {
      const token = uniqueToken();
      const contentUri = `${DOCS_URI_BASE}/job-nul-content-${token}.md`;
      const uriWithNul = `${DOCS_URI_BASE}/job-nul-uri-${token}-\u0000.md`;
      const prose = `A document of ordinary prose about tide tables, unique to the run ${token}.`;
      const content = `${prose}\u0000`;
      const contentRefusal = {
        code: 'INVALID_CONTENT',
        message: expect.stringContaining('U+0000 (NUL)'),
        contentLength: content.length,
        contentNulIndex: prose.length,
      };

      const rest = await putKnowledge({ uri: contentUri, content });
      const mcp = await ingestThroughMcp({ uri: contentUri, content });
      const mcpUri = await ingestThroughMcp({ uri: uriWithNul, content: prose });
      const jobs = [
        ...(await listIngestionJobsByUri(integrationTest, contentUri)),
        ...(await listIngestionJobsByUri(integrationTest, uriWithNul)),
      ];

      expect({ rest, mcp: mcp.answer, mcpUri: mcpUri.answer, jobs }).toMatchObject({
        rest: {
          status: 400,
          body: {
            success: false,
            error: {
              code: contentRefusal.code,
              message: contentRefusal.message,
              details: { contentLength: content.length, contentNulIndex: prose.length },
            },
          },
        },
        mcp: { success: false, error: { ...contentRefusal, operation: 'ingest' } },
        mcpUri: {
          success: false,
          error: {
            code: 'INVALID_CONTENT',
            operation: 'ingest',
            message: expect.stringMatching(/^The uri must not contain the character U\+0000 \(NUL\)/),
            uriNulIndex: uriWithNul.indexOf('\u0000'),
          },
        },
        jobs: [],
      });
    }, 180000);
  });

  describe('Complete Knowledge Base Workflow', () => {
    test('should complete full ingest → search → re-ingest (replaces) → delete workflow', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/workflow-${testId}.md`;

      // Multi-chunk content (3 chunks) - each paragraph ~600 chars, total ~1800+ chars
      // With chunkSize=1000 and overlap=200, this produces 3 chunks
      const originalParagraph1 = `Narwhal deployment patterns ${testId} enable seamless container orchestration across enterprise environments.
The narwhal controller reconciles desired state with actual state using sophisticated rolling update strategies.
Narwhal manages replica sets automatically for zero-downtime deployments in production systems worldwide.
This unique narwhal-based orchestration pattern provides self-healing capabilities for mission-critical applications.
The narwhal system integrates with various container runtimes seamlessly including Docker and containerd.
Teams using narwhal achieve consistent deployments across all environments from development to production.
Narwhal deployment configurations support advanced features like pod affinity, resource quotas, and priority classes.
The narwhal scheduler optimizes pod placement based on resource availability and custom scheduling policies.`;

      const originalParagraph2 = `Narwhal scaling strategies ${testId} improve application availability dramatically in cloud environments.
The narwhal autoscaler adjusts replicas based on CPU, memory metrics, and custom application metrics.
Narwhal supports both horizontal pod autoscaling and vertical pod autoscaling configurations natively.
Distributed narwhal deployments synchronize across cluster nodes automatically using leader election.
The narwhal scaling feature handles traffic spikes gracefully in production with configurable thresholds.
Applications using narwhal scaling see improved reliability under load with automatic failover support.
Narwhal scaling policies can be customized per workload type including batch jobs and long-running services.
The narwhal metrics server collects and aggregates resource utilization data for intelligent scaling decisions.`;

      const originalParagraph3 = `Narwhal networking capabilities ${testId} provide advanced service mesh integration for microservices.
The narwhal network plugin supports multiple CNI providers including Calico, Cilium, and Flannel seamlessly.
Narwhal ingress controllers manage external traffic routing with TLS termination and path-based routing.
Service discovery in narwhal environments uses CoreDNS for reliable name resolution across namespaces.
The narwhal network policies enforce security boundaries between pods with fine-grained access control rules.
Load balancing strategies in narwhal include round-robin, least-connections, and IP-hash algorithms.
Narwhal supports both layer 4 and layer 7 load balancing for different application requirements.
The narwhal service mesh integration enables observability, traffic management, and security features.`;

      const originalContent = `${originalParagraph1}\n\n${originalParagraph2}\n\n${originalParagraph3}`;
      const originalMetadata = { version: 1, testId };

      // Updated content for re-ingest - SHORTER content that produces only 2 chunks
      // This tests that auto-delete removes all 3 old chunks before inserting 2 new ones
      const updatedParagraph1 = `Narwhal deployment patterns ${testId} enable seamless container orchestration across enterprise environments.
The narwhal controller reconciles desired state with actual state using sophisticated rolling update strategies.
Narwhal manages replica sets automatically for zero-downtime deployments in production systems worldwide.
This unique narwhal-based orchestration pattern provides self-healing capabilities for mission-critical applications.
UPDATED: The narwhal system now supports canary deployments natively with traffic splitting capabilities.
Teams using narwhal achieve consistent deployments across all environments from development to production.
Narwhal deployment configurations support advanced features like pod affinity, resource quotas, and priority classes.
The narwhal scheduler optimizes pod placement based on resource availability and custom scheduling policies.`;

      const updatedParagraph2 = `Narwhal scaling strategies ${testId} improve application availability dramatically in cloud environments.
The narwhal autoscaler adjusts replicas based on CPU, memory metrics, and custom application metrics.
Narwhal supports both horizontal pod autoscaling and vertical pod autoscaling configurations natively.
UPDATED: Narwhal now includes predictive scaling based on historical patterns and machine learning models.
The narwhal scaling feature handles traffic spikes gracefully in production with configurable thresholds.
Applications using narwhal scaling see improved reliability under load with automatic failover support.
Narwhal scaling policies can be customized per workload type including batch jobs and long-running services.
The narwhal metrics server collects and aggregates resource utilization data for intelligent scaling decisions.`;

      const updatedContent = `${updatedParagraph1}\n\n${updatedParagraph2}`;
      const updatedMetadata = { version: 2, testId };

      // ============ STEP 1: INGEST documents ============
      // 1a: Multi-chunk document WITHOUT sourceIdentifier (serves as control for deleteBySource)
      const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content: originalContent,
        metadata: originalMetadata,
      });

      expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
        success: true,
        data: {
          uri: testUri,
          chunksCreated: 3,
          message: 'Successfully ingested document into 3 chunks',
        },
      });

      // 1b: Documents WITH sourceIdentifier (for deleteBySource test)
      const sourceIdentifier = `default/test-source-${testId}`;
      const sourceDoc1Uri = `https://github.com/test-org/test-repo/blob/main/docs/source-doc1-${testId}.md`;
      const sourceDoc2Uri = `https://github.com/test-org/test-repo/blob/main/docs/source-doc2-${testId}.md`;

      // Deduplication rejects new ingests whose content is >90% similar to
      // something already stored (globally, not scoped to URI) as
      // DUPLICATE_CONTENT -- see kb-deduplication.test.ts. These two source
      // docs must therefore describe genuinely different subjects (not just
      // swap one word) or the second ingest silently gets rejected and never
      // makes it into the vector store, so assert success on both.
      const sourceDoc1Response = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: sourceDoc1Uri,
        content: `Narwhal source document ${testId} covering firewall configuration and VLAN segmentation for enterprise network security policies enforced across data center perimeter devices, tagged with sourceIdentifier for bulk deletion testing.`,
        metadata: { sourceIdentifier, testId },
      });
      expect(sourceDoc1Response.success, 'sourceDoc1 ingest should succeed').toBe(true);

      const sourceDoc2Response = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: sourceDoc2Uri,
        content: `Narwhal source document ${testId} covering database replication lag monitoring and automated failover procedures for high-availability relational database clusters, tagged with sourceIdentifier for bulk deletion testing.`,
        metadata: { sourceIdentifier, testId },
      });
      expect(sourceDoc2Response.success, 'sourceDoc2 ingest should succeed').toBe(true);

      // ============ STEP 2: SEARCH - verify semantic search works ============
      // First test with semantically related terms (NOT exact keywords)
      // Content: "narwhal deployment patterns", "container orchestration", "rolling updates"
      // Query: "container management application deployment" (related concepts)
      const semanticSearchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent('container management application deployment orchestration')}&limit=10`
      );

      expect(semanticSearchResponse).toMatchObject({
        success: true,
        data: {
          chunks: expect.any(Array),
        },
      });

      const semanticResult = semanticSearchResponse.data;
      expect(semanticResult.chunks.length).toBeGreaterThan(0);

      // Verify our test document appears in results (may not be first due to other test data
      // concurrently ingested by other tests sharing this collection) and assert match
      // quality against OUR chunk specifically, not semanticResult.chunks[0] -- the global
      // top-1 result across the whole shared collection is not guaranteed to be ours, and
      // asserting on it made this test flake once enough concurrent test data existed.
      const ourChunks = semanticResult.chunks.filter((c: { uri: string }) => c.uri === testUri);
      expect(ourChunks.length).toBeGreaterThan(0);
      expect(ourChunks[0].matchType).toBe('semantic');
      expect(ourChunks[0].score).toBeGreaterThanOrEqual(0.5);

      // Test with uriFilter for exact document isolation
      const filteredSearchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent('deployment scaling orchestration')}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );

      expect(filteredSearchResponse.data.chunks.length).toBeGreaterThan(0);
      // All results should be from our test URI
      filteredSearchResponse.data.chunks.forEach((chunk: { uri: string }) => {
        expect(chunk.uri).toBe(testUri);
      });

      // Search with limit=1 should respect the limit
      const limitedSearch = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent('deployment scaling')}&limit=1&uriFilter=${encodeURIComponent(testUri)}`
      );
      expect(limitedSearch.data.chunks.length).toBeLessThanOrEqual(1);

      // ============ STEP 4: RE-INGEST - update with SHORTER content (auto-deletes old chunks first) ============
      // CRITICAL TEST: Original had 3 chunks, updated content produces only 2 chunks
      // Auto-delete-before-ingest should remove all 3 old chunks, then insert 2 new ones

      // 4a: Verify we have 3 chunks BEFORE re-ingest
      const searchBeforeReIngest = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );
      const chunksBeforeReIngest = searchBeforeReIngest.data.chunks;
      expect(chunksBeforeReIngest.length, 'Should have 3 chunks before re-ingest').toBe(3);

      // 4b: Re-ingest with shorter content (2 chunks instead of 3).
      // PUT (not POST) because the URI already exists: PUT upserts by
      // deleting the existing exact-URI match first; POST would 409
      // DUPLICATE_URI against the same document.
      const reIngestResponse = await integrationTest.httpClient.put('/api/v1/knowledge', {
        uri: testUri,
        content: updatedContent,
        metadata: updatedMetadata,
      });

      expect(reIngestResponse).toMatchObject({
        success: true,
        data: {
          uri: testUri,
          chunksCreated: 2,
        },
      });

      // 4c: Verify we have exactly 2 chunks AFTER re-ingest (old 3 deleted, new 2 inserted)
      const searchAfterReIngest = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );
      const chunksAfterReIngest = searchAfterReIngest.data.chunks;
      expect(
        chunksAfterReIngest.length,
        `Auto-delete bug: Expected 2 chunks after re-ingest, but found ${chunksAfterReIngest.length}. ` +
        `Old chunks may not have been deleted before inserting new ones.`
      ).toBe(2);

      // 4d: Verify source docs (different URIs) are NOT affected by re-ingest
      const sourceDoc1Search = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal source document ${testId}`)}&limit=5&uriFilter=${encodeURIComponent(sourceDoc1Uri)}`
      );
      expect(
        sourceDoc1Search.data.chunks.length,
        'Source doc 1 should NOT be affected by re-ingesting testUri'
      ).toBeGreaterThan(0);

      const sourceDoc2Search = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal source document ${testId}`)}&limit=5&uriFilter=${encodeURIComponent(sourceDoc2Uri)}`
      );
      expect(
        sourceDoc2Search.data.chunks.length,
        'Source doc 2 should NOT be affected by re-ingesting testUri'
      ).toBeGreaterThan(0);

      // ============ STEP 5: DELETE BY SOURCE - HTTP endpoint for bulk cleanup ============
      // Verify all docs (control + source) are searchable before deleteBySource
      const searchBeforeDeleteBySource = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal ${testId}`)}&limit=10`
      );

      const allTestUris = [testUri, sourceDoc1Uri, sourceDoc2Uri];
      const chunksBeforeSourceDelete = searchBeforeDeleteBySource.data.chunks.filter(
        (c: { uri: string }) => allTestUris.includes(c.uri)
      );
      expect(chunksBeforeSourceDelete.length).toBeGreaterThanOrEqual(4); // 2 from testUri (after re-ingest) + 2 source docs

      // List documents through the new REST endpoint, filtered to the shared source identifier
      const listDocumentsResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge/documents?sourceIdentifier=${encodeURIComponent(sourceIdentifier)}`
      );

      expect(listDocumentsResponse).toMatchObject({
        success: true,
        data: {
          documents: expect.any(Array),
          totalDocuments: 2,
          sourceIdentifier,
        },
      });

      expect(listDocumentsResponse.data.documents).toHaveLength(2);
      expect(
        listDocumentsResponse.data.documents.map((doc: { uri: string }) => doc.uri).sort()
      ).toEqual([sourceDoc1Uri, sourceDoc2Uri].sort());
      listDocumentsResponse.data.documents.forEach((doc: { chunkCount: number; totalChunks: number }) => {
        expect(doc.chunkCount).toBeGreaterThan(0);
        expect(doc.totalChunks).toBeGreaterThanOrEqual(doc.chunkCount);
      });

      // Call DELETE /api/v1/knowledge/source/:sourceIdentifier (URL-encode the /)
      const encodedSourceId = encodeURIComponent(sourceIdentifier);
      const deleteBySourceResponse = await integrationTest.httpClient.delete(
        `/api/v1/knowledge/source/${encodedSourceId}`
      );

      expect(deleteBySourceResponse, `DeleteBySource: ${JSON.stringify(deleteBySourceResponse, null, 2)}`).toMatchObject({
        success: true,
        data: {
          sourceIdentifier,
          chunksDeleted: 2, // Only the 2 source docs (1 chunk each)
        },
      });

      // Verify: source docs deleted, control doc (testUri) remains
      const searchAfterDeleteBySource = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal ${testId}`)}&limit=10`
      );

      // Source docs should be gone
      const sourceDocsAfter = searchAfterDeleteBySource.data.chunks.filter(
        (c: { uri: string }) => c.uri === sourceDoc1Uri || c.uri === sourceDoc2Uri
      );
      expect(sourceDocsAfter, 'Source docs should be deleted by deleteBySource').toHaveLength(0);

      // Control doc (testUri, no sourceIdentifier) should still exist
      const controlDocsAfter = searchAfterDeleteBySource.data.chunks.filter(
        (c: { uri: string }) => c.uri === testUri
      );
      expect(controlDocsAfter.length, 'Control doc without sourceIdentifier should survive deleteBySource').toBeGreaterThan(0);

      // ============ STEP 6: DELETE BY URI - remove control document ============
      // deleteByUri is an unconditional hard delete across every version
      // (PRD #108 Milestone 6 non-goal: deleteByUri/deleteAll semantics are
      // unchanged) -- it removes the original 3 chunks (now-retired version
      // 1, kept rather than deleted by the re-ingest above) plus the 2
      // active version-2 chunks, not just the currently-active 2.
      const deleteResponse = await integrationTest.httpClient.delete(
        `/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`
      );

      expect(deleteResponse, `Delete: ${JSON.stringify(deleteResponse, null, 2)}`).toMatchObject({
        success: true,
        data: {
          uri: testUri,
          chunksDeleted: 5,
        },
      });

      // ============ STEP 7: VERIFY DELETION via uriFilter search ============
      // Search with uriFilter targeting deleted URI should return empty results
      // This is reliable because testUri includes unique testId, so no interference from concurrent tests
      const searchAfterDelete = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent('deployment scaling orchestration')}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );

      // CRITICAL: Verify the specific chunks we deleted are actually gone
      // If this fails, it means delete reported success but chunks are still in the index
      expect(
        searchAfterDelete.data.chunks,
        `Delete bug: Expected 0 chunks for deleted URI, but found ${searchAfterDelete.data.chunks.length}. ` +
        `Delete reported ${deleteResponse.data.chunksDeleted} chunks deleted but they still exist. ` +
        `Chunk IDs found: ${JSON.stringify(searchAfterDelete.data.chunks.map((c: { id: string }) => c.id))}`
      ).toHaveLength(0);

      // ============ STEP 8: DELETE non-existent URI/source returns 0 ============
      const nonExistentUri = `https://github.com/test-org/test-repo/blob/main/docs/never-existed-${testId}.md`;
      const deleteNonExistent = await integrationTest.httpClient.delete(
        `/api/v1/knowledge?uri=${encodeURIComponent(nonExistentUri)}`
      );

      expect(deleteNonExistent).toMatchObject({
        success: true,
        data: {
          uri: nonExistentUri,
          chunksDeleted: 0,
        },
      });

      // Non-existent source identifier also returns 0
      const nonExistentSource = `nonexistent/source-${testId}`;
      const encodedNonExistent = encodeURIComponent(nonExistentSource);
      const deleteNonExistentSource = await integrationTest.httpClient.delete(
        `/api/v1/knowledge/source/${encodedNonExistent}`
      );

      expect(deleteNonExistentSource).toMatchObject({
        success: true,
        data: {
          sourceIdentifier: nonExistentSource,
          chunksDeleted: 0,
        },
      });
    }, 300000);

    // PRD #108 Milestone 1: "Frontmatter extraction wired into ingestion" --
    // chunk 0 must no longer contain the raw YAML frontmatter block. Today
    // (pre-implementation) knowledge.ts's RecursiveCharacterTextSplitter
    // chunks the raw content verbatim, so this is expected to fail (RED)
    // until ingestKnowledgeDocument() strips frontmatter before chunking.
    test('should strip leading YAML frontmatter from chunk 0 before chunking, leaving non-frontmatter content untouched', async () => {
      const testId = Date.now();

      // ============ POSITIVE CASE: leading frontmatter is stripped from chunk 0 ============
      const frontmatterUri = `https://github.com/test-org/test-repo/blob/main/docs/frontmatter-${testId}.md`;
      const frontmatterTitle = `Frontmatter Extraction Fixture ${testId}`;
      const frontmatterBody = `Frontmatter extraction body content ${testId} describes narwhal policy enforcement across isolated network segments without any YAML markers of its own.`;
      const frontmatterContent = `---
type: kb-index
title: ${frontmatterTitle}
description: Fixture document used to verify frontmatter stripping before chunking.
tags: [test]
timestamp: '2026-09-07'
scope: internal
---

${frontmatterBody}`;

      const frontmatterIngestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: frontmatterUri,
        content: frontmatterContent,
      });

      expect(
        frontmatterIngestResponse,
        `Ingest: ${JSON.stringify(frontmatterIngestResponse, null, 2)}`
      ).toMatchObject({
        success: true,
        data: {
          uri: frontmatterUri,
          chunksCreated: expect.any(Number),
        },
      });

      const frontmatterSearch = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal policy enforcement ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(frontmatterUri)}`
      );
      const frontmatterChunk0 = frontmatterSearch.data.chunks.find(
        (c: { chunkIndex: number }) => c.chunkIndex === 0
      );
      expect(
        frontmatterChunk0,
        `Chunks: ${JSON.stringify(frontmatterSearch.data.chunks, null, 2)}`
      ).toBeDefined();

      // Stored chunk 0 content must not start with the frontmatter delimiter...
      expect(frontmatterChunk0.content.startsWith('---')).toBe(false);
      // ...and must not contain the raw YAML block itself (known frontmatter-only field values).
      expect(frontmatterChunk0.content).not.toContain(frontmatterTitle);
      expect(frontmatterChunk0.content).not.toContain('type: kb-index');
      // The body text itself must still be present -- proves the body was
      // chunked, not silently dropped along with the frontmatter.
      expect(frontmatterChunk0.content).toContain(frontmatterBody.slice(0, 50));

      // ============ NEGATIVE CASE: content with NO leading frontmatter is a no-op ============
      const plainUri = `https://github.com/test-org/test-repo/blob/main/docs/plain-${testId}.md`;
      const plainContent = `Plain narwhal rollout document ${testId} contains no YAML frontmatter block at all, only ordinary body text describing staged rollout procedures.`;

      const plainIngestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: plainUri,
        content: plainContent,
      });

      expect(plainIngestResponse, `Ingest: ${JSON.stringify(plainIngestResponse, null, 2)}`).toMatchObject({
        success: true,
        data: {
          uri: plainUri,
          chunksCreated: 1,
        },
      });

      const plainSearch = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`narwhal rollout procedures ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(plainUri)}`
      );
      const plainChunk0 = plainSearch.data.chunks.find((c: { chunkIndex: number }) => c.chunkIndex === 0);
      expect(plainChunk0, `Chunks: ${JSON.stringify(plainSearch.data.chunks, null, 2)}`).toBeDefined();
      expect(plainChunk0.content).toBe(plainContent);

      // Cleanup
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(frontmatterUri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(plainUri)}`);
    }, 120000);
  });

  describe('Ingestion-Time Frontmatter Validation', () => {
    // PRD #108 Milestone 2: ingestion SHALL run the same frontmatter validation enforced in CI
    // before writing any chunk, per openspec/specs/okf-frontmatter-schema/spec.md's "Frontmatter
    // validation runs at ingestion time, not only in CI" requirement. Not yet wired into
    // ingestKnowledgeDocument() (task 2.2) -- these two
    // cases pin the target behavior and are expected to fail until then (task 2.1).

    test('should ingest a document whose frontmatter satisfies the extended OKF schema', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-scope-valid-${testId}.md`;

      const content = `---
type: intent-resolution-config
title: Frontmatter Validation Test ${testId}
description: Integration test document exercising the extended OKF frontmatter schema
tags: [test, okf-schema]
timestamp: '2026-09-07'
domain: test-domain
schema: '1'
scope: internal
service: [surgical-connectivity]
---

Valid frontmatter body content ${testId} describing surgical-slice connectivity resolution for ingestion-time schema validation testing.`;

      const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content,
      });

      expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
        success: true,
        data: {
          uri: testUri,
          chunksCreated: expect.any(Number),
        },
      });
      expect(ingestResponse.data.chunksCreated).toBeGreaterThan(0);

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 60000);

    test('should reject re-ingestion with an invalid scope value without disturbing previously ingested valid chunks', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-scope-invalid-${testId}.md`;

      const validContent = `---
type: intent-resolution-config
title: Frontmatter Validation Test ${testId}
description: Integration test document exercising the extended OKF frontmatter schema
tags: [test, okf-schema]
timestamp: '2026-09-07'
domain: test-domain
schema: '1'
scope: internal
service: [surgical-connectivity]
---

ORIGINAL VALID CONTENT MARKER ${testId} describing surgical-slice connectivity resolution for ingestion-time schema validation testing.`;

      // Step 1: ingest a valid document first.
      const initialIngestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content: validContent,
      });

      expect(
        initialIngestResponse,
        `Initial ingest: ${JSON.stringify(initialIngestResponse, null, 2)}`
      ).toMatchObject({
        success: true,
        data: {
          uri: testUri,
          chunksCreated: expect.any(Number),
        },
      });
      const originalChunksCreated = initialIngestResponse.data.chunksCreated;
      expect(originalChunksCreated).toBeGreaterThan(0);

      // The Jobs that carry this URI before the rejected re-ingest of Step 2. Step 1's valid ingest ran as a Job (the chart sets
      // KNOWLEDGE_INGESTION_MODE=job), so this list is not empty: that shows the lookup can see this URI's Jobs, which is what
      // makes "no new Job" in Step 2b mean something. listIngestionJobsByUri throws when kubectl fails.
      const jobsBeforeRejection = await listIngestionJobsByUri(integrationTest, testUri);
      expect(
        jobsBeforeRejection,
        `Expected the Job of Step 1's valid ingest to carry KNOWLEDGE_INGESTION_URI=${testUri}; without it the lookup cannot see this URI's Jobs`
      ).not.toHaveLength(0);

      // Step 2: attempt to re-ingest the same URI with an invalid scope value.
      // PUT (not POST) because the URI already exists -- POST against an existing exact-URI match
      // 409s as DUPLICATE_URI (see the "Complete Knowledge Base Workflow" test's re-ingest step
      // above); PUT is the upsert path this scenario needs to exercise.
      const invalidContent = `---
type: intent-resolution-config
title: Frontmatter Validation Test ${testId}
description: Integration test document exercising the extended OKF frontmatter schema
tags: [test, okf-schema]
timestamp: '2026-09-07'
domain: test-domain
schema: '1'
scope: secret
service: [surgical-connectivity]
---

UPDATED INVALID CONTENT MARKER ${testId} describing surgical-slice connectivity resolution for ingestion-time schema validation testing.`;

      const rejectionStartTime = Date.now();
      const invalidIngestResponse = await integrationTest.httpClient.put('/api/v1/knowledge', {
        uri: testUri,
        content: invalidContent,
      });
      const rejectionElapsedMs = Date.now() - rejectionStartTime;

      expect(
        invalidIngestResponse,
        `Invalid re-ingest should have been rejected but got: ${JSON.stringify(invalidIngestResponse, null, 2)}`
      ).toMatchObject({
        success: false,
        error: {
          message: expect.stringContaining('scope'),
        },
      });

      // Step 2b (Codex CR-006): prove the fast-fail path never submitted a
      // Kubernetes Job for this rejected attempt -- not just that an error
      // eventually came back. This cluster runs KNOWLEDGE_INGESTION_MODE=job
      // (see the "Job Mode Workflow" describe block above), so handleIngestOperation()
      // validates frontmatter synchronously and returns before ever calling
      // runKnowledgeIngestionJob() (src/tools/manage-knowledge.ts ~line 150-179).
      // The Jobs are found by the exact KNOWLEDGE_INGESTION_URI they carry, which is
      // unique to this run, and not by a name computed here: a Job's name is built from
      // the request id that the manageKnowledge tool handler mints for itself
      // (src/interfaces/mcp.ts), not from the REST response's meta.requestId, so a name
      // computed from that response never matches a real Job and the check passes
      // whatever the server did (GitHub #634). The rejected PUT leaves the Job of
      // Step 1 in place (same URI) but must add none; listIngestionJobsByUri throws
      // when kubectl fails, so an empty difference is not a kubectl failure.
      const jobsAfterRejection = await listIngestionJobsByUri(integrationTest, testUri);
      const jobsSubmittedByRejection = jobsAfterRejection
        .map((job) => job.name)
        .filter((name) => !jobsBeforeRejection.some((before) => before.name === name));
      expect(
        jobsSubmittedByRejection,
        `Expected no new Kubernetes Job carrying KNOWLEDGE_INGESTION_URI=${testUri} after the rejected (invalid frontmatter) ` +
          `ingest attempt -- one would prove the fast-fail validation path let a Job through anyway. ` +
          `Jobs before: ${JSON.stringify(jobsBeforeRejection.map((job) => job.name))}; after: ${JSON.stringify(jobsAfterRejection.map((job) => job.name))}`
      ).toEqual([]);
      // Corroborating evidence: the rejection also returned near-instantly, nowhere
      // close to the multi-second-to-minute Job create+schedule+wait+complete cycle
      // seen in the "Job Mode Workflow" test above.
      expect(
        rejectionElapsedMs,
        `Rejection took ${rejectionElapsedMs}ms -- expected a fast synchronous validation failure, not a Job wait`
      ).toBeLessThan(10000);

      // Step 3: verify the previously-valid chunks SURVIVED the rejected
      // re-ingest, and no chunk of the *invalid* content was written. Before
      // PRD #108 Milestone 6, this was a known, tracked limitation -- see
      // the "[Risk] A PUT re-ingest with invalid frontmatter can still
      // destroy the previously-valid chunks" entry in
      // openspec/changes/archive/2026-09-11-okf-schema-extension/design.md:
      // rest-api.ts's PUT-as-upsert handler used to delete a URI's existing
      // chunks *before* calling ingestKnowledgeDocument() at all, outside
      // Milestone 2's validateFrontmatter() wiring entirely, so a rejected
      // re-ingest still destroyed the old valid content. Milestone 6 removed
      // that pre-delete -- ingestKnowledgeDocument() now handles replacement
      // itself via version-aware cutover, and frontmatter validation runs
      // before that cutover ever reads or writes anything -- so a rejected
      // re-ingest attempt now leaves the previous version completely
      // untouched, closing this risk as a side effect of the versioning
      // change (openspec/changes/archive/2026-09-18-okf-document-lifecycle-versioning/design.md).
      const searchAfterRejectedIngest = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`connectivity resolution ${testId}`)}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );

      expect(searchAfterRejectedIngest).toMatchObject({
        success: true,
        data: { chunks: expect.any(Array) },
      });

      const chunksAfterRejectedIngest = searchAfterRejectedIngest.data.chunks;
      expect(
        chunksAfterRejectedIngest.length,
        `Expected the original ${originalChunksCreated} chunk(s) for ${testUri} to survive a rejected re-ingest ` +
          `through the REST PUT path (Milestone 6 closed the pre-delete risk), found ${chunksAfterRejectedIngest.length}`
      ).toBe(originalChunksCreated);

      chunksAfterRejectedIngest.forEach((chunk: { content: string }) => {
        expect(chunk.content).not.toContain(`UPDATED INVALID CONTENT MARKER ${testId}`);
        expect(chunk.content).toContain(`ORIGINAL VALID CONTENT MARKER ${testId}`);
      });

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 60000);

    // GitHub issue #633: a uri has no length limit of its own below the request body cap, so the server writes and
    // answers at most its first 2,048 characters. Read back from the server pod's real log, in Job mode.
    test('should ingest a document with a long uri, refuse invalid frontmatter for it, and write only the first 2,048 characters of it', async () => {
      const since = new Date(Date.now() - 1_000).toISOString();
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/long-uri-${testId}/${'u'.repeat(3_000)}.md`;
      const cutUri = testUri.slice(0, 2_048);
      const overCut = testUri.slice(0, 2_049);

      // The document is deleted however the test ends: a leftover one is similar enough to the next run's to be refused.
      try {
        // Positive: the ingest itself keeps the whole uri.
        const ingested = await integrationTest.httpClient.put('/api/v1/knowledge', {
          uri: testUri,
          content: `Long uri fixture ${testId}: pelican quota reconciliation across northern harbour depots happens every second Thursday.`,
        });
        expect(ingested).toMatchObject({ success: true, data: { uri: testUri, chunksCreated: 1 } });

        // The ingest Job's pod log, its result line included, holds the cut uri too.
        const [job] = await listIngestionJobsByUri(integrationTest, testUri);
        const jobLog = await integrationTest.kubectlStrict(`logs -n ${INGESTION_JOB_NAMESPACE} job/${job.name} --tail=-1`);
        const linesWithUri = jobLog.split('\n').filter((line) => line.includes(`long-uri-${testId}`));
        expect({
          resultLineHoldsCutUri: linesWithUri.some((line) => line.startsWith('{') && line.includes(`"uri":"${cutUri}"`)),
          linesOverTheCut: linesWithUri.filter((line) => line.includes(overCut)).map((line) => line.slice(0, 120)),
        }).toMatchObject({ resultLineHoldsCutUri: true, linesOverTheCut: [] });

        // Negative: the frontmatter refusal holds the cut uri, not the whole one.
        const refused = await integrationTest.httpClient.put('/api/v1/knowledge', {
          uri: testUri,
          content: `---\nlifecycle-state: not-a-state\n---\nRefused long uri fixture ${testId}: this body is never stored by the server.`,
        });
        expect(refused).toMatchObject({
          success: false,
          error: { code: 'INGEST_ERROR', message: expect.stringContaining(`Invalid frontmatter in document: ${cutUri} (`) },
        });
        expect(JSON.stringify(refused)).not.toContain(overCut);

        // The last of these lines may reach the pod's log a moment after the answer. The reads are strict, so a failed one
        // cannot pass as "no line holds it"; they are made before the delete below, whose request line holds its query.
        const expected = [
          'Processing knowledge ingest request',
          'Submitting knowledge ingestion as Kubernetes Job',
          'Knowledge ingestion job completed',
          'Knowledge ingest request completed',
          'Frontmatter failed OKF schema validation',
        ];
        let lines: string[] = [];
        for (let attempt = 0; attempt < 10 && !expected.every((message) => lines.some((line) => line.includes(message))); attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
          const output = await integrationTest.kubectlStrict(
            `logs -n ${INGESTION_JOB_NAMESPACE} -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server --tail=-1 --since-time=${since}`
          );
          lines = output.split('\n').filter((line) => line.includes(`long-uri-${testId}`));
        }
        expect({
          messagesMissing: expected.filter((message) => !lines.some((line) => line.includes(message))),
          linesOverTheCut: lines.filter((line) => line.includes(overCut)).map((line) => line.slice(0, 120)),
        }).toMatchObject({ messagesMissing: [], linesOverTheCut: [] });
      } finally {
        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
      }
    }, 180000);
  });

  describe('OKF Payload Metadata (Milestone 3)', () => {
    // PRD #108 Milestone 3 (openspec/changes/archive/2026-09-10-okf-qdrant-payload-metadata):
    // ingestKnowledgeDocument()'s Qdrant payload construction (src/core/knowledge-ingestion.ts,
    // still only content/uri/metadata/checksum/ingestedAt/chunkIndex/totalChunks/extractedPolicyIds
    // as of this test's authoring) does not yet promote domain/scope/service/trustLevel/
    // lifecycleState/constraints to top-level payload keys -- these two cases pin the target
    // behavior from specs/okf-payload-metadata/spec.md and are expected to fail (RED) until
    // task 2.2 implements the field population.

    test('should store domain/scope/service/trustLevel/lifecycleState/constraints as top-level Qdrant payload fields for a document with full OKF frontmatter', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-payload-fields-${testId}.md`;

      const content = `---
type: intent-resolution-config
title: OKF Payload Metadata Test ${testId}
description: Integration test document exercising first-class OKF payload fields
tags: [test, okf-payload-metadata]
timestamp: '2026-09-07'
domain: surgical-slice
schema: '1'
scope: internal
service: [surgical-connectivity]
trust-level: authoritative
lifecycle-state: active
constraints:
  availability: 0.99999
---

OKF payload metadata body content ${testId} describing surgical-slice connectivity resolution for direct Qdrant payload verification.`;

      // Bypass searchKnowledgeBase()/KnowledgeSearchResultItem entirely (it doesn't
      // surface these fields even once implemented -- that's Milestone 4's job) and
      // inspect the raw Qdrant payload directly.
      const payloads = await ingestAndScroll(integrationTest, testUri, content);

      for (const payload of payloads) {
        expect(
          payload,
          `Raw Qdrant payload (chunkIndex ${payload.chunkIndex}) missing first-class OKF fields: ${JSON.stringify(payload, null, 2)}`
        ).toMatchObject({
          domain: 'surgical-slice',
          scope: 'internal',
          service: ['surgical-connectivity'],
          trustLevel: 'authoritative',
          lifecycleState: 'active',
          constraints: { availability: 0.99999 },
        });

        // These must be top-level siblings of `metadata`, not nested inside it --
        // the existing `metadata` blob already carries the frontmatter fields
        // under their original kebab-case names (Milestone 2, unaffected by this
        // change), so this also pins that the new fields are additive, not a
        // rename/move of what's already in `metadata`.
        expect(payload).toHaveProperty('metadata');
      }

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 60000);

    test('should NOT add any frontmatter-derived OKF payload fields for frontmatter-less content (schema-boundary negative case)', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-payload-no-frontmatter-${testId}.md`;
      const content = `Plain narwhal payload boundary document ${testId} contains no YAML frontmatter block at all, only ordinary body text describing generic schema-agnostic content.`;

      const payloads = await ingestAndScroll(integrationTest, testUri, content);

      for (const payload of payloads) {
        const message = `Frontmatter-less content must not receive any frontmatter-derived OKF payload fields, found: ${JSON.stringify(payload, null, 2)}`;
        expect(payload, message).not.toHaveProperty('domain');
        expect(payload, message).not.toHaveProperty('scope');
        expect(payload, message).not.toHaveProperty('service');
        expect(payload, message).not.toHaveProperty('trustLevel');
        expect(payload, message).not.toHaveProperty('constraints');
        // lifecycleState/version are NOT frontmatter-derived (Milestone 6) --
        // every ingested chunk gets them regardless of frontmatter presence.
        expect(payload.lifecycleState, message).toBe('active');
        expect(payload.version, message).toBe(1);
      }

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 60000);

    test('should store the Milestone 2 defaults (trustLevel: authoritative, lifecycleState: active) when trust-level/lifecycle-state are omitted from frontmatter', async () => {
      // CR-001 (Cross-Agent Review Protocol finding against PR #116):
      // openspec/specs/okf-frontmatter-schema/spec.md:47-75
      // (Milestone 2) defines the *effective* value of an undeclared trust-level/
      // lifecycle-state as authoritative/active -- these are documented defaults, not
      // "field doesn't apply". buildOkfPayloadFields() in src/core/knowledge-ingestion.ts
      // currently uses `!== undefined` with no default fallback, so a document that
      // legitimately omits these optional keys stores NEITHER field in its Qdrant
      // payload at all. Per specs/okf-payload-metadata/spec.md:9-14, only fields
      // *without* a Milestone 2 default may be absent when undeclared --
      // trust-level/lifecycle-state are not in that category, so this must fail (RED)
      // until CR-001 is fixed.
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-payload-fields-default-${testId}.md`;

      const content = `---
type: intent-resolution-config
title: OKF Payload Metadata Default Test ${testId}
description: Integration test document that omits trust-level and lifecycle-state
tags: [test, okf-payload-metadata]
timestamp: '2026-09-09'
domain: surgical-slice
schema: '1'
scope: internal
service: [surgical-connectivity]
---

OKF payload metadata default body content ${testId} describing surgical-slice connectivity resolution without declaring trust-level or lifecycle-state, to verify the Milestone 2 defaults are populated in the Qdrant payload.`;

      const payloads = await ingestAndScroll(integrationTest, testUri, content);

      for (const payload of payloads) {
        expect(
          payload,
          `Raw Qdrant payload (chunkIndex ${payload.chunkIndex}) missing Milestone 2 default OKF fields: ${JSON.stringify(payload, null, 2)}`
        ).toMatchObject({
          domain: 'surgical-slice',
          scope: 'internal',
          service: ['surgical-connectivity'],
          trustLevel: 'authoritative',
          lifecycleState: 'active',
        });
      }

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 60000);
  });

  describe('Metadata-Filtered Search (Milestone 4)', () => {
    // PRD #108 Milestone 4 (openspec/specs/okf-metadata-filtered-search/spec.md,
    // design rationale in openspec/changes/archive/2026-09-10-okf-metadata-filtered-search/):
    // askQueries/`/api/v1/nlp/queries` now accepts an optional metadataFilter
    // alongside its existing query/limit/uriFilter. These cases exercise the
    // filter end-to-end through the real REST endpoint, ingestion, and Qdrant
    // -- not just the unit-level clause construction already covered by
    // tests/unit/tools/knowledge-filter.test.ts and
    // manage-knowledge-search-filter.test.ts.

    test('a domain metadataFilter excludes a document with a different domain from askQueries results', async () => {
      const testId = Date.now();
      const matchingUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-filter-match-${testId}.md`;
      const nonMatchingUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-filter-nomatch-${testId}.md`;

      const matchingContent = `---
type: intent-resolution-config
title: OKF Filter Match Test ${testId}
description: Milestone 4 metadata filter integration test — matching domain
tags: [test, okf-metadata-filter]
timestamp: '2026-09-10'
domain: network-filter-test-${testId}
schema: '1'
scope: internal
service: [surgical-connectivity]
---

Surgical connectivity resolution facts for the matching-domain fixture ${testId}, describing the network-filter-test domain's own configuration.`;

      const nonMatchingContent = `---
type: intent-resolution-config
title: OKF Filter Non-Match Test ${testId}
description: Milestone 4 metadata filter integration test — non-matching domain
tags: [test, okf-metadata-filter]
timestamp: '2026-09-10'
domain: other-filter-test-${testId}
schema: '1'
scope: internal
service: [surgical-connectivity]
---

Surgical connectivity resolution facts for the non-matching-domain fixture ${testId}, describing the other-filter-test domain's own configuration.`;

      await integrationTest.httpClient.post('/api/v1/knowledge', { uri: matchingUri, content: matchingContent });
      await integrationTest.httpClient.post('/api/v1/knowledge', { uri: nonMatchingUri, content: nonMatchingContent });

      // Establish BOTH fixtures are indexed and searchable (via an
      // unfiltered query) before ever issuing the filtered assertion below.
      // Confirmed live 2026-09-13 (CI run 34761349296, base-group-1) that an
      // askQueries call issued immediately after ingest can race Qdrant's
      // own indexing under this file's describe.concurrent write load and
      // miss a just-ingested point -- the same class of eventual-consistency
      // gap already fixed for the "retired document" test's direct Qdrant
      // scroll (setLifecycleStateByUri) above. Retrying only the *filtered*
      // query here would not be enough (codex review CR-001, PR #132): if
      // nonMatchingUri simply hadn't been indexed yet, it would also be
      // absent from a filtered response for a reason that has nothing to do
      // with the domain filter, so a regression that silently ignores
      // metadataFilter could still pass. Confirming both are searchable
      // first makes the later `not.toContain(nonMatchingUri)` assertion
      // actually test the filter, not indexing lag.
      let readySourceUris: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        const readyResponse = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
          query: `surgical connectivity resolution facts ${testId}`,
          limit: 20,
        });
        readySourceUris = (readyResponse.data.sources ?? []).map((s: { uri: string }) => s.uri);
        if (readySourceUris.includes(matchingUri) && readySourceUris.includes(nonMatchingUri)) break;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      expect(readySourceUris, `Unfiltered readiness-check sources: ${JSON.stringify(readySourceUris)}`).toContain(matchingUri);
      expect(readySourceUris, `Unfiltered readiness-check sources: ${JSON.stringify(readySourceUris)}`).toContain(nonMatchingUri);

      // Both fixtures are confirmed searchable -- one filtered query now
      // genuinely tests the domain filter, not indexing lag.
      const filteredResponse = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: `surgical connectivity resolution facts ${testId}`,
        limit: 20,
        metadataFilter: { domain: `network-filter-test-${testId}` },
      });
      expect(filteredResponse, `Filtered askQueries response: ${JSON.stringify(filteredResponse, null, 2)}`).toMatchObject({
        success: true,
      });
      const filteredSourceUris = (filteredResponse.data.sources ?? []).map((s: { uri: string }) => s.uri);
      expect(filteredSourceUris, `Filtered sources: ${JSON.stringify(filteredSourceUris)}`).toContain(matchingUri);
      expect(filteredSourceUris).not.toContain(nonMatchingUri);

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(matchingUri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(nonMatchingUri)}`);
    }, 300000);

    test('an invalid metadataFilter returns a 400 INVALID_FILTER error via askQueries, not a 500', async () => {
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: 'What is the availability target?',
        metadataFilter: { owner: 'team-a' },
      });

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_FILTER',
          message: expect.any(String),
        },
      });
    });

    test('a retired document is excluded from default retrieval, but included when explicitly filtered for', async () => {
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/okf-retired-${testId}.md`;
      const content = `---
type: intent-resolution-config
title: OKF Retired Lifecycle Test ${testId}
description: Milestone 4 default-retired-exclusion integration test
tags: [test, okf-metadata-filter]
timestamp: '2026-09-10'
domain: retired-filter-test-${testId}
schema: '1'
scope: internal
service: [surgical-connectivity]
---

Retired lifecycle fixture facts for test ${testId}, describing a document that will be marked retired directly in Qdrant after ingestion.`;

      await integrationTest.httpClient.post('/api/v1/knowledge', { uri: testUri, content });
      await setLifecycleStateByUri(integrationTest, testUri, 'retired');

      const defaultResponse = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: `retired lifecycle fixture facts ${testId}`,
        limit: 20,
      });
      const defaultSourceUris = (defaultResponse.data.sources ?? []).map((s: { uri: string }) => s.uri);
      expect(defaultSourceUris, `Default (no lifecycleState filter) sources: ${JSON.stringify(defaultSourceUris)}`).not.toContain(testUri);

      const explicitResponse = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: `retired lifecycle fixture facts ${testId}`,
        limit: 20,
        metadataFilter: { lifecycleState: 'retired' },
      });
      const explicitSourceUris = (explicitResponse.data.sources ?? []).map((s: { uri: string }) => s.uri);
      expect(explicitSourceUris, `Explicit lifecycleState:"retired" filter sources: ${JSON.stringify(explicitSourceUris)}`).toContain(testUri);

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
      // 120000 -> 300000 (2026-09-13): this test makes two full AI-answer-synthesis
      // round trips (each ~15-20s in isolation, confirmed by direct curl against a
      // deployed pod), plus the setLifecycleStateByUri retry loop above -- under
      // this file's describe.concurrent load (~20 sibling tests hitting the same
      // AI provider/Qdrant at once) that pushed the test past 120000ms and into a
      // hard timeout locally. 300000ms matches this file's existing budget for
      // other multi-call AI/network-heavy tests (see the 300000ms workflow test
      // above).
    }, 300000);
  });

  describe('Edge Cases', () => {
    test('should reject whitespace-only content with a 400 (REST-level pre-validation)', async () => {
      // Under the old /api/v1/knowledge/operations route this went straight
      // to the tool, which gracefully returned 0 chunks. handleKnowledgeIngest
      // now validates content BEFORE calling the tool and rejects
      // whitespace-only content outright — a deliberate REST-layer tightening,
      // not a regression.
      const testId = Date.now();
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/empty-${testId}.md`;

      const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content: '   \n\n   ',
      });

      expect(ingestResponse).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Content is required and must not be empty or whitespace only',
        },
      });
    }, 60000);

    test('should respect limit and return results ordered by relevance', async () => {
      const testId = Date.now();

      // Ingest 3 documents with varying relevance to "kubernetes deployment"
      // Doc 1: Highly relevant (kubernetes deployment focused)
      const doc1Uri = `https://github.com/test-org/test-repo/blob/main/docs/k8s-deploy-${testId}.md`;
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: doc1Uri,
        content: `Kubernetes deployment strategies ${testId} enable rolling updates and blue-green deployments.
The deployment controller manages replica sets for zero-downtime updates in Kubernetes clusters.
Pod scheduling and resource allocation are handled automatically by the Kubernetes deployment system.`,
        metadata: { relevance: 'high', testId },
      });

      // Doc 2: Moderately relevant (mentions kubernetes but different topic)
      const doc2Uri = `https://github.com/test-org/test-repo/blob/main/docs/k8s-monitor-${testId}.md`;
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: doc2Uri,
        content: `Kubernetes monitoring ${testId} with Prometheus collects metrics from all cluster components.
Grafana dashboards visualize Kubernetes cluster health and application performance metrics.
Alerting rules notify teams when Kubernetes resource utilization exceeds thresholds.`,
        metadata: { relevance: 'medium', testId },
      });

      // Doc 3: Low relevance (unrelated topic - cooking recipes)
      const doc3Uri = `https://github.com/test-org/test-repo/blob/main/docs/recipes-${testId}.md`;
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: doc3Uri,
        content: `Italian pasta recipes ${testId} for family dinners include carbonara and bolognese.
Fresh ingredients like tomatoes, basil, and olive oil enhance Mediterranean cooking flavors.
Homemade bread baking requires proper yeast activation and dough proofing techniques.`,
        metadata: { relevance: 'low', testId },
      });

      // Search with limit=2 - should return top 2 most relevant, exclude recipes
      const searchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent('kubernetes deployment strategies')}&limit=2`
      );

      expect(searchResponse).toMatchObject({
        success: true,
        data: {
          chunks: expect.any(Array),
        },
      });

      const result = searchResponse.data;

      // Should return exactly 2 results (respecting limit)
      expect(result.chunks.length).toBe(2);

      // Results should be ordered by score (descending)
      expect(result.chunks[0].score).toBeGreaterThanOrEqual(result.chunks[1].score);

      // The recipes document (low relevance) should NOT be in top 2 results
      const resultUris = result.chunks.map((c: { uri: string }) => c.uri);
      expect(resultUris).not.toContain(doc3Uri);

      // Cleanup: delete all 3 test documents
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(doc1Uri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(doc2Uri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(doc3Uri)}`);
    }, 120000);
  });

  describe('Error Handling', () => {
    // These assert the REST handlers' OWN pre-validation (handleKnowledgeIngest /
    // handleKnowledgeSearch in rest-api.ts), which runs BEFORE the manageKnowledge
    // tool is invoked and returns top-level {success:false, error:{code,message}}
    // — not the tool's internal validation messages.

    test('should return error for ingest without content', async () => {
      const testId = Date.now();

      const errorResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: `https://github.com/test-org/test-repo/blob/main/docs/test-${testId}.md`,
      });

      expect(errorResponse).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Content is required and must not be empty or whitespace only',
        },
      });
    }, 60000);

    test('should return error for ingest without uri', async () => {
      const errorResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        content: 'Some content long enough to pass the minimum length check for ingestion validation.',
      });

      expect(errorResponse).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_URI_FORMAT',
          message: 'URI is required and must follow format: "namespace:identifier"',
        },
      });
    }, 60000);

    test('should return error for search without query', async () => {
      const errorResponse = await integrationTest.httpClient.get('/api/v1/knowledge');

      expect(errorResponse).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Missing or empty required parameter: q (or its alias, query)',
        },
      });
    }, 60000);

    // Issue #345: a knowledge query is at most 2,000 characters, through `q` and through its alias `query`.
    test('should search with a query of exactly 2,000 characters through q and through query', async () => {
      const query = queryOfLength(MAX_KNOWLEDGE_QUERY_LENGTH, 'surgical slice latency guarantees ');

      for (const param of ['q', 'query']) {
        const response = await integrationTest.httpClient.get(`/api/v1/knowledge?${param}=${encodeURIComponent(query)}`);

        expect({ param, response }).toMatchObject({
          param,
          response: { success: true, data: { chunks: expect.any(Array), limit: 20 } },
        });
      }
    }, 120000);

    test('should refuse a search query of 2,001 characters with 400 QUERY_TOO_LONG through q and through query', async () => {
      const query = queryOfLength(MAX_KNOWLEDGE_QUERY_LENGTH + 1, 'surgical slice latency guarantees ');

      for (const param of ['q', 'query']) {
        const response = await integrationTest.httpClient.get(`/api/v1/knowledge?${param}=${encodeURIComponent(query)}`);

        expect({ param, response }).toMatchObject({
          param,
          response: {
            success: false,
            error: {
              code: 'QUERY_TOO_LONG',
              details: { queryLength: MAX_KNOWLEDGE_QUERY_LENGTH + 1, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH },
            },
          },
        });
      }
    }, 120000);

    // NOTE: there is no "deleteByUri without uri" error case anymore. Under
    // the RESTful design, DELETE /api/v1/knowledge distinguishes deleteByUri
    // from deleteAll purely by the presence/absence of the `?uri=` query
    // param — an absent `uri` is valid deleteAll semantics, not an error.
    // A live deleteAll isn't exercised here because this suite runs
    // describe.concurrent and would wipe out other tests' data; that
    // branch is instead covered by the unit-level schema/branching tests
    // (tests/unit/interfaces/knowledge-rest-api.test.ts) and by
    // handleKnowledgeDelete's own uri-presence branch in rest-api.ts.
  });

  describe('Knowledge Ask Endpoint', () => {
    test('should answer question with verifiable fact from knowledge base', async () => {
      const testId = Date.now();

      // Document with clear, verifiable facts
      const policyUri = `https://github.com/test-org/docs/blob/main/company-policy-${testId}.md`;
      const policyContent = `# Company Vehicle Policy

The company car color is blue. All company vehicles must be blue to maintain brand consistency.

The maximum speed limit in the company parking lot is 15 miles per hour.

Employees must return company vehicles with at least half a tank of fuel.`;

      // Ingest the document
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: policyUri,
        content: policyContent,
        metadata: { testId, category: 'policy' },
      });

      // Ask a question about a specific fact
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: `What color is the company car? ${testId}`,
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          answer: expect.any(String),
          sources: expect.any(Array),
          chunks: expect.any(Array),
        },
        meta: expect.objectContaining({
          version: 'v1',
        }),
      });

      // Verify the answer contains the specific fact
      const answer = response.data.answer.toLowerCase();
      expect(answer).toContain('blue');

      // Verify sources include the policy document
      const sourceUris = response.data.sources.map((s: { uri: string }) => s.uri);
      expect(sourceUris).toContain(policyUri);

      // Cleanup
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(policyUri)}`);
    }, 120000);

    test('should return 400 for missing query', async () => {
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        limit: 10,
      });

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'BAD_REQUEST',
          message: expect.stringContaining('query'),
        },
      });
    });

    // Regression test for the knowledge-ask-mcp PRD refactor (2026-07-10):
    // handleKnowledgeAsk was extracted from rest-api.ts into a pure handler
    // (src/tools/knowledge-ask.ts) shared with the new askQueries MCP
    // tool. This proves the REST-side error mapping still matches the
    // pre-refactor behavior for a validation path the "missing query" test
    // above doesn't cover.
    test('should return 400 INVALID_PARAMETER for a non-positive-integer limit', async () => {
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: 'What is the availability target?',
        limit: 0,
      });

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_PARAMETER',
          message: expect.stringContaining('limit'),
        },
      });
    });

    // Issue #345: the askQueries query is at most 2,000 characters.
    test('should answer a query of exactly 2,000 characters', async () => {
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: queryOfLength(MAX_KNOWLEDGE_QUERY_LENGTH, 'What availability does the surgical slice offer? '),
      });

      expect(response).toMatchObject({
        success: true,
        data: { answer: expect.any(String), sources: expect.any(Array), chunks: expect.any(Array) },
      });
    }, 120000);

    test('should refuse a query of 2,001 characters with 400 QUERY_TOO_LONG', async () => {
      const response = await integrationTest.httpClient.post('/api/v1/nlp/queries', {
        query: queryOfLength(MAX_KNOWLEDGE_QUERY_LENGTH + 1, 'What availability does the surgical slice offer? '),
      });

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'QUERY_TOO_LONG',
          details: { queryLength: MAX_KNOWLEDGE_QUERY_LENGTH + 1, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH },
        },
      });
    }, 120000);

    // askQueries MCP tool discoverability (knowledge-ask-mcp PRD task 5).
    // MCP and REST share the same RestToolRegistry instance built from
    // mcp.ts's getToolDefs() (see src/interfaces/mcp.ts), so a successful
    // registration surfaces here without any REST-side wiring.
    test('askQueries should be discoverable via GET /api/v1/tools', async () => {
      const response = await integrationTest.httpClient.get('/api/v1/tools');

      expect(response.success).toBe(true);
      const askQueriesTool = response.data.tools.find((t: { name: string }) => t.name === 'askQueries');
      expect(askQueriesTool).toMatchObject({
        name: 'askQueries',
        category: 'Knowledge',
        tags: expect.arrayContaining(['knowledge', 'ask']),
      });
    });
  });

  describe('Hybrid Retrieval Reranking (Milestone 5, Task 2.1)', () => {
    // PRD #108 Milestone 5 (openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking):
    // searchKnowledgeBase() does not yet call rerankCandidates()
    // (src/tools/knowledge-rerank.ts, Task 1 — committed but not wired in)
    // -- Task 2.2 wires it in. KnowledgeSearchResultItem has no `rerankScore`
    // field yet either. These two cases pin the target behavior from
    // specs/okf-hybrid-reranking/spec.md's "A hybrid query returns a
    // reranked result set" requirement and are expected to fail (RED) until
    // Task 2.2 lands.
    //
    // Both cases go through GET /api/v1/knowledge (searchKnowledgeBase()'s
    // direct REST surface) rather than POST /api/v1/nlp/queries (askQueries):
    // askQueries's KnowledgeAskChunk response type
    // (src/tools/knowledge-ask.ts) explicitly rebuilds each chunk as
    // `{content, uri, score}` only -- it never forwards a `rerankScore`
    // field even once Task 2.2 lands (that's out of this design's scope,
    // per design.md's Decision 1/3 which only ever mention
    // `KnowledgeSearchResultItem`) -- so it can't be used to observe
    // reranking here. GET /api/v1/knowledge also has no `metadataFilter`
    // query param (only POST /api/v1/nlp/queries parses one,
    // rest-api.ts:1983) -- the second case below therefore uses `uriFilter`
    // (searchKnowledgeBase()'s other structured, exact-match filter,
    // combined into the same Qdrant `must` clause as metadataFilter --
    // manage-knowledge.ts's "Build the Qdrant filter" comment) as its
    // structured-filter stand-in, scoped to one multi-chunk document.
    //
    // Per design.md's "no deterministic AI-provider seam exists" trade-off,
    // both cases assert only the invariants that hold regardless of the
    // live LLM's exact scores: rerankScore present + descending sort order,
    // and (second case) that reranking never adds/drops a candidate from
    // the structured-filter-matched set.

    test('a hybrid query (query + limit under the reranking cap) returns chunks sorted descending by rerankScore, with both score and rerankScore present', async () => {
      const testId = Date.now();
      const nonce = `vortexplex-${testId}`;

      // Three documents with clearly differentiated relevance to the query
      // below -- mirrors the "should respect limit and return results
      // ordered by relevance" fixture pattern above, with a unique nonce
      // term to keep this test's candidates identifiable amid the shared
      // cluster's other concurrently-ingested data.
      const highUri = `https://github.com/test-org/test-repo/blob/main/docs/rerank-high-${testId}.md`;
      const medUri = `https://github.com/test-org/test-repo/blob/main/docs/rerank-med-${testId}.md`;
      const lowUri = `https://github.com/test-org/test-repo/blob/main/docs/rerank-low-${testId}.md`;

      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: highUri,
        content: `The ${nonce} calibration sequence must be run before every deployment cycle.
Technicians follow the ${nonce} calibration sequence checklist to verify sensor alignment.
A completed ${nonce} calibration sequence produces a signed calibration certificate for audit purposes.`,
      });
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: medUri,
        content: `Maintenance logs for the ${nonce} unit are archived quarterly for compliance review.
The ${nonce} maintenance team rotates spare parts inventory every six months.
Facilities staff schedule ${nonce} maintenance windows around production freeze periods.`,
      });
      await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: lowUri,
        content: `Garden vegetable rotation plans for next season include tomatoes, squash, and beans.
A ${nonce} label was accidentally left on one of the seed packets during last year's inventory.
Composting guidelines recommend turning the pile every two weeks for even decomposition.`,
      });

      // limit=10 is comfortably under RERANK_CANDIDATE_CAP (20, not yet a
      // named constant -- see design.md Decision 5 / tasks.md Task 2.2).
      const searchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`${nonce} calibration sequence`)}&limit=10`
      );

      expect(searchResponse, `Search: ${JSON.stringify(searchResponse, null, 2)}`).toMatchObject({
        success: true,
        data: { chunks: expect.any(Array) },
      });

      const { chunks } = searchResponse.data;
      expect(
        chunks.length,
        `Expected at least 2 candidates to exercise reranking, got ${chunks.length}: ${JSON.stringify(chunks, null, 2)}`
      ).toBeGreaterThanOrEqual(2);

      // Sanity check the fixture actually produced differentiated
      // candidates for the reranker to work with.
      const ourChunks = chunks.filter((c: { uri: string }) => [highUri, medUri, lowUri].includes(c.uri));
      expect(
        ourChunks.length,
        `Expected at least 2 of our own fixture chunks in the top 10 results, found ${ourChunks.length}: ${JSON.stringify(chunks, null, 2)}`
      ).toBeGreaterThanOrEqual(2);

      // Core Milestone 5 invariants (design.md Decision 3 / "A response is
      // either fully reranked or not reranked at all" requirement): every
      // chunk in the response carries both its vector score and its rerank
      // score, and the response is sorted descending by rerankScore.
      chunks.forEach((chunk: { score: unknown; rerankScore: unknown }, index: number) => {
        expect(typeof chunk.score, `chunk[${index}].score: ${JSON.stringify(chunk)}`).toBe('number');
        expect(
          typeof chunk.rerankScore,
          `chunk[${index}].rerankScore missing -- reranking not yet wired into searchKnowledgeBase() (Task 2.2): ${JSON.stringify(chunk)}`
        ).toBe('number');
      });

      for (let i = 0; i < chunks.length - 1; i++) {
        expect(
          chunks[i].rerankScore,
          `chunks not sorted descending by rerankScore at index ${i}: ${JSON.stringify(chunks.map((c: { rerankScore: number }) => c.rerankScore))}`
        ).toBeGreaterThanOrEqual(chunks[i + 1].rerankScore);
      }

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(highUri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(medUri)}`);
      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(lowUri)}`);
    }, 90000);

    test('reranking does not change the structured-filter-matched candidate set (uriFilter combined with semantic search)', async () => {
      const testId = Date.now();
      const nonce = `quantonyx-${testId}`;
      const testUri = `https://github.com/test-org/test-repo/blob/main/docs/rerank-filter-set-${testId}.md`;

      // Three ~600+ char paragraphs -> 3 chunks at this repo's chunkSize
      // (1000)/overlap (200) settings, matching the "Complete Knowledge
      // Base Workflow" test's known-quantity fixture pattern above.
      const paragraph1 = `The ${nonce} protocol governs how surgical-slice connectivity requests are validated before dispatch to IC-MS.
Every ${nonce} protocol handshake begins with a capability negotiation step between the requesting service and the resolver.
Protocol violations under ${nonce} are logged with a correlation identifier for later audit trail reconstruction.
The ${nonce} protocol's retry policy caps at three attempts before escalating to a manual review queue.`;
      const paragraph2 = `Configuration drift for ${nonce}-managed resources is detected by comparing declared and observed intent state.
The ${nonce} reconciliation loop runs on a fixed interval and emits a structured event on every detected drift.
Operators can suppress a single ${nonce} drift alert without disabling the reconciliation loop entirely.
Historical ${nonce} drift events are retained for ninety days in the audit trail store.`;
      const paragraph3 = `Rollback procedures for ${nonce} deployments require a signed approval from the on-call engineer.
A ${nonce} rollback restores the previous confirmed dispatch state rather than replaying intermediate steps.
The ${nonce} rollback runbook documents both the automated and manual recovery paths.
Post-rollback verification for ${nonce} confirms the target system matches the pre-incident baseline.`;

      const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content: `${paragraph1}\n\n${paragraph2}\n\n${paragraph3}`,
      });

      expect(ingestResponse, `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`).toMatchObject({
        success: true,
        data: { uri: testUri, chunksCreated: expect.any(Number) },
      });
      const chunksCreated = ingestResponse.data.chunksCreated;
      expect(
        chunksCreated,
        `Expected at least 2 chunks to exercise reranking, got ${chunksCreated}`
      ).toBeGreaterThanOrEqual(2);

      // limit=10 is under RERANK_CANDIDATE_CAP (20). uriFilter is this
      // route's structured, exact-match filter (see block comment above).
      const searchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`${nonce} protocol`)}&limit=10&uriFilter=${encodeURIComponent(testUri)}`
      );

      expect(searchResponse, `Search: ${JSON.stringify(searchResponse, null, 2)}`).toMatchObject({
        success: true,
        data: { chunks: expect.any(Array) },
      });

      const { chunks } = searchResponse.data;

      // "Reranking does not change the matched document set": the
      // structured filter's matched candidate set (every chunk of testUri)
      // must be fully present -- reranking may only reorder it, never drop
      // or add a candidate.
      expect(
        chunks.length,
        `Expected all ${chunksCreated} filter-matched chunks present regardless of reranking, got ${chunks.length}: ${JSON.stringify(chunks, null, 2)}`
      ).toBe(chunksCreated);
      chunks.forEach((chunk: { uri: string }) => {
        expect(chunk.uri).toBe(testUri);
      });

      // Same rerankScore invariants as the case above -- the field's mere
      // presence is what proves reranking actually ran over this
      // structured-filter-matched set, not just that the set was already
      // stable on its own (which Milestone 4's uriFilter already guarantees
      // independent of this change).
      chunks.forEach((chunk: { score: unknown; rerankScore: unknown }, index: number) => {
        expect(typeof chunk.score, `chunk[${index}].score: ${JSON.stringify(chunk)}`).toBe('number');
        expect(
          typeof chunk.rerankScore,
          `chunk[${index}].rerankScore missing -- reranking not yet wired into searchKnowledgeBase() (Task 2.2): ${JSON.stringify(chunk)}`
        ).toBe('number');
      });

      for (let i = 0; i < chunks.length - 1; i++) {
        expect(
          chunks[i].rerankScore,
          `chunks not sorted descending by rerankScore at index ${i}: ${JSON.stringify(chunks.map((c: { rerankScore: number }) => c.rerankScore))}`
        ).toBeGreaterThanOrEqual(chunks[i + 1].rerankScore);
      }

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(testUri)}`);
    }, 90000);

    test('a large-limit request (above RERANK_CANDIDATE_CAP) is unaffected by reranking (Task 2.4)', async () => {
      const testId = Date.now();
      const nonce = `flarequon-${testId}`;
      // RERANK_CANDIDATE_CAP is 20 -- 22 single-chunk documents plus a
      // limit of 22 guarantees the candidate set exceeds the cap, so
      // searchKnowledgeBase() must skip reranking entirely for this call
      // (design.md Decision 5) rather than truncate or partially rerank.
      const candidateCount = 22;
      const uris = Array.from(
        { length: candidateCount },
        (_, i) => `https://github.com/test-org/test-repo/blob/main/docs/rerank-cap-${testId}-${i}.md`
      );

      // Bounded concurrency (see mapWithConcurrency doc comment above) --
      // 22 concurrent ingest requests each spawn a real Kubernetes Job and
      // can starve an unrelated Job in the same CI batch past its 600s wait.
      await mapWithConcurrency(uris, 5, (uri, i) =>
        integrationTest.httpClient.post('/api/v1/knowledge', {
          uri,
          content: `The ${nonce} field report number ${i} documents routine inspection findings for this reporting cycle.`,
        })
      );

      const searchResponse = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(`${nonce} field report`)}&limit=${candidateCount}`
      );

      expect(searchResponse, `Search: ${JSON.stringify(searchResponse, null, 2)}`).toMatchObject({
        success: true,
        data: { chunks: expect.any(Array) },
      });

      const { chunks } = searchResponse.data;

      // Full requested candidate count is returned -- not truncated to
      // RERANK_CANDIDATE_CAP (design.md Decision 5's explicit "never a
      // caller-visible result-count reduction" requirement).
      expect(
        chunks.length,
        `Expected all ${candidateCount} fixture chunks present (no cap truncation), got ${chunks.length}: ${JSON.stringify(chunks, null, 2)}`
      ).toBe(candidateCount);

      // No rerankScore field on any chunk -- its mere absence is sufficient
      // observable proof reranking was skipped (Decision 3's "fully
      // reranked or not at all" contract), without needing spy access into
      // the deployed pod's internal AIProvider/rerankCandidates() call
      // (see design.md's Risks/Trade-offs note on Task 2.4).
      chunks.forEach((chunk: { rerankScore?: unknown }, index: number) => {
        expect(
          chunk.rerankScore,
          `chunk[${index}] unexpectedly has rerankScore -- reranking should be skipped above RERANK_CANDIDATE_CAP: ${JSON.stringify(chunk)}`
        ).toBeUndefined();
      });

      // Original vector-similarity order is preserved (score descending) --
      // reranking never ran to reorder by anything else.
      for (let i = 0; i < chunks.length - 1; i++) {
        expect(
          chunks[i].score,
          `chunks not in vector-similarity (score descending) order at index ${i}: ${JSON.stringify(chunks.map((c: { score: number }) => c.score))}`
        ).toBeGreaterThanOrEqual(chunks[i + 1].score);
      }

      await Promise.all(
        uris.map((uri) => integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`))
      );
    }, 120000);
  });

  describe('Document Lifecycle Versioning and Rollback (Milestone 6)', () => {
    // PRD #108 Milestone 6 (openspec/changes/archive/2026-09-18-okf-document-lifecycle-versioning):
    // re-ingesting a uri no longer deletes its prior content -- it writes a
    // new active version and retires the previous one. GET
    // /api/v1/knowledge/versions and POST /api/v1/knowledge/rollback expose
    // that history and let a caller restore a prior version without
    // re-supplying content.

    test('ingesting a uri three times creates three versions; rollback to version 1 makes it active again and its content searchable', async () => {
      const testId = Date.now();
      const nonce = `versionwyrm-${testId}`;
      const uri = `https://github.com/test-org/test-repo/blob/main/docs/versioning-${testId}.md`;

      const v1Content = `The ${nonce} document describes version one content about firewall configuration policies.`;
      const v2Content = `The ${nonce} document describes version two content about load balancer routing rules.`;
      const v3Content = `The ${nonce} document describes version three content about database replication settings.`;

      // ── Ingest 3 times: v1 (POST), v2 and v3 (PUT, since the uri already exists) ──
      const v1Ingest = await integrationTest.httpClient.post('/api/v1/knowledge', { uri, content: v1Content });
      expect(v1Ingest, `v1 ingest: ${JSON.stringify(v1Ingest)}`).toMatchObject({ success: true });

      const v2Ingest = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: v2Content });
      expect(v2Ingest, `v2 ingest: ${JSON.stringify(v2Ingest)}`).toMatchObject({ success: true });

      const v3Ingest = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: v3Content });
      expect(v3Ingest, `v3 ingest: ${JSON.stringify(v3Ingest)}`).toMatchObject({ success: true });

      // ── listVersions: 1 and 2 retired, 3 active ──
      const versionsAfterThreeIngests = await integrationTest.httpClient.get(
        `/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`
      );
      expect(versionsAfterThreeIngests, `listVersions: ${JSON.stringify(versionsAfterThreeIngests)}`).toMatchObject({
        success: true,
        data: {
          uri,
          versions: [
            { version: 1, lifecycleState: 'retired' },
            { version: 2, lifecycleState: 'retired' },
            { version: 3, lifecycleState: 'active' },
          ],
        },
      });

      // ── Default search only sees the active version's content (v3) ──
      const searchBeforeRollback = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(nonce)}&limit=10&uriFilter=${encodeURIComponent(uri)}`
      );
      expect(searchBeforeRollback.data.chunks.length).toBeGreaterThan(0);
      searchBeforeRollback.data.chunks.forEach((chunk: { content: string }) => {
        expect(chunk.content).toContain('version three');
      });

      // ── Rollback to version 1 ──
      const rollbackResponse = await integrationTest.httpClient.post('/api/v1/knowledge/rollback', {
        uri,
        version: 1,
      });
      expect(rollbackResponse, `rollback: ${JSON.stringify(rollbackResponse)}`).toMatchObject({
        success: true,
        data: {
          uri,
          activeVersion: 1,
          previousActiveVersion: 3,
        },
      });

      // ── listVersions again: 1 active, 2 and 3 retired ──
      const versionsAfterRollback = await integrationTest.httpClient.get(
        `/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`
      );
      expect(versionsAfterRollback).toMatchObject({
        success: true,
        data: {
          uri,
          versions: [
            { version: 1, lifecycleState: 'active' },
            { version: 2, lifecycleState: 'retired' },
            { version: 3, lifecycleState: 'retired' },
          ],
        },
      });

      // ── Default search now sees version 1's content, without any re-ingest ──
      const searchAfterRollback = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(nonce)}&limit=10&uriFilter=${encodeURIComponent(uri)}`
      );
      expect(searchAfterRollback.data.chunks.length).toBeGreaterThan(0);
      searchAfterRollback.data.chunks.forEach((chunk: { content: string }) => {
        expect(chunk.content).toContain('version one');
      });

      // ── Re-ingesting after a rollback must create a genuinely new version
      // (4), never reusing (and thereby overwriting, since vector_store is
      // upsert-by-ID against real Qdrant) version 2's still-existing,
      // still-rollbackable point (CR-001, codex review, PR #140) ──
      const v4Content = `The ${nonce} document describes version four content about DNS resolution policies.`;
      const v4Ingest = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: v4Content });
      expect(v4Ingest, `v4 ingest: ${JSON.stringify(v4Ingest)}`).toMatchObject({ success: true });

      const versionsAfterPostRollbackReingest = await integrationTest.httpClient.get(
        `/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`
      );
      expect(
        versionsAfterPostRollbackReingest,
        `listVersions after post-rollback re-ingest: ${JSON.stringify(versionsAfterPostRollbackReingest)}`
      ).toMatchObject({
        success: true,
        data: {
          uri,
          versions: [
            { version: 1, lifecycleState: 'retired' },
            { version: 2, lifecycleState: 'retired' },
            { version: 3, lifecycleState: 'retired' },
            { version: 4, lifecycleState: 'active' },
          ],
        },
      });

      // Version 2's content is still intact and rollbackable -- proving the
      // new ingest never overwrote it.
      const rollbackToV2 = await integrationTest.httpClient.post('/api/v1/knowledge/rollback', { uri, version: 2 });
      expect(rollbackToV2).toMatchObject({ success: true, data: { activeVersion: 2 } });
      const searchAfterRollbackToV2 = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(nonce)}&limit=10&uriFilter=${encodeURIComponent(uri)}`
      );
      expect(searchAfterRollbackToV2.data.chunks.length).toBeGreaterThan(0);
      searchAfterRollbackToV2.data.chunks.forEach((chunk: { content: string }) => {
        expect(chunk.content).toContain('version two');
      });

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
    }, 180000);

    // GitHub issue #264 (OpenSpec change skip-unchanged-kb-ingest-and-fail-at-cap): an ingest of
    // content the active version already holds writes nothing and says so; a change still writes.
    test('re-ingesting identical content writes no new version and answers unchanged; changed content writes the next version', async () => {
      const testId = Date.now();
      const nonce = `stillwyrm-${testId}`;
      const uri = `https://github.com/test-org/test-repo/blob/main/docs/unchanged-${testId}.md`;
      const content = `The ${nonce} document describes unchanged content about certificate rotation schedules.`;
      const versionsOf = () => integrationTest.httpClient.get(`/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`);

      const first = await integrationTest.httpClient.post('/api/v1/knowledge', { uri, content });
      expect(first, `first ingest: ${JSON.stringify(first)}`).toMatchObject({ success: true, data: { uri, chunksCreated: 1 } });

      const again = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content });
      expect(again, `identical re-ingest: ${JSON.stringify(again)}`).toMatchObject({
        success: true,
        data: { uri, chunksCreated: 0, unchanged: true, activeVersion: 1, message: expect.stringContaining('unchanged') },
      });
      expect(await versionsOf()).toMatchObject({ success: true, data: { uri, versions: [{ version: 1, lifecycleState: 'active' }] } });

      const changed = await integrationTest.httpClient.put('/api/v1/knowledge', {
        uri,
        content: `${content} The ${nonce} rotation now also covers intermediate certificates.`,
      });
      expect(changed, `changed re-ingest: ${JSON.stringify(changed)}`).toMatchObject({ success: true, data: { uri, chunksCreated: 1 } });
      expect(await versionsOf()).toMatchObject({
        success: true,
        data: {
          uri,
          versions: [
            { version: 1, lifecycleState: 'retired' },
            { version: 2, lifecycleState: 'active' },
          ],
        },
      });

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
    }, 180000);

    // GitHub issue #346 (OpenSpec change skip-unchanged-pre-retired-kb-ingest): a document whose
    // frontmatter declares it retired has no active version, so it is compared with its highest
    // version. Unchanged writes nothing and says so; a change still writes, retired as declared.
    test('re-ingesting an unchanged pre-retired document writes no new version and answers unchanged with retiredVersion; changed content writes the next retired version', async () => {
      const testId = Date.now();
      const nonce = `archivewyrm-${testId}`;
      const uri = `https://github.com/test-org/test-repo/blob/main/docs/pre-retired-${testId}.md`;
      const preRetired = (body: string) => `---
type: intent-resolution-config
title: Pre-retired archival document ${testId}
description: Integration test document ingested as retired (GitHub issue 346)
tags: [test, okf-lifecycle]
timestamp: '2026-12-05'
scope: internal
service: [surgical-connectivity]
lifecycle-state: retired
---

${body}`;
      const content = preRetired(`The ${nonce} archival document describes the decommissioned tape backup rotation.`);
      const versionsOf = () => integrationTest.httpClient.get(`/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`);

      const first = await integrationTest.httpClient.post('/api/v1/knowledge', { uri, content });
      expect(first, `first ingest: ${JSON.stringify(first)}`).toMatchObject({ success: true, data: { uri, chunksCreated: 1 } });
      expect(await versionsOf()).toMatchObject({ success: true, data: { uri, versions: [{ version: 1, lifecycleState: 'retired' }] } });

      const again = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content });
      expect(again, `identical re-ingest: ${JSON.stringify(again)}`).toMatchObject({
        success: true,
        data: { uri, chunksCreated: 0, unchanged: true, retiredVersion: 1, message: expect.stringContaining('unchanged') },
      });
      expect(again.data, `identical re-ingest data: ${JSON.stringify(again.data)}`).not.toHaveProperty('activeVersion');
      expect(await versionsOf()).toMatchObject({ success: true, data: { uri, versions: [{ version: 1, lifecycleState: 'retired' }] } });

      const changedContent = preRetired(`The ${nonce} archival document describes the decommissioned tape backup rotation and its offsite vault.`);
      const changed = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: changedContent });
      expect(changed, `changed re-ingest: ${JSON.stringify(changed)}`).toMatchObject({ success: true, data: { uri, chunksCreated: 1 } });
      expect(changed.data, `changed re-ingest data: ${JSON.stringify(changed.data)}`).not.toHaveProperty('unchanged');
      expect(await versionsOf()).toMatchObject({
        success: true,
        data: {
          uri,
          versions: [
            { version: 1, lifecycleState: 'retired' },
            { version: 2, lifecycleState: 'retired' },
          ],
        },
      });

      const changedAgain = await integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: changedContent });
      expect(changedAgain, `changed content again: ${JSON.stringify(changedAgain)}`).toMatchObject({
        success: true,
        data: { uri, chunksCreated: 0, unchanged: true, retiredVersion: 2 },
      });

      await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
    }, 180000);

    describe('Negative Cases', () => {
      test('rollback to a non-existent version is rejected and modifies no chunks', async () => {
        const testId = Date.now();
        const uri = `https://github.com/test-org/test-repo/blob/main/docs/rollback-missing-version-${testId}.md`;

        const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
          uri,
          content: `A single-version document ${testId} for the rollback-to-nonexistent-version test.`,
        });
        expect(ingestResponse).toMatchObject({ success: true });

        const rollbackResponse = await integrationTest.httpClient.post('/api/v1/knowledge/rollback', {
          uri,
          version: 99,
        });
        expect(rollbackResponse).toMatchObject({
          success: false,
          error: { message: expect.stringContaining('99') },
        });

        // Version 1 is still the active one -- the rejected rollback touched nothing.
        const versionsAfterRejectedRollback = await integrationTest.httpClient.get(
          `/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`
        );
        expect(versionsAfterRejectedRollback).toMatchObject({
          success: true,
          data: { versions: [{ version: 1, lifecycleState: 'active' }] },
        });

        await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
      });

      test('listVersions with no uri query parameter returns a controlled validation error', async () => {
        const errorResponse = await integrationTest.httpClient.get('/api/v1/knowledge/versions');

        expect(errorResponse).toMatchObject({
          success: false,
          error: { message: expect.stringContaining('uri') },
        });
      });

      test('rollback with a missing uri returns a controlled validation error', async () => {
        const errorResponse = await integrationTest.httpClient.post('/api/v1/knowledge/rollback', {
          version: 1,
        });

        expect(errorResponse).toMatchObject({
          success: false,
          error: { message: expect.stringContaining('uri') },
        });
      });

      test('rollback with a missing version returns a controlled validation error', async () => {
        const errorResponse = await integrationTest.httpClient.post('/api/v1/knowledge/rollback', {
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/rollback-missing-version-param.md',
        });

        expect(errorResponse).toMatchObject({
          success: false,
          error: { message: expect.stringContaining('version') },
        });
      });
    });
  });
});
