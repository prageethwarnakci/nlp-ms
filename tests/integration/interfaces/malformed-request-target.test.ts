/**
 * Integration Test: a malformed URL or Host header, sent through the ingress (GitHub issue #365)
 *
 * One unauthenticated request such as `GET //`, or a request whose Host carries the port 99999, used to make the
 * nlp-ms server process exit (the tracing span parsed the URL before the request handler's error handling). nginx
 * passes both on to the server: it matches the virtual host on the name without the port, and forwards the
 * request-target and the Host as the client sent them. The server now answers each with its own 400 INVALID_REQUEST
 * (the JSON error envelope, not an nginx page), and keeps running: a valid request is served afterwards, and the server
 * pod has not restarted.
 *
 * The full set of malformed URLs and Hosts is covered against a real server in
 * tests/unit/interfaces/malformed-request-target-http.test.ts.
 */

import { describe, test, expect } from 'vitest';
import { HttpRestApiClient } from '../helpers/http-client.js';
import { IntegrationTest } from '../helpers/test-base.js';

const INGRESS_HOST = 'nlp-ms.127.0.0.1.nip.io';

describe.concurrent('Malformed request URL or Host header through the ingress (#365)', () => {
  const unauthenticatedClient = new HttpRestApiClient();
  const integrationTest = new IntegrationTest();

  /**
   * Each live nlp-ms server pod's container restarts, by pod name. A pod being deleted (the previous one, when a rerun
   * on a reused cluster has just rolled the deployment) is left out. A server that exits is restarted in the same pod,
   * so its count goes up. Server pods are selected by app.kubernetes.io/component=server as well as the name: the
   * chart's CronJob and Job pods (kb-reconcile every 15 minutes, kb-sync, audit-retention) carry the same name label,
   * and one running alongside this test was counted as a server pod (GitHub issue #404).
   */
  async function serverPodRestarts(): Promise<Record<string, number>> {
    const output = await integrationTest.kubectl(
      'get pods -n nlp-ms -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server -o json'
    );
    const pods: Array<{
      metadata: { name: string; deletionTimestamp?: string };
      status: { containerStatuses?: Array<{ restartCount: number }> };
    }> = JSON.parse(output).items;
    return Object.fromEntries(
      pods
        .filter((pod) => !pod.metadata.deletionTimestamp)
        .map((pod) => [pod.metadata.name, (pod.status.containerStatuses ?? []).reduce((sum, c) => sum + c.restartCount, 0)])
    );
  }

  test('GET // and Host <ingress host>:99999 each get the server\'s 400, and the server keeps serving without a restart', async () => {
    const restartsBefore = await serverPodRestarts();
    expect({ serverPods: Object.keys(restartsBefore).length }).toMatchObject({ serverPods: 1 });

    const malformedUrl = await unauthenticatedClient.getRawPath('//');
    expect(malformedUrl).toMatchObject({
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'Malformed request URL' },
    });

    const malformedHost = await unauthenticatedClient.get('/healthz', { Host: `${INGRESS_HOST}:99999` });
    expect(malformedHost).toMatchObject({
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'Malformed Host header' },
    });

    const health = await unauthenticatedClient.get('/healthz');
    expect(health).toMatchObject({ success: true, data: { status: 'ok' } });

    expect(await serverPodRestarts()).toMatchObject(restartsBefore);
  });
});
