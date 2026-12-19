/**
 * Unit Test: the sample policies of examples/policies, which `./nlp.nu setup` applies
 *
 * They were `kyverno.io/v1 ClusterPolicy` objects, which Kyverno 1.20 refuses. A ValidatingPolicy matches only what
 * it lists, while the ClusterPolicy objects also matched what their YAML did not name: Jobs and CronJobs (autogen)
 * and the `pods/ephemeralcontainers` subresource. Dropping one from a list admits it silently, so the lists are
 * pinned here. The CEL verdicts need a cluster and are not tested here.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse } from 'yaml';

const DIR = path.join(__dirname, '../../../examples/policies');

const RDS = [
  'clusterinstances', 'clusterparametergroups', 'clusters', 'clustersnapshots', 'dbinstanceautomatedbackupsreplications',
  'dbsnapshotcopies', 'globalclusters', 'instances', 'instancestates', 'optiongroups', 'parametergroups', 'proxies',
  'snapshots', 'subnetgroups',
];

/** Policy file -> every `group/version/resource` it matches, sorted. */
const MATCHED: Record<string, string[]> = {
  'enforce-database-regional-deployment.yaml': [
    'dbforpostgresql.azure.m.upbound.io/v1beta1/flexibleservers',
    'dbforpostgresql.azure.m.upbound.io/v1beta1/servers',
    'devopstoolkit.live/v1beta1/sqls',
    ...RDS.map((resource) => `rds.aws.m.upbound.io/v1beta1/${resource}`),
    'sql.gcp.m.upbound.io/v1beta1/databaseinstances',
  ],
  'kyverno-prohibit-latest-image-tag.yaml': [
    '/v1/pods',
    '/v1/pods/ephemeralcontainers',
    '/v1/replicationcontrollers',
    'apps/v1/daemonsets',
    'apps/v1/deployments',
    'apps/v1/replicasets',
    'apps/v1/statefulsets',
    'batch/v1/cronjobs',
    'batch/v1/jobs',
    'db.atlasgo.io/v1alpha1/atlasschemas',
    'devopstoolkit.live/v1beta1/apps',
  ],
  'sqls-devopstoolkit-live.yaml': ['devopstoolkit.live/v1beta1/sqls'],
};

interface ResourceRule {
  apiGroups: string[];
  apiVersions: string[];
  resources: string[];
  operations: string[];
}

test('every sample policy file is pinned here', () => {
  expect(fs.readdirSync(DIR).sort()).toEqual(Object.keys(MATCHED).sort());
});

describe.each(Object.entries(MATCHED))('%s', (file, matched) => {
  const policy = parse(fs.readFileSync(path.join(DIR, file), 'utf-8'));

  test('is a ValidatingPolicy that denies at admission and runs no background scan', () => {
    expect(policy).toMatchObject({
      apiVersion: 'policies.kyverno.io/v1',
      kind: 'ValidatingPolicy',
      spec: { validationActions: ['Deny'], evaluation: { background: { enabled: false } } },
    });
  });

  test('matches creates and updates of exactly these resources, in a-team and b-team only', () => {
    const { resourceRules, namespaceSelector } = policy.spec.matchConstraints;
    const rules: ResourceRule[] = resourceRules;

    expect(namespaceSelector).toEqual({
      matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['a-team', 'b-team'] }],
    });
    for (const rule of rules) expect(rule.operations).toEqual(['CREATE', 'UPDATE']);
    const listed = rules.flatMap((rule) =>
      rule.apiGroups.flatMap((group) =>
        rule.apiVersions.flatMap((version) => rule.resources.map((resource) => `${group}/${version}/${resource}`))));
    expect(listed.sort()).toEqual([...matched].sort());
  });
});
