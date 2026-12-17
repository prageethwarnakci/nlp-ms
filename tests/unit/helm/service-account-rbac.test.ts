/**
 * Unit Test: the RBAC the chart grants its ServiceAccount
 * (charts/templates/clusterrole.yaml, clusterrolebinding.yaml, role.yaml, rolebinding.yaml)
 *
 * GitHub issue #642, OpenSpec change narrow-plugin-clusterrole (design D1 to D6; spec chart-service-account-rbac). The chart
 * bound the agentic-tools plugin's ServiceAccount to a ClusterRole with every verb on every resource of every API group.
 * With the default values it now grants what the server's own twelve Kubernetes calls need (design.md, "Call-site survey",
 * S1 to S12) and nothing else:
 *   - a Role and RoleBinding in the release namespace for the knowledge ingestion Job: `jobs` (get, create, delete), `pods`
 *     (get, list) and `pods/log` (get);
 *   - the ClusterRole, its name unchanged, cut to four `get` rules with `resourceNames`: the Kyverno CRD, the Kyverno
 *     validating webhook configuration, the Kyverno admission controller Deployment and the Namespace kube-system, and no
 *     `nonResourceURLs` (the API server's system:discovery role already grants those to every account).
 * `serviceAccount.wildcardClusterRole=true` renders the three rules of the old ClusterRole and no Role; a missing or null value
 * means false; anything but a boolean fails the render; `serviceAccount.create=false` renders none of it.
 *
 * Renders the chart with `helm template` and reads the RBAC objects (no live cluster: the live checks are the plugin
 * integration test's and the smoke check's).
 */

import { describe, test, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, runHelmTemplate } from './_helpers/helm-template';
import type { HelmTemplateOptions } from './_helpers/helm-template';

interface Rule {
  apiGroups?: string[];
  resources?: string[];
  resourceNames?: string[];
  nonResourceURLs?: string[];
  verbs: string[];
}
interface Doc {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  rules?: Rule[];
  roleRef?: { apiGroup: string; kind: string; name: string };
  subjects?: Array<{ kind: string; name: string; namespace?: string }>;
  spec?: { template?: { spec?: { serviceAccountName?: string } } };
}
/** A request the server makes through the plugin: what it is, the verb, the API group ('' is core), the resource and, for one named object, its name. */
type Call = [call: string, verb: string, group: string, resource: string, name?: string];

const RELEASE = 'rbac';
const FULLNAME = 'rbac-nlp-ms';
const NAMESPACE = 'nlp-ms';
const KEY = 'serviceAccount.wildcardClusterRole';
const RBAC_API_GROUP = 'rbac.authorization.k8s.io';
const RBAC_KINDS = ['ServiceAccount', 'Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding'];

/** design D3: S9 to S12 */
const CLUSTER_RULES: Rule[] = [
  { apiGroups: ['apiextensions.k8s.io'], resources: ['customresourcedefinitions'], resourceNames: ['clusterpolicies.kyverno.io'], verbs: ['get'] },
  { apiGroups: ['admissionregistration.k8s.io'], resources: ['validatingwebhookconfigurations'], resourceNames: ['kyverno-resource-validating-webhook-cfg'], verbs: ['get'] },
  { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['kyverno-admission-controller'], verbs: ['get'] },
  { apiGroups: [''], resources: ['namespaces'], resourceNames: ['kube-system'], verbs: ['get'] },
];
/** design D2: S1 to S7 */
const ROLE_RULES: Rule[] = [
  { apiGroups: ['batch'], resources: ['jobs'], verbs: ['get', 'create', 'delete'] },
  { apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] },
  { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
];
/** The three rules the ClusterRole had before the change (charts/templates/clusterrole.yaml on main at f5ca32e9). */
const WILDCARD_RULES: Rule[] = [
  { apiGroups: ['*'], resources: ['*'], verbs: ['get', 'list', 'watch'] },
  { apiGroups: ['*'], resources: ['*'], verbs: ['create', 'update', 'patch', 'delete'] },
  { nonResourceURLs: ['*'], verbs: ['get'] },
];
/** The requests of design.md's call-site survey that need a rule. S8 (/version) needs none: system:discovery grants it. */
const SERVER_CALLS: Call[] = [
  ['S1, S2 read a Job', 'get', 'batch', 'jobs'],
  ['S1 create the Job', 'create', 'batch', 'jobs'],
  ['S3, S4 list the Job pods', 'list', '', 'pods'],
  ['S5, S7 read a pod', 'get', '', 'pods'],
  ['S5, S7 read a pod log', 'get', '', 'pods/log'],
  ['S6 delete the Job', 'delete', 'batch', 'jobs'],
  ['S9 read the Kyverno CRD', 'get', 'apiextensions.k8s.io', 'customresourcedefinitions', 'clusterpolicies.kyverno.io'],
  ['S10 read the Kyverno admission controller', 'get', 'apps', 'deployments', 'kyverno-admission-controller'],
  ['S11 read the Kyverno validating webhook configuration', 'get', 'admissionregistration.k8s.io', 'validatingwebhookconfigurations', 'kyverno-resource-validating-webhook-cfg'],
  ['S12 read the Namespace kube-system', 'get', '', 'namespaces', 'kube-system'],
];
const NEVER_GRANTED_RESOURCES = [
  'secrets', 'configmaps', 'serviceaccounts', 'serviceaccounts/token', 'pods/exec', 'pods/attach', 'pods/portforward',
  'pods/ephemeralcontainers', 'roles', 'rolebindings', 'clusterroles', 'clusterrolebindings', 'nodes',
];
const NEVER_GRANTED_VERBS = ['bind', 'escalate', 'impersonate'];

