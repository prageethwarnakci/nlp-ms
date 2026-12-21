/**
 * Unit Test: Audit Trail Postgres/Redis Helm Chart Templates (PRD #40, Task 1, Subtask 1.2)
 *
 * Covers the one gap not already proven by tests/integration/workflows/audit-trail-e2e.test.ts
 * (which only ever runs against the chart's default values): the dual-mode
 * config paths — postgres.enabled=false (external/SaaS Postgres) and
 * cache.enabled=false (external/SaaS Redis) — plus the audit-retention
 * CronJob/migrate-Job gating that gets skipped entirely when neither
 * in-cluster nor external Postgres is configured.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs, setEntries } from './_helpers/helm-template';

interface CnpgCluster {
  apiVersion: string;
  kind: 'Cluster';
  metadata: { name: string };
  spec: {
    instances: number;
    imageName?: string;
    storage: { size: string };
    bootstrap: { initdb: { database: string; owner: string } };
  };
}

interface RedisDeployment {
  kind: 'Deployment';
  metadata: { name: string };
  spec: {
    template: {
      spec: {
        containers: Array<{ image: string; args: string[] }>;
      };
    };
  };
}

interface RedisService {
  kind: 'Service';
  metadata: { name: string };
}

interface AppDeployment {
  kind: 'Deployment';
  metadata: { name: string };
  spec: {
    template: {
      spec: {
        containers: Array<{ name: string; env?: Array<{ name: string; value?: string; valueFrom?: { secretKeyRef: { name: string; key: string } } }> }>;
      };
    };
  };
}

interface CronJob {
  kind: 'CronJob';
  metadata: { name: string };
}

interface HookJob {
  kind: 'Job';
  metadata: { name: string; annotations?: Record<string, string> };
}

describe.concurrent('Audit Trail Postgres/Redis Helm Chart Templates', () => {
  function helmTemplate(values: Record<string, unknown>): string {
    return helmTemplateText({ release: 'test-audit', set: setEntries(values) });
  }

  function findAllByKind<T>(docs: unknown[], kind: string, nameIncludes?: string): T[] {
    return docs.filter(
      (doc): doc is T =>
        typeof doc === 'object' &&
        doc !== null &&
        'kind' in doc &&
        (doc as { kind: unknown }).kind === kind &&
        (!nameIncludes || ((doc as any).metadata?.name ?? '').includes(nameIncludes))
    );
  }

  describe('CNPG Cluster (postgres-cluster.yaml)', () => {
    test('renders a Cluster with configured instances/storage/database/owner when postgres.enabled=true', () => {
      const docs = parseYamlDocs(helmTemplate({ 'postgres.enabled': true }));
      const clusters = findAllByKind<CnpgCluster>(docs, 'Cluster');

      expect(clusters).toHaveLength(1);
      expect(clusters[0].apiVersion).toBe('postgresql.cnpg.io/v1');
      expect(clusters[0].spec.instances).toBe(1);
      expect(clusters[0].spec.storage.size).toBe('10Gi');
      expect(clusters[0].spec.bootstrap.initdb.database).toBe('nlp_audit_trail');
      expect(clusters[0].spec.bootstrap.initdb.owner).toBe('nlp_audit');
    });

    test('respects a non-default instance count', () => {
      const docs = parseYamlDocs(helmTemplate({ 'postgres.enabled': true, 'postgres.instances': 3 }));
      const clusters = findAllByKind<CnpgCluster>(docs, 'Cluster');

      expect(clusters[0].spec.instances).toBe(3);
    });

    test('renders no Cluster when postgres.enabled=false', () => {
      const docs = parseYamlDocs(helmTemplate({ 'postgres.enabled': false }));
      const clusters = findAllByKind<CnpgCluster>(docs, 'Cluster');

      expect(clusters).toHaveLength(0);
    });
  });

  describe('Redis (redis.yaml)', () => {
    test('renders Deployment + Service with configured maxMemory when cache.enabled=true', () => {
      const docs = parseYamlDocs(helmTemplate({ 'cache.enabled': true, 'cache.maxMemory': '512mb' }));
      const deployments = findAllByKind<RedisDeployment>(docs, 'Deployment', 'audit-cache');
      const services = findAllByKind<RedisService>(docs, 'Service', 'audit-cache');

      expect(deployments).toHaveLength(1);
      expect(services).toHaveLength(1);
      expect(deployments[0].spec.template.spec.containers[0].args).toContain('512mb');
      expect(deployments[0].spec.template.spec.containers[0].args).toContain('--save');
    });

    test('renders no Redis Deployment/Service when cache.enabled=false', () => {
      const docs = parseYamlDocs(helmTemplate({ 'cache.enabled': false }));
      const deployments = findAllByKind<RedisDeployment>(docs, 'Deployment', 'audit-cache');
      const services = findAllByKind<RedisService>(docs, 'Service', 'audit-cache');

      expect(deployments).toHaveLength(0);
      expect(services).toHaveLength(0);
    });
  });

  describe('App Deployment env vars (nlp-ms.auditPostgresEnv + REDIS_URL)', () => {
    function appEnv(output: string): Array<{ name: string; value?: string; valueFrom?: { secretKeyRef: { name: string; key: string } } }> {
      const docs = parseYamlDocs(output);
      const app = findAllByKind<AppDeployment>(docs, 'Deployment', 'test-audit')
        .find((d) => d.spec.template.spec.containers.some((c) => c.name === 'server'));
      const container = app?.spec.template.spec.containers.find((c) => c.name === 'server');
      return container?.env ?? [];
    }

    function envVar(env: ReturnType<typeof appEnv>, name: string) {
      return env.find((e) => e.name === name);
    }

    test('wires POSTGRES_HOST to the in-cluster CNPG service and the server role\'s credential when postgres.enabled=true (#423)', () => {
      const env = appEnv(helmTemplate({ 'postgres.enabled': true }));

      expect(envVar(env, 'POSTGRES_HOST')?.value).toContain('audit-postgres-rw');
      expect(envVar(env, 'POSTGRES_PORT')?.value).toBe('5432');
      expect(envVar(env, 'POSTGRES_DB')?.value).toBe('nlp_audit_trail');
      expect(envVar(env, 'POSTGRES_USER')?.value).toBe('nlp_ms_server');
      expect(envVar(env, 'POSTGRES_PASSWORD')?.valueFrom?.secretKeyRef).toEqual({ name: expect.stringContaining('audit-postgres-server-password'), key: 'password' });
    });

    test('wires POSTGRES_* to external.* literal values + existingSecretName when postgres.enabled=false with external.host set', () => {
      const env = appEnv(
        helmTemplate({
          'postgres.enabled': false,
          'postgres.external.host': 'rds.example.internal',
          'postgres.external.port': 5433,
          'postgres.external.database': 'prod_audit',
          'postgres.external.user': 'prod_user',
          'postgres.external.existingSecretName': 'rds-audit-creds',
          // The external database's owner credential for every workload: the separate roles are in audit-database-roles.test.ts.
          'postgres.credentials.mode': 'single',
        })
      );

      expect(envVar(env, 'POSTGRES_HOST')?.value).toBe('rds.example.internal');
      expect(envVar(env, 'POSTGRES_PORT')?.value).toBe('5433');
      expect(envVar(env, 'POSTGRES_DB')?.value).toBe('prod_audit');
      expect(envVar(env, 'POSTGRES_USER')?.value).toBe('prod_user');
      expect(envVar(env, 'POSTGRES_PASSWORD')?.valueFrom?.secretKeyRef.name).toBe('rds-audit-creds');
      expect(envVar(env, 'POSTGRES_PASSWORD')?.valueFrom?.secretKeyRef.key).toBe('password');
    });

    test('emits no POSTGRES_* env vars when postgres.enabled=false and no external.host is configured', () => {
      const env = appEnv(helmTemplate({ 'postgres.enabled': false, 'postgres.external.host': '' }));

      expect(envVar(env, 'POSTGRES_HOST')).toBeUndefined();
      expect(envVar(env, 'POSTGRES_PORT')).toBeUndefined();
      expect(envVar(env, 'POSTGRES_DB')).toBeUndefined();
      expect(envVar(env, 'POSTGRES_USER')).toBeUndefined();
      expect(envVar(env, 'POSTGRES_PASSWORD')).toBeUndefined();
    });

    test('wires REDIS_URL to the in-cluster service when cache.enabled=true', () => {
      const env = appEnv(helmTemplate({ 'cache.enabled': true }));

      expect(envVar(env, 'REDIS_URL')?.value).toContain('audit-cache');
      expect(envVar(env, 'REDIS_URL')?.value).toContain('redis://');
    });

    // The URL holds credentials, so the server takes it from a Secret (GitHub #717; pod-credentials.test.ts has the rest).
    test('wires REDIS_URL to cache.external.url, through a Secret, when cache.enabled=false', () => {
      const output = helmTemplate({ 'cache.enabled': false, 'cache.external.url': 'rediss://user:pass@managed-redis:6379' });

      expect(envVar(appEnv(output), 'REDIS_URL')).toEqual({
        name: 'REDIS_URL',
        valueFrom: { secretKeyRef: { name: 'test-audit-nlp-ms-env-credentials', key: 'redis-url' } },
      });
      expect(output).not.toContain('rediss://user:pass@managed-redis:6379');
    });
  });

  describe('Audit retention CronJob + migrate hook Job gating (audit-retention-cronjob.yaml)', () => {
    test('renders CronJob + migrate Job when auditRetention.enabled and postgres.enabled=true', () => {
      const docs = parseYamlDocs(helmTemplate({ 'auditRetention.enabled': true, 'postgres.enabled': true }));

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(1);
      expect(findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate')).toHaveLength(1);
    });

    test('renders CronJob + migrate Job in external-Postgres mode (postgres.enabled=false, external.host set)', () => {
      const docs = parseYamlDocs(
        helmTemplate({
          'auditRetention.enabled': true,
          'postgres.enabled': false,
          'postgres.external.host': 'rds.example.internal',
          'postgres.credentials.mode': 'single',
        })
      );

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(1);
      expect(findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate')).toHaveLength(1);
    });

    test('renders neither job when postgres.enabled=false and no external.host — prevents a hook Job crashing on missing POSTGRES_HOST', () => {
      const docs = parseYamlDocs(
        helmTemplate({
          'auditRetention.enabled': true,
          'postgres.enabled': false,
          'postgres.external.host': '',
        })
      );

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(0);
      expect(findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate')).toHaveLength(0);
    });

    // GitHub issue #350 (OpenSpec change share-dispatch-spent-nonce-store, design D6): the server keeps spent dispatch
    // nonces in the audit Postgres whenever POSTGRES_* reaches it, and refuses every real write while the spent_nonces
    // table is missing. So the migrate hook renders whenever Postgres is configured, whatever auditRetention.enabled says;
    // only the retention CronJob keeps that switch.
    test('renders the migrate Job but not the CronJob when auditRetention.enabled=false with postgres.enabled=true', () => {
      const docs = parseYamlDocs(helmTemplate({ 'auditRetention.enabled': false, 'postgres.enabled': true }));

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(0);
      expect(findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate')).toHaveLength(1);
    });

    test('renders the migrate Job but not the CronJob when auditRetention.enabled=false with an external Postgres', () => {
      const docs = parseYamlDocs(
        helmTemplate({
          'auditRetention.enabled': false,
          'postgres.enabled': false,
          'postgres.external.host': 'rds.example.internal',
          'postgres.credentials.mode': 'single',
        })
      );

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(0);
      const migrate = findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate');
      expect(migrate).toHaveLength(1);
      expect(migrate[0].metadata.annotations?.['helm.sh/hook']).toBe('post-install,post-upgrade');
    });

    test('renders neither job when auditRetention.enabled=false and no Postgres is configured', () => {
      const docs = parseYamlDocs(
        helmTemplate({ 'auditRetention.enabled': false, 'postgres.enabled': false, 'postgres.external.host': '' })
      );

      expect(findAllByKind<CronJob>(docs, 'CronJob', 'audit-retention')).toHaveLength(0);
      expect(findAllByKind<HookJob>(docs, 'Job', 'audit-retention-migrate')).toHaveLength(0);
    });
  });
});
