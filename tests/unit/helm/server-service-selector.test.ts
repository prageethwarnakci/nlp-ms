/**
 * Unit Test: only the server pod matches the server Service's selector (charts/templates/service.yaml)
 *
 * GitHub issue #404. The kb-reconcile, kb-sync and audit-retention CronJobs, and the kb-sync and audit-migrate hook
 * Jobs, labelled their pods with nlp-ms.selectorLabels (app.kubernetes.io/name and app.kubernetes.io/instance), the
 * two labels the server Service selected on. A running CronJob or Job pod was then a Ready endpoint of the server
 * Service (it has no readiness probe), so the Service could send it requests that nothing in it listens for, and a
 * server-pod count by those labels counted it.
 *
 * Renders the chart with `helm template` and checks that:
 *  - every CronJob and Job pod template carries its own app.kubernetes.io/component and does not match the server
 *    Service's selector, keeping app.kubernetes.io/name and app.kubernetes.io/instance;
 *  - the server Deployment's pod template is the only pod template in the chart that the server Service selects, and
 *    carries app.kubernetes.io/component: server;
 *  - the server Deployment's spec.selector is still exactly app.kubernetes.io/name and app.kubernetes.io/instance:
 *    a Deployment's selector is immutable, so changing it would make `helm upgrade` from an earlier release fail.
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs } from './_helpers/helm-template';

type Labels = Record<string, string>;
interface PodTemplate {
  metadata?: { labels?: Labels };
}
interface Doc {
  kind: string;
  metadata: { name: string };
  spec?: {
    selector?: Labels | { matchLabels?: Labels };
    template?: PodTemplate;
    jobTemplate?: { spec: { template: PodTemplate } };
  };
}
interface PodTemplateOf {
  workload: string;
  labels: Labels;
}

const RELEASE = 'test-release';
const KNOWLEDGE_SYNC = [
  'knowledgeSync.enabled=true',
  'knowledgeSync.sources[0].name=ops',
  'knowledgeSync.sources[0].repository.url=https://github.com/example/kb',
  'knowledgeSync.sources[0].repository.secretRef.name=nlp-ms-secrets',
  'knowledgeSync.sources[0].repository.secretRef.key=git-token',
  'knowledgeSync.sources[0].basePath=baseline/nlp-kb',
  'knowledgeSync.sources[0].schedule=0 */6 * * *',
];

const render = (sets: string[]): Doc[] => helmTemplateDocs<Doc>({ release: RELEASE, set: sets });

/** Every pod template the chart renders, named `<kind>/<name>`. */
const podTemplates = (docs: Doc[]): PodTemplateOf[] =>
  docs.flatMap((doc) => {
    const template = doc.kind === 'CronJob' ? doc.spec?.jobTemplate?.spec.template : doc.spec?.template;
    return template ? [{ workload: `${doc.kind}/${doc.metadata.name}`, labels: template.metadata?.labels ?? {} }] : [];
  });

const find = (docs: Doc[], kind: string, name: string): Doc => {
  const doc = docs.find((d) => d.kind === kind && d.metadata.name === name);
  if (!doc) throw new Error(`no ${kind} ${name} in the rendered chart`);
  return doc;
};

/** A Service's selector matches a pod when the pod carries every selector label with the same value. */
const selects = (selector: Labels, labels: Labels): boolean =>
  Object.entries(selector).every(([key, value]) => labels[key] === value);

/** The default install plus a kb-sync source, so every CronJob and Job of the chart renders. */
const SCENARIOS: Array<{ name: string; sets: string[]; fullname: string }> = [
  { name: 'release-prefixed names', sets: KNOWLEDGE_SYNC, fullname: `${RELEASE}-nlp-ms` },
  // charts/nlp-ms-stack sets fullnameOverride: nlp-ms for its nlp-ms dependency.
  { name: 'fullnameOverride=nlp-ms (the nlp-ms-stack umbrella chart)', sets: [...KNOWLEDGE_SYNC, 'fullnameOverride=nlp-ms'], fullname: 'nlp-ms' },
];

describe.each(SCENARIOS)('the server Service selects only the server pod ($name)', ({ sets, fullname }) => {
  const docs = render(sets);
  const serviceSelector = find(docs, 'Service', fullname).spec?.selector as Labels;
  const serverDeployment = find(docs, 'Deployment', fullname);
  const jobPods = podTemplates(docs).filter(({ workload }) => /^(CronJob|Job)\//.test(workload));

  test('every CronJob and Job of the chart renders, so the checks below are not vacuous', () => {
    expect(jobPods.map(({ workload }) => workload).sort()).toEqual(
      [
        `CronJob/${fullname}-audit-retention`,
        `CronJob/${fullname}-kb-reconcile`,
        `CronJob/${fullname}-kb-sync-ops`,
        `Job/${fullname}-audit-retention-migrate`,
        `Job/${fullname}-kb-sync-ops-init`,
      ].sort()
    );
  });

  test('no CronJob or Job pod matches the server Service selector', () => {
    const matching = jobPods.filter(({ labels }) => selects(serviceSelector, labels)).map(({ workload }) => workload);
    expect(matching).toEqual([]);
  });

  test('each CronJob and Job pod carries its own component, with the release name and instance labels kept', () => {
    const component = (workload: string): string => {
      if (workload.includes('-kb-reconcile')) return 'kb-reconcile';
      if (workload.includes('-kb-sync-')) return 'kb-sync';
      if (workload.endsWith('-audit-retention-migrate')) return 'audit-migrate';
      return 'audit-retention';
    };
    for (const { workload, labels } of jobPods) {
      expect({ workload, labels }).toMatchObject({
        workload,
        labels: {
          'app.kubernetes.io/name': 'nlp-ms',
          'app.kubernetes.io/instance': RELEASE,
          'app.kubernetes.io/component': component(workload),
        },
      });
    }
  });

  test('the server Deployment pod is the only pod template the Service selects, and carries component: server', () => {
    expect(serviceSelector).toEqual({
      'app.kubernetes.io/name': 'nlp-ms',
      'app.kubernetes.io/instance': RELEASE,
      'app.kubernetes.io/component': 'server',
    });
    const selected = podTemplates(docs).filter(({ labels }) => selects(serviceSelector, labels)).map(({ workload }) => workload);
    expect(selected).toEqual([`Deployment/${fullname}`]);
  });

  test('the server Deployment selector is unchanged (immutable), and its pod template still satisfies it', () => {
    const matchLabels = (serverDeployment.spec?.selector as { matchLabels: Labels }).matchLabels;
    expect(matchLabels).toEqual({ 'app.kubernetes.io/name': 'nlp-ms', 'app.kubernetes.io/instance': RELEASE });
    expect(selects(matchLabels, serverDeployment.spec?.template?.metadata?.labels ?? {})).toBe(true);
  });
});