const withNamespace = (options: HelmTemplateOptions = {}, namespace = NAMESPACE): HelmTemplateOptions => ({ release: RELEASE, ...options, args: ['--namespace', namespace] });
const render = (options?: HelmTemplateOptions, namespace?: string): Doc[] => helmTemplateDocs<Doc>(withNamespace(options, namespace));
/** The render, as a result: a refusal has a non-zero status and the chart's message in stderr, it does not throw. */
const tryRender = (options: HelmTemplateOptions) => runHelmTemplate(withNamespace(options));

/** The RBAC objects of the chart's own templates: the Qdrant subchart renders a ServiceAccount of its own, which these requirements do not cover. */
const rbacOf = (docs: Doc[]) => docs.filter((doc) => RBAC_KINDS.includes(doc.kind) && doc.metadata.labels?.['app.kubernetes.io/name'] !== 'qdrant');
/** The one object of this kind that the chart renders. */
const only = (docs: Doc[], kind: string): Doc => {
  const found = rbacOf(docs).filter((doc) => doc.kind === kind);
  expect(found.map((doc) => doc.metadata.name), `the ${kind} objects the chart renders`).toHaveLength(1);
  return found[0];
};
const rulesOf = (docs: Doc[]): Rule[] => docs.filter((doc) => doc.kind === 'Role' || doc.kind === 'ClusterRole').flatMap((doc) => doc.rules ?? []);

/** Rules as a set: each rule's keys and lists sorted and the rules in one order, so the order the template writes them in is not pinned. */
const canonical = (rule: Rule) => Object.fromEntries(Object.entries(rule).sort(([a], [b]) => a.localeCompare(b)).map(([field, list]: [string, string[]]) => [field, [...list].sort()]));
const asSet = (rules: Rule[] = []) => rules.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** Whether a rule field lists `value` or a wildcard that covers it, as the API server's RBAC authorizer reads it (a `*` is a rule for everything). */
const covers = (list: string[] | undefined, value: string): boolean => list?.includes('*') === true || list?.includes(value) === true;
/** Whether the rules let an account `verb` the `resource` of API group `group` (one named object when `name` is given). A rule with resourceNames never covers a request without a name. */
const allows = (rules: Rule[], verb: string, group: string, resource: string, name?: string): boolean =>
  rules.some(
    (rule) =>
      covers(rule.verbs, verb) &&
      covers(rule.apiGroups, group) &&
      covers(rule.resources, resource) &&
      (rule.resourceNames === undefined || (name !== undefined && rule.resourceNames.includes(name)))
  );

/** A binding of a Role or ClusterRole of the chart's full name to the chart's ServiceAccount, which is in `namespace`. */
function expectBinds(binding: Doc, roleKind: 'Role' | 'ClusterRole', account = FULLNAME, namespace = NAMESPACE): void {
  expect(binding.roleRef).toEqual({ apiGroup: RBAC_API_GROUP, kind: roleKind, name: FULLNAME });
  expect(binding.subjects).toEqual([{ kind: 'ServiceAccount', name: account, namespace }]);
}

