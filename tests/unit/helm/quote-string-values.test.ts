/**
 * Unit Test: every string value the chart interpolates is quoted (GitHub issue #437)
 *
 * Several string fields of the chart (secrets.*.keyName, secrets.name, mcpServers.*.auth.*.existingSecret.{name,key},
 * postgres.external.existingSecretName, the image fields, the names derived from fullnameOverride, ...) were rendered
 * without `| quote`. A value with a newline is then parsed as more YAML: the #406 audit rendered one that appended
 * `POSTGRES_HOST: ""` and `MCP_STATELESS_FALLBACK: "false"` after the chart's own env entries, which would undo the
 * single-replica guard's protections above one replica.
 *
 * For each field, the test renders the chart with a multi-line value that tries to add an env entry and a key, and checks
 * that the render still parses, adds no document, no env entry and no key, and that the value comes back from the parsed
 * YAML exactly as it was set, i.e. as one scalar. Numeric fields (ports, instances) are checked to be whole numbers
 * (GitHub #488), so the value cannot carry YAML: the render fails and nothing is rendered.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs } from './_helpers/helm-template';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Values = { [key: string]: Json };

/** A multi-line value in the shape the #406 audit used: it closes the field and adds an env entry and a key. */
const PAYLOAD = 'v\n        - name: INJECTED_ENV\ninjected_key: y';

/** Values that turn on every template that interpolates a string, so each field below is rendered somewhere. */
function fullProfile(): Values {
  return {
    secrets: {
      auth: { token: 't' },
      anthropic: { apiKey: 'a' },
      openai: { apiKey: 'o' },
      aiProviderKey: 'k',
      customEmbeddings: { apiKey: 'c' },
      dispatchToken: { token: 'd' },
      icMsBearerToken: { token: 'i' },
      idMsBearerToken: { token: 'j' },
      // GitHub #619: with any credential value supplied the chart owns the Secret, and while the plugin's authentication is on (the
      // default) it then needs both plugin tokens, two different values that the plugin would accept (32 or more visible-ASCII characters,
      // audit finding A-003). Placeholders: this test is about quoting, not about tokens.
      pluginServerToken: { token: 's'.repeat(32) },
      pluginWorkerToken: { token: 'w'.repeat(32) },
    },
    ingress: { enabled: true, tls: { enabled: true } },
    corporateCa: { configMapName: 'corp-ca', key: 'ca.pem' },
    mcpServers: {
      alpha: {
        enabled: true,
        endpoint: 'http://a/mcp',
        attachTo: ['x'],
        auth: {
          token: { existingSecret: { name: 's-a', key: 'k-a' } },
          headers: { existingSecret: { name: 's-h', key: 'k-h' } },
          oauth: {
            clientId: 'cid',
            existingSecret: { name: 's-o', key: 'k-o' },
          },
        },
      },
    },
    plugins: {
      'other-plug': {
        enabled: true,
        image: { repository: 'ghcr.io/x/other', tag: '3.0.0' },
        port: 9090,
        serviceAccountName: 'sa-y',
      },
    },
    localEmbeddings: {
      enabled: true,
      image: { repository: 'le/img', tag: '1' },
      model: 'bge',
    },
    knowledgeSync: {
      enabled: true,
      sources: [
        {
          name: 'src1',
          schedule: '0 * * * *',
          basePath: 'docs',
          repository: {
            url: 'https://g/r.git',
            branch: 'main',
            secretRef: { name: 'gs', key: 'gk' },
          },
        },
      ],
    },
  };
}

/** Postgres outside the cluster, no cache of its own, and a Gateway the chart creates. */
function externalProfile(withCertificateRefs: boolean): Values {
  return {
    postgres: {
      enabled: false,
      external: {
        host: 'db.example.com',
        port: 5432,
        database: 'audit',
        user: 'au',
        existingSecretName: 'ext-db-secret',
      },
      // The restricted database roles (#423): their password Secrets are the operator's with an external database.
      credentials: {
        mode: 'separate',
        server: { user: 'srv', existingSecretName: 'ext-db-server' },
        retention: { user: 'ret', existingSecretName: 'ext-db-retention' },
      },
    },
    cache: { enabled: false, external: { url: 'rediss://u:p@h:6379' } },
    gateway: {
      create: true,
      className: 'istio',
      listeners: {
        http: { enabled: true, hostname: 'a.example.com' },
        https: {
          enabled: true,
          hostname: 'b.example.com',
          secretName: 'b-tls',
          certificateRefs: withCertificateRefs
            ? [{ name: 'cert1', kind: 'Secret', group: '', namespace: 'certs' }]
            : [],
        },
      },
    },
  };
}

/** An external Redis and a custom LLM endpoint whose URL and headers are in Secrets of the operator's (GitHub #717). */
function secretRefsProfile(): Values {
  return {
    cache: { enabled: false, external: { existingSecret: { name: 'redis-secret', key: 'uri' } } },
    ai: { customEndpoint: { enabled: true, headersExistingSecret: { name: 'llm-secret', key: 'headers' } } },
  };
}

