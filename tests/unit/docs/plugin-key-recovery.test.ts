/**
 * The recovery from missing plugin keys says to restart the server (GitHub issue #726).
 *
 * The server reads its plugin token through an optional secretKeyRef, so with an operator-owned Secret that lacks the keys the new
 * server pod starts without the token, and keeps none for as long as it runs: adding the keys changes no pod template, so a second
 * `helm upgrade` restarts nothing. Each place that tells an operator how to recover has to name the restart of the server
 * Deployment. These are checks of the text only; what Kubernetes and Helm do is recorded on #726.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');

const deploymentGuide = read('docs/ai-engine/setup/deployment.md');
const troubleshooting = read('docs/troubleshooting.md');

/** The restart of the server Deployment (not of `<release>-agentic-tools`), as the guide writes the command. */
const RESTART_SERVER = /rollout restart deployment\/(nlp-ms|<fullname>)(?![-\w])/;

/** The text from the first line that starts with `start` up to, not including, the first later line that matches `end`. */
function section(text: string, start: string, end: RegExp): string {
  const lines = text.split('\n');
  const from = lines.findIndex(line => line.startsWith(start));
  expect(from, `no line starts with ${JSON.stringify(start)}`).toBeGreaterThanOrEqual(0);
  const length = lines.slice(from + 1).findIndex(line => end.test(line));
  return lines.slice(from, length < 0 ? undefined : from + 1 + length).join('\n');
}

const upgradeSteps = section(deploymentGuide, '#### Install and upgrade, in this order', /^#### (?!Install)/);
/** A step of the numbered list, with its sub-bullets. */
const step = (number: number): string => section(upgradeSteps, `${number}. `, new RegExp(`^${number + 1}\\. `));
const rotation = section(deploymentGuide, '**Rotation.**', /^#### /);
const troubleshootingRow = section(troubleshooting, '| The plugin pod stays in `CreateContainerConfigError`', /^\|/);

describe('recovery from missing plugin keys (#726)', () => {
  it('step 2 or 4 of the upgrade says that the old plugin keeps serving and the new server cannot use it', () => {
    const text = `${step(2)}\n${step(4)}`;

    expect(text).toMatch(/old plugin (pod )?keeps serving/i);
    expect(text).toMatch(/new server (pod )?(cannot use|does not use)/i);
  });

  it('step 6 says to restart the server Deployment after adding the keys', () => {
    expect(step(6)).toMatch(RESTART_SERVER);
  });

  // The command is written for a release called `nlp-ms` in the namespace `nlp-ms`; another release has other names.
  it('step 6 says which namespace and Deployment name another release uses in that command', () => {
    expect(step(6)).toContain('<release>-nlp-ms');
    expect(step(6)).toContain('fullnameOverride');
    expect(step(6)).toMatch(/your release's namespace/i);
  });

  it('the rotation notes ask for the restart whenever the upgrade ran without the keys, not only after 10 minutes', () => {
    expect(rotation).toMatch(/upgrade(d)? (that )?ran without (the|its|them)/i);
    expect(rotation).not.toMatch(/a plugin that waited more than 10 minutes for its keys\* needs a server restart as well/i);
  });

  it('the troubleshooting entry for the waiting plugin pod says to restart the server Deployment', () => {
    expect(troubleshootingRow).toMatch(RESTART_SERVER);
  });

  // A second `helm upgrade` prints these notes and says `deployed`, so they are the last thing the operator reads.
  it('the install notes for an operator-owned Secret say to restart the server after adding the keys', () => {
    const notes = read('charts/templates/NOTES.txt');
    const ownSecret = notes.slice(notes.indexOf('You own that Secret'), notes.indexOf('AUTHENTICATION IS OFF'));

    expect(ownSecret).toMatch(/ran before the keys were there, restart the server Deployment/);
  });
});

describe('the section reader of this test', () => {
  it('fails for a heading that is not there, so a renamed section cannot pass as empty', () => {
    expect(() => section(deploymentGuide, '#### No such heading', /^#/)).toThrow(/no line starts with/);
  });

  it('does not take a restart of the plugin Deployment for a restart of the server', () => {
    expect('kubectl rollout restart deployment/nlp-ms-agentic-tools').not.toMatch(RESTART_SERVER);
    expect('kubectl rollout restart deployment/<release>-agentic-tools').not.toMatch(RESTART_SERVER);
    expect('kubectl --namespace nlp-ms rollout restart deployment/nlp-ms').toMatch(RESTART_SERVER);
  });
});