/** The RBAC of a default install: the ClusterRole of four reads, the Role of the Job, and both bindings. */
function expectNarrowedRbac(docs: Doc[]): void {
  expect(asSet(only(docs, 'ClusterRole').rules)).toEqual(asSet(CLUSTER_RULES));
  expect(asSet(only(docs, 'Role').rules)).toEqual(asSet(ROLE_RULES));
  expectBinds(only(docs, 'RoleBinding'), 'Role');
  expectBinds(only(docs, 'ClusterRoleBinding'), 'ClusterRole');
}

describe('the default values: a Role in the release namespace and a ClusterRole of four named reads', () => {
  let docs: Doc[];
  beforeAll(() => {
    docs = render();
  });

  test('the ClusterRole keeps its name and grants exactly four get rules, each with resourceNames', () => {
    const clusterRole = only(docs, 'ClusterRole');

    expect(clusterRole.metadata.name).toBe(FULLNAME);
    expect(asSet(clusterRole.rules)).toEqual(asSet(CLUSTER_RULES));
  });

  test('no rule of any Role or ClusterRole has a * in apiGroups, resources, verbs or nonResourceURLs', () => {
    const wildcards = rulesOf(docs).filter((rule) => [rule.apiGroups, rule.resources, rule.verbs, rule.nonResourceURLs].some((list) => list?.some((entry) => entry.includes('*'))));

    expect(wildcards).toEqual([]);
  });

  test('no rule names nonResourceURLs: system:discovery already gives every account the discovery URLs and /version', () => {
    expect(rulesOf(docs).filter((rule) => rule.nonResourceURLs !== undefined)).toEqual([]);
  });

  test('the ClusterRoleBinding still binds the ClusterRole to the chart ServiceAccount', () => {
    expectBinds(only(docs, 'ClusterRoleBinding'), 'ClusterRole');
  });

  test('the Role is in the release namespace and grants exactly the Job, pod and pod log rules', () => {
    const role = only(docs, 'Role');

    expect(role.metadata.name).toBe(FULLNAME);
    expect(role.metadata.namespace).toBe(NAMESPACE);
    expect(asSet(role.rules)).toEqual(asSet(ROLE_RULES));
  });

  test('the RoleBinding is in the release namespace and binds the Role to the chart ServiceAccount in it', () => {
    const binding = only(docs, 'RoleBinding');

    expect(binding.metadata.namespace).toBe(NAMESPACE);
    expectBinds(binding, 'Role');
  });

  test('no rule names Secrets, ConfigMaps, ServiceAccounts, tokens, exec, attach, port-forward, ephemeral containers, RBAC objects or nodes', () => {
    expect(NEVER_GRANTED_RESOURCES.filter((resource) => rulesOf(docs).some((rule) => covers(rule.resources, resource)))).toEqual([]);
  });

  test('no rule grants bind, escalate or impersonate', () => {
    expect(NEVER_GRANTED_VERBS.filter((verb) => rulesOf(docs).some((rule) => covers(rule.verbs, verb)))).toEqual([]);
  });

  test('no rule lets the account list or watch namespaces', () => {
    const onNamespaces = rulesOf(docs).filter((rule) => covers(rule.resources, 'namespaces'));

    expect(onNamespaces.filter((rule) => covers(rule.verbs, 'list') || covers(rule.verbs, 'watch'))).toEqual([]);
  });

  test.each(SERVER_CALLS)('the server call "%s" is allowed', (_call, verb, group, resource, name) => {
    expect(allows(rulesOf(docs), verb, group, resource, name)).toBe(true);
  });
});

describe('the Role and the RoleBinding are rendered like the ClusterRole', () => {
  let docs: Doc[];
  beforeAll(() => {
    docs = render({ set: ['annotations.team=platform'] });
  });

  test.each(['Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding'])('the %s has the chart labels and the global annotations', (kind) => {
    const { labels, annotations } = only(docs, kind).metadata;

    expect(labels).toMatchObject({ 'app.kubernetes.io/name': 'nlp-ms', 'app.kubernetes.io/instance': RELEASE, 'app.kubernetes.io/managed-by': 'Helm' });
    expect(annotations).toEqual({ team: 'platform' });
  });
});