/** An existing Gateway the chart only references. */
function referenceProfile(): Values {
  return {
    gateway: {
      name: 'shared-gw',
      namespace: 'gw-system',
      listeners: {
        http: { hostname: 'h.example.com' },
        https: { hostname: 'h2.example.com' },
      },
      timeouts: { request: '30s', backendRequest: '20s' },
    },
  };
}

interface Field {
  /** The values path, dot separated; a number segment is an array index. */
  path: string;
  profile: () => Values;
  /** The field is a number (checked to be a whole number), so a payload fails the render instead of being rendered. */
  numeric?: true;
  /** The payload replaces the map key at this path, not the value. */
  key?: true;
}

const full = fullProfile;
const external = () => externalProfile(false);
const externalRefs = () => externalProfile(true);

const FIELDS: Field[] = [
  // the server Deployment and the Secret: the fields the issue names
  ...[
    'secrets.name',
    'secrets.auth.keyName',
    'secrets.anthropic.keyName',
    'secrets.openai.keyName',
    'secrets.aiProviderKeyName',
    'secrets.customEmbeddings.keyName',
    'secrets.dispatchToken.keyName',
    'secrets.icMsBearerToken.keyName',
    'secrets.idMsBearerToken.keyName',
    'secrets.pluginServerToken.keyName',
    'secrets.pluginWorkerToken.keyName',
    'mcpServers.alpha.auth.token.existingSecret.name',
    'mcpServers.alpha.auth.token.existingSecret.key',
    'mcpServers.alpha.auth.headers.existingSecret.name',
    'mcpServers.alpha.auth.headers.existingSecret.key',
    'mcpServers.alpha.auth.oauth.existingSecret.name',
    'mcpServers.alpha.auth.oauth.existingSecret.key',
    'image.repository',
    'image.tag',
    'image.pullPolicy',
    'fullnameOverride',
    'nameOverride',
    'serviceAccount.name',
    'corporateCa.key',
    'corporateCa.configMapName',
    'ingress.className',
    'ingress.host',
    'ingress.tls.secretName',
    'postgres.imageName',
    'postgres.storage.size',
    'postgres.database',
    'postgres.owner',
    'cache.image.repository',
    'cache.image.tag',
    'localEmbeddings.image.repository',
    'localEmbeddings.image.tag',
    'plugins.agentic-tools.image.repository',
    'plugins.agentic-tools.image.tag',
    'plugins.agentic-tools.image.pullPolicy',
    'plugins.other-plug.image.pullPolicy',
    'plugins.other-plug.serviceAccountName',
    'knowledgeSync.sources.0.name',
    'knowledgeSync.sources.0.repository.secretRef.name',
    'knowledgeSync.sources.0.repository.secretRef.key',
  ].map((path): Field => ({ path, profile: full })),
  { path: 'postgres.instances', profile: full, numeric: true },
  { path: 'plugins.agentic-tools.port', profile: full, numeric: true },
  // checked since #497: its text is a decimal computed by the chart, so a payload fails the render
  { path: 'postgres.external.port', profile: external, numeric: true },
  { path: 'mcpServers.alpha', profile: full, key: true },
  { path: 'plugins.other-plug', profile: full, key: true },
  // an external Postgres, and the Gateway the chart creates
  ...[
    'postgres.external.existingSecretName',
    'postgres.external.host',
    'postgres.external.database',
    'postgres.external.user',
    'postgres.credentials.server.existingSecretName',
    'postgres.credentials.retention.existingSecretName',
    'gateway.className',
    'gateway.listeners.http.hostname',
    'gateway.listeners.https.hostname',
    'gateway.listeners.https.secretName',
  ].map((path): Field => ({ path, profile: external })),
  ...[
    'gateway.listeners.https.certificateRefs.0.name',
    'gateway.listeners.https.certificateRefs.0.kind',
    'gateway.listeners.https.certificateRefs.0.namespace',
  ].map((path): Field => ({ path, profile: externalRefs })),
  // the references to Secrets of the operator's (GitHub #717)
  ...[
    'cache.external.existingSecret.name',
    'cache.external.existingSecret.key',
    'ai.customEndpoint.headersExistingSecret.name',
    'ai.customEndpoint.headersExistingSecret.key',
  ].map((path): Field => ({ path, profile: secretRefsProfile })),
  // an existing Gateway the chart references
  ...[
    'gateway.name',
    'gateway.namespace',
    'gateway.timeouts.request',
    'gateway.timeouts.backendRequest',
  ].map((path): Field => ({ path, profile: referenceProfile })),
];

function setPath(root: Values, path: string, value: Json, key?: true): void {
  const segments = path.split('.');
  let node: Record<string | number, Json> = root;
  for (const segment of segments.slice(0, -1)) {
    const index = /^\d+$/.test(segment) ? Number(segment) : segment;
    if (node[index] === undefined) node[index] = {};
    node = node[index] as Record<string | number, Json>;
  }
  const last = segments[segments.length - 1];
  const lastIndex = /^\d+$/.test(last) ? Number(last) : last;
  if (key) {
    node[value as string] = node[lastIndex];
    delete node[lastIndex];
  } else {
    node[lastIndex] = value;
  }
}

