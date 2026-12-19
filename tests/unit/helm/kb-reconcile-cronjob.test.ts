/**
 * Unit Test: the knowledge-base cutover reconcile CronJob (charts/templates/kb-reconcile-cronjob.yaml)
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover (design D8; spec
 * knowledge-cutover-reconciliation, requirement "The sweep runs as a CronJob that the chart
 * enables by default"). Renders the chart with `helm template` and reads the CronJob.
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs } from './_helpers/helm-template';

interface Doc {
  kind: string;
  metadata: { name: string };
}
interface Container {
  command: string[];
  image: string;
  env: Array<{ name: string; value?: string }>;
}
interface CronJob extends Doc {
  spec: {
    schedule: string;
    concurrencyPolicy: string;
    jobTemplate: { spec: { backoffLimit: number; template: { spec: { restartPolicy: string; automountServiceAccountToken: boolean; containers: Container[] } } } };
  };
}

const render = (...sets: string[]): Doc[] => helmTemplateDocs<Doc>({ set: sets });
const cronJobs = (docs: Doc[], name: string) => docs.filter((doc) => doc.kind === 'CronJob' && doc.metadata.name.includes(name)) as CronJob[];
const podSpec = (job: CronJob) => job.spec.jobTemplate.spec.template.spec;
const envOf = (job: CronJob, name: string) => podSpec(job).containers[0].env.find((entry) => entry.name === name)?.value;

describe('kb-reconcile CronJob rendering', () => {
  test('the default install renders one CronJob with the default settings', () => {
    const docs = render();
    const [job, ...others] = cronJobs(docs, 'kb-reconcile');

    expect(others).toEqual([]);
    expect(job.spec.schedule).toBe('*/15 * * * *');
    expect(job.spec.concurrencyPolicy).toBe('Forbid');
    expect(job.spec.jobTemplate.spec.backoffLimit).toBe(1);
    expect(podSpec(job).restartPolicy).toBe('Never');
    expect(podSpec(job).automountServiceAccountToken).toBe(false);
    expect(job.metadata.name.length).toBeLessThanOrEqual(52);

    const container = podSpec(job).containers[0];
    expect(container.command.join(' ')).toContain('dist/jobs/knowledge-reconcile-worker.js');
    expect(container.image).toBe(podSpec(cronJobs(docs, 'audit-retention')[0]).containers[0].image);
    expect(envOf(job, 'KNOWLEDGE_RECONCILE_GRACE_SECONDS')).toBe('3600');
    expect(envOf(job, 'KNOWLEDGE_RECONCILE_DRY_RUN')).toBe('false');
    // GitHub #619: the worker names the variable that holds its credential; the value is never in the config (plugin-auth-wiring.test.ts).
    expect(JSON.parse(envOf(job, 'NLP_MS_PLUGINS_CONFIG') as string)).toEqual([
      { name: 'agentic-tools', url: expect.stringContaining('agentic-tools'), required: true, tokenEnvVar: 'PLUGIN_AUTH_AGENTIC_TOOLS' },
    ]);
  });

  test('the schedule, the grace period and the dry-run switch reach the CronJob', () => {
    const [job] = cronJobs(render('knowledgeReconcile.schedule=5 * * * *', 'knowledgeReconcile.graceSeconds=7200', 'knowledgeReconcile.dryRun=true'), 'kb-reconcile');

    expect(job.spec.schedule).toBe('5 * * * *');
    expect(envOf(job, 'KNOWLEDGE_RECONCILE_GRACE_SECONDS')).toBe('7200');
    expect(envOf(job, 'KNOWLEDGE_RECONCILE_DRY_RUN')).toBe('true');
  });

  test('knowledgeReconcile.enabled=false renders no CronJob', () => {
    expect(cronJobs(render('knowledgeReconcile.enabled=false'), 'kb-reconcile')).toEqual([]);
  });

  test('a disabled agentic-tools plugin renders no CronJob: the worker has nothing to talk to', () => {
    expect(cronJobs(render('plugins.agentic-tools.enabled=false'), 'kb-reconcile')).toEqual([]);
  });
});