describe('another release namespace and a renamed ServiceAccount', () => {
  test('a release in another namespace gets its Role and RoleBinding there, for the account there', () => {
    const docs = render({}, 'other');

    expect(only(docs, 'Role').metadata.namespace).toBe('other');
    expect(only(docs, 'RoleBinding').metadata.namespace).toBe('other');
    expectBinds(only(docs, 'RoleBinding'), 'Role', FULLNAME, 'other');
  });

  test('serviceAccount.name renames the account and the subjects of both bindings, and not the Role or the ClusterRole', () => {
    const docs = render({ set: ['serviceAccount.name=custom-sa'] });

    expect(only(docs, 'ServiceAccount').metadata.name).toBe('custom-sa');
    expectBinds(only(docs, 'RoleBinding'), 'Role', 'custom-sa');
    expectBinds(only(docs, 'ClusterRoleBinding'), 'ClusterRole', 'custom-sa');
    expect([only(docs, 'Role'), only(docs, 'ClusterRole')].map((doc) => doc.metadata.name)).toEqual([FULLNAME, FULLNAME]);
  });
});

describe('serviceAccount.wildcardClusterRole', () => {
  test('values.yaml declares it, false', () => {
    const values = yaml.load(fs.readFileSync(path.join(__dirname, '../../../charts/values.yaml'), 'utf-8')) as { serviceAccount: { wildcardClusterRole?: unknown } };

    expect(values.serviceAccount.wildcardClusterRole).toBe(false);
  });

  describe('true restores the wildcard', () => {
    let docs: Doc[];
    beforeAll(() => {
      docs = render({ set: [`${KEY}=true`] });
    });

    test('the ClusterRole has exactly the three rules it had before the change', () => {
      expect(asSet(only(docs, 'ClusterRole').rules)).toEqual(asSet(WILDCARD_RULES));
    });

    test('no Role and no RoleBinding are rendered: the wildcard covers them', () => {
      expect(docs.filter((doc) => doc.kind === 'Role' || doc.kind === 'RoleBinding')).toEqual([]);
    });

    test('the ClusterRoleBinding still binds the ClusterRole to the chart ServiceAccount', () => {
      expectBinds(only(docs, 'ClusterRoleBinding'), 'ClusterRole');
    });
  });

  // helm template drops a chart default only with null, which removes the key: the render an older release's values give
  // under --reuse-values (the key is not in them), as far as the template can see (design D6).
  test.each<[string, HelmTemplateOptions]>([
    ['false', { set: [`${KEY}=false`] }],
    ['null, a missing key to the template', { setJson: [`${KEY}=null`] }],
  ])('%s renders the RBAC of a default install', (_label, options) => {
    expectNarrowedRbac(render(options));
  });

  // A Go template reads a non-empty string as true, so "false" from --set-string would turn the wildcard on if it were not refused.
  test.each<[string, HelmTemplateOptions]>([
    ['the string "false" (--set-string)', { setString: [`${KEY}=false`] }],
    ['the string "true" (--set-string)', { setString: [`${KEY}=true`] }],
    ['the number 1', { setJson: [`${KEY}=1`] }],
    ['the number 0', { setJson: [`${KEY}=0`] }],
    ['a list', { setJson: [`${KEY}=[true]`] }],
    ['an empty list', { setJson: [`${KEY}=[]`] }],
    ['a map', { setJson: [`${KEY}={"enabled":true}`] }],
    ['an empty map', { setJson: [`${KEY}={}`] }],
  ])('%s fails the render, and the error names the key', (_label, options) => {
    const run = tryRender(options);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('execution error');
    expect(run.stderr).toContain(KEY);
  });

  test('serviceAccount.create=false renders no RBAC, so a value that is not a boolean is not checked', () => {
    expect(tryRender({ set: ['serviceAccount.create=false'], setString: [`${KEY}=false`] }).status).toBe(0);
  });
});

describe('serviceAccount.create=false renders no RBAC for the chart account', () => {
  test.each([true, false])('with wildcardClusterRole=%s no ServiceAccount, Role, RoleBinding, ClusterRole or ClusterRoleBinding is rendered, and the plugin runs as the account that was named', (wildcard) => {
    const docs = render({ set: ['serviceAccount.create=false', 'serviceAccount.name=byo-sa', `${KEY}=${wildcard}`] });
    const plugin = docs.find((doc) => doc.kind === 'Deployment' && doc.metadata.name.endsWith('-agentic-tools'));

    expect(rbacOf(docs)).toEqual([]);
    expect(plugin?.spec?.template?.spec?.serviceAccountName).toBe('byo-sa');
  });
});