/** The chart rendered with `values` as the values file (one JSON document, which is YAML) on stdin. */
function renderText(values: Values): string {
  return helmTemplateText({ release: 'rel', values: JSON.stringify(values) });
}

function render(values: Values): unknown[] {
  return parseYamlDocs(renderText(values));
}

function kinds(docs: unknown[]): string[] {
  return docs.map(doc => String((doc as { kind?: string }).kind));
}

/** The entries of every `env` list anywhere in the render, in every Deployment, CronJob and Job. */
function envEntryCount(node: unknown): number {
  if (Array.isArray(node)) {
    return node.reduce<number>((sum, item) => sum + envEntryCount(item), 0);
  }
  if (node && typeof node === 'object') {
    return Object.entries(node).reduce<number>(
      (sum, [key, child]) =>
        sum +
        (key === 'env' && Array.isArray(child) ? child.length : 0) +
        envEntryCount(child),
      0
    );
  }
  return 0;
}

function allKeys(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    node.forEach(item => allKeys(item, found));
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) {
      found.push(key);
      allKeys(child, found);
    }
  }
  return found;
}

function allStrings(node: unknown, found: string[] = []): string[] {
  if (typeof node === 'string') {
    found.push(node);
  } else if (Array.isArray(node)) {
    node.forEach(item => allStrings(item, found));
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) {
      found.push(key);
      allStrings(child, found);
    }
  }
  return found;
}

describe('every string value the chart interpolates is quoted (#437)', () => {
  const baselines = new Map<() => Values, unknown[]>();

  function baseline(profile: () => Values): unknown[] {
    let docs = baselines.get(profile);
    if (!docs) {
      docs = render(profile());
      baselines.set(profile, docs);
    }
    return docs;
  }

  test.each(FIELDS.map(field => [field.path, field] as const))(
    '%s: a multi-line value stays one scalar',
    (_path, field) => {
      const before = baseline(field.profile);
      const values = field.profile();
      setPath(values, field.path, PAYLOAD, field.key);

      if (field.numeric) {
        // Nothing is rendered, so nothing can be injected (GitHub #488: the numeric fields are checked, not converted).
        expect(() => render(values)).toThrow(/must be a whole number/);
        return;
      }
      const docs = render(values);

      expect(kinds(docs)).toEqual(kinds(before));
      expect(envEntryCount(docs)).toBe(envEntryCount(before));
      expect(allKeys(docs)).not.toContain('injected_key');
      if (!field.key) {
        expect(allStrings(docs).some(text => text.includes(PAYLOAD))).toBe(
          true
        );
      }
    },
    30_000
  );

  // the chart's defaults are port 8080 and one Postgres instance, so these values must come from the test
  test('a numeric field given a number renders that number unquoted', () => {
    const values = fullProfile();
    setPath(values, 'plugins.agentic-tools.port', 8081);
    setPath(values, 'postgres.instances', 3);
    const text = renderText(values);
    expect(text).toContain('containerPort: 8081');
    expect(text).toContain('instances: 3');
    expect(text).not.toContain('containerPort: 8080');
  });

  test('a port given as a numeric string renders as an unquoted number', () => {
    const values = fullProfile();
    setPath(values, 'plugins.agentic-tools.port', '8082');
    const text = renderText(values);
    expect(text).toContain('containerPort: 8082');
    expect(text).not.toContain('containerPort: "8082"');
    expect(text).not.toContain('containerPort: 8080');
  });

  describe('an image with a missing part renders as before the quoting', () => {
    function pluginImages(image: Json): string[] {
      const values = fullProfile();
      setPath(values, 'plugins.other-plug.image', image);
      interface Workload {
        kind?: string;
        spec?: { template?: { spec?: { containers?: { image: string }[] } } };
      }
      return (render(values) as Workload[])
        .filter(doc => doc.kind === 'Deployment')
        .flatMap(doc => doc.spec?.template?.spec?.containers ?? [])
        .map(container => container.image);
    }

    test('a plugin with no tag renders the repository and a colon', () => {
      expect(pluginImages({ repository: 'ghcr.io/x/other' })).toContain(
        'ghcr.io/x/other:'
      );
    });

    test('a plugin with no repository renders a colon and the tag', () => {
      expect(pluginImages({ tag: '3.0.0' })).toContain(':3.0.0');
    });

    test('a numeric tag renders as its decimal text', () => {
      expect(pluginImages({ repository: 'ghcr.io/x/other', tag: 3 })).toContain(
        'ghcr.io/x/other:3'
      );
    });

    test('a missing tag and a present one never render <nil>', () => {
      const values = fullProfile();
      setPath(values, 'plugins.other-plug.image', { repository: 'r/x' });
      expect(renderText(values)).not.toMatch(/<nil>|<no value>/);
    });
  });
});
