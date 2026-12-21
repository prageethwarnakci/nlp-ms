/**
 * Unit Test: intent.dispatch.allowProxyWrites renders as IMS_PROXY_WRITES_ENABLED on the server container, only when it is true
 * (GitHub issue #805, OpenSpec change disable-ims-proxy-writes-by-default).
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs, type HelmTemplateOptions } from './_helpers/helm-template';

interface Resource {
  kind?: string;
  spec?: { template?: { spec?: { containers?: { name: string; env?: { name: string; value?: string }[] }[] } } };
}

const KEY = 'intent.dispatch.allowProxyWrites';

/** The server container's IMS_PROXY_WRITES_ENABLED entries. */
function proxyWrites(options: HelmTemplateOptions = {}): { name: string; value?: string }[] {
  const containers = helmTemplateDocs<Resource>(options)
    .filter((doc) => doc.kind === 'Deployment')
    .flatMap((doc) => doc.spec?.template?.spec?.containers ?? [])
    .filter((container) => container.name === 'server');
  expect(containers).toHaveLength(1);
  return (containers[0].env ?? []).filter((entry) => entry.name === 'IMS_PROXY_WRITES_ENABLED');
}

const ON = [{ name: 'IMS_PROXY_WRITES_ENABLED', value: 'true' }];

describe('intent.dispatch.allowProxyWrites', () => {
  test('is off with the default values', () => {
    expect(proxyWrites()).toEqual([]);
  });

  test.each<[string, HelmTemplateOptions]>([
    ['true', { set: [`${KEY}=true`] }],
    ['the string "true"', { setString: [`${KEY}=true`] }],
  ])('%s turns proxy writes on', (_name, options) => {
    expect(proxyWrites(options)).toEqual(ON);
  });

  test.each<[string, HelmTemplateOptions]>([
    ['false', { set: [`${KEY}=false`] }],
    ['the string "false"', { setString: [`${KEY}=false`] }],
    ['an unrecognised word', { setString: [`${KEY}=enabled`] }],
    ['null, as after a --reuse-values upgrade without the key', { setJson: [`${KEY}=null`] }],
  ])('%s leaves them off', (_name, options) => {
    expect(proxyWrites(options)).toEqual([]);
  });

  test('extraEnv can still set the variable itself', () => {
    expect(proxyWrites({ setJson: ['extraEnv=[{"name":"IMS_PROXY_WRITES_ENABLED","value":"true"}]'] })).toEqual(ON);
  });
});
