/**
 * Integration Test (no cluster needed): the capacity preflight of the two-replica rollout, CR-003 of the code review of GitHub #406
 *
 * Spec: openspec/changes/archive/2026-12-08-lift-single-replica-guard (design D2/D5), the preflight of multi-replica-mcp-and-nonce.test.ts.
 *
 * Before the fix the preflight compared the CPU the rollout's extra pods ask for with the free CPU of the ONE node that has the most.
 * With two nodes of 50m free each and two 50m pods the pods fit one per node, and the check refused the rollout, although the check
 * "never refuses a rollout that fits". The CI node and the local cluster have one node, so no run was affected, but the fail-fast
 * message claimed something the check had not established. The check now compares the need with the free CPU SUMMED over the nodes:
 * a necessary condition only (a total below the need means the pods cannot all fit; a total above it proves nothing more).
 *
 * The functions under test (helpers/rollout-cpu-preflight.ts) take the text of `kubectl describe nodes` and return numbers, so no
 * cluster is involved. The fixtures are REAL `kubectl describe nodes` output of the local kind cluster, trimmed
 * (fixtures/kubectl-describe-nodes/single-node.txt: its labels, annotations, lease, conditions, addresses and system info are cut; the
 * Allocatable, the pod table and the Allocated resources are as printed). A node of another size is that same text with its name, its
 * allocatable CPU and its requested CPU replaced, and a second node is a copy with other numbers, joined the way `kubectl describe nodes`
 * joins nodes (a blank line between the blocks).
 *
 * Why it sits in the multi-replica batch. The file is the preflight's own test, so it runs with it (BATCH_MULTI_REPLICA, CI job
 * multi-replica-mcp-and-nonce), the way the cluster-free resource-check tests run in BATCH_INFRA. It starts no cluster work itself.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { assessRolloutFit, millicores, nodeBlocks, nodeCpu } from './helpers/rollout-cpu-preflight.js';

/** The real output of `kubectl describe nodes` for the local kind cluster's one node (16 cores, 1700m requested), trimmed. */
const REAL_SINGLE_NODE = fs.readFileSync(path.join(__dirname, '../fixtures/kubectl-describe-nodes/single-node.txt'), 'utf-8');
const REAL_NODE_NAME = 'nlp-ms-test-control-plane';

interface NodeNumbers {
  name: string;
  /** What the Allocatable block prints for cpu: `2`, `1500m`. */
  allocatable: string;
  /** What the Allocated resources block prints for the cpu requests: `1700m`, `1`. */
  requested: string;
}

/** The real node's text with its name, allocatable CPU and requested CPU replaced. Everything else is as `kubectl` printed it. */
function nodeText({ name, allocatable, requested }: NodeNumbers): string {
  const percent = Math.round(((millicores(requested) ?? 0) / (millicores(allocatable) ?? 1)) * 100);
  const text = REAL_SINGLE_NODE.replace(/^Name:(\s+)\S+/m, `Name:$1${name}`)
    .replace(/^(Allocatable:\n(?:[ \t]+.*\n)*?[ \t]+cpu:\s+)\S+/m, `$1${allocatable}`)
    .replace(/^(Allocated resources:\n(?:.*\n)*?[ \t]+cpu\s+)\S+ \(\d+%\)/m, `$1${requested} (${percent}%)`);
  expect(text, `the fixture's numbers were replaced for ${name}`).not.toBe(REAL_SINGLE_NODE);
  return text;
}

/** The text of `kubectl describe nodes` for several nodes: their blocks, one blank line apart. */
function describeNodes(...nodes: NodeNumbers[]): string {
  return nodes.map(nodeText).join('\n');
}

const node = (name: string, allocatable: string, requested: string): NodeNumbers => ({ name, allocatable, requested });

/**
 * One node's text built line by line, for the layouts the real fixture does not show: its name, an Allocatable block and an Allocated
 * resources block, each line ended by "\n" as `kubectl` prints it. The lines of each block are given as they should be printed.
 */
function miniNode(allocatable: string[], allocated: string[]): string {
  return ['Name:               mini', 'Allocatable:', ...allocatable, 'PodCIDR:             10.244.0.0/24', 'Allocated resources:', ...allocated, 'Events:              <none>', ''].join('\n');
}

/** What `nodeCpu` reads, as numbers: allocatable and requested millicores per node. */
const cpuOf = (text: string): Array<[number, number]> | undefined => nodeCpu(text)?.map((n) => [n.allocatableMillicores, n.requestedMillicores]);

describe.concurrent('The two-replica rollout preflight compares what the pods need with the CPU the cluster has left (CR-003, #406)', () => {
  test('reads the real output of a one-node cluster: 16 cores allocatable, 1700m requested', () => {
    expect(nodeCpu(REAL_SINGLE_NODE)).toMatchObject([
      { name: REAL_NODE_NAME, allocatableMillicores: 16000, requestedMillicores: 1700, freeMillicores: 14300 },
    ]);
    expect(assessRolloutFit(REAL_SINGLE_NODE, 2, '200m')).toMatchObject({ checked: true, fits: true, freeMillicores: 14300, neededMillicores: 400 });
  });

  test('reads CPU written as whole cores, decimals or millicores, and refuses what is none of them', () => {
    const quantities = ['1700m', '50m', '2', '16', '0.5', '1.5', '', 'abc', '2Gi', '-1', '1e3'];
    expect(Object.fromEntries(quantities.map((quantity) => [quantity, millicores(quantity)]))).toMatchObject({
      '1700m': 1700,
      '50m': 50,
      '2': 2000,
      '16': 16000,
      '0.5': 500,
      '1.5': 1500,
      '': undefined,
      abc: undefined,
      '2Gi': undefined,
      '-1': undefined,
      '1e3': undefined,
    });
  });

  test('a node that offers whole cores (`cpu: 2`) and has a whole core requested (`cpu 1 (50%)`) has 1000m free', () => {
    const text = describeNodes(node('whole-cores', '2', '1'));
    expect(text).toMatch(/^Allocatable:\n\s+cpu:\s+2$/m); // the fixture really prints whole cores
    expect(text).toMatch(/^\s+cpu\s+1 \(50%\)/m);
    expect(nodeCpu(text)).toMatchObject([{ name: 'whole-cores', allocatableMillicores: 2000, requestedMillicores: 1000, freeMillicores: 1000 }]);
    expect(assessRolloutFit(text, 2, '500m')).toMatchObject({ checked: true, fits: true, freeMillicores: 1000, neededMillicores: 1000 });
  });

  test('a 2000m CI-like node with 300m free refuses 2 x 200m, with the numbers, and accepts 2 x 50m', () => {
    const text = describeNodes(node(REAL_NODE_NAME, '2', '1700m'));

    const refused = assessRolloutFit(text, 2, '200m');
    expect(refused).toMatchObject({
      checked: true,
      fits: false,
      freeMillicores: 300,
      neededMillicores: 400,
      nodes: [{ name: REAL_NODE_NAME, allocatableMillicores: 2000, requestedMillicores: 1700, freeMillicores: 300 }],
      failure: expect.stringContaining('the cluster has 300m CPU not yet requested across 1 node(s)'),
    });
    if (!refused.checked) throw new Error('the preflight did not check the node');
    expect(refused.failure).toContain('needs 400m (2 x 200m)');
    expect(refused.failure).toContain(`${REAL_NODE_NAME}: 300m (2000m allocatable - 1700m requested)`);

    expect(assessRolloutFit(text, 2, '50m')).toMatchObject({ checked: true, fits: true, freeMillicores: 300, neededMillicores: 100 });
  });

  test('a rollout that needs exactly what is left fits', () => {
    expect(assessRolloutFit(describeNodes(node('edge', '2', '1600m')), 2, '200m')).toMatchObject({ checked: true, fits: true, freeMillicores: 400, neededMillicores: 400 });
    expect(assessRolloutFit(describeNodes(node('edge', '2', '1601m')), 2, '200m')).toMatchObject({ checked: true, fits: false, freeMillicores: 399, neededMillicores: 400 });
  });

  test('two nodes that cannot each hold the pods but together can: the check passes, and prints each node', () => {
    // 50m free on each node, two pods of 50m: they fit one per node. The old check took the node with the most (50m) against 100m and refused.
    const text = describeNodes(node('worker-a', '2', '1950m'), node('worker-b', '2', '1950m'));
    const fit = assessRolloutFit(text, 2, '50m');

    expect(fit).toMatchObject({
      checked: true,
      fits: true,
      freeMillicores: 100,
      neededMillicores: 100,
      nodes: [
        { name: 'worker-a', freeMillicores: 50 },
        { name: 'worker-b', freeMillicores: 50 },
      ],
      summary: expect.stringContaining('the cluster has 100m CPU not yet requested across 2 node(s)'),
    });
    if (!fit.checked) throw new Error('the preflight did not check the nodes');
    expect(fit.summary).toContain('worker-a: 50m (2000m allocatable - 1950m requested)');
    expect(fit.summary).toContain('worker-b: 50m (2000m allocatable - 1950m requested)');
    expect(fit.summary).toContain('2 server pod(s) x 50m = 100m');
  });

  test('two nodes with less in total than the pods need: the check fails with the total, the node count and each node', () => {
    const text = describeNodes(node('worker-a', '2', '1950m'), node('worker-b', '2', '1950m'));
    const fit = assessRolloutFit(text, 3, '50m');

    expect(fit).toMatchObject({
      checked: true,
      fits: false,
      freeMillicores: 100,
      neededMillicores: 150,
      failure: expect.stringContaining('the cluster has 100m CPU not yet requested across 2 node(s)'),
    });
    if (!fit.checked) throw new Error('the preflight did not check the nodes');
    expect(fit.failure).toContain('needs 150m (3 x 50m)');
    expect(fit.failure).toContain('worker-a: 50m (2000m allocatable - 1950m requested)');
    expect(fit.failure).toContain('worker-b: 50m (2000m allocatable - 1950m requested)');
  });

  test('a node that has more requested than it offers counts as no free CPU, not as CPU taken from the other nodes', () => {
    // worker-a is 100m over (allocatable shrank after pods were bound); worker-b has 100m. One 100m pod fits on worker-b.
    const text = describeNodes(node('worker-a', '2', '2100m'), node('worker-b', '2', '1900m'));
    expect(assessRolloutFit(text, 1, '100m')).toMatchObject({
      checked: true,
      fits: true,
      freeMillicores: 100,
      neededMillicores: 100,
      nodes: [{ name: 'worker-a', freeMillicores: -100 }, { name: 'worker-b', freeMillicores: 100 }],
    });
  });

  test('a block that cannot be read is skipped with a warning, not failed: no text, no node block, a missing section, one unreadable node of two, an unreadable request', () => {
    const withoutAllocated = REAL_SINGLE_NODE.replace(/^Allocated resources:\n(?:[ \t]+.*\n)+/m, '');
    expect(withoutAllocated).not.toContain('Allocated resources:'); // the fixture lost the section it was meant to lose

    const unreadable: Array<[string, string, string | undefined]> = [
      ['empty output', '', '200m'],
      ['an error instead of nodes', 'error: You must be logged in to the server (Unauthorized)\n', '200m'],
      ['a node without its Allocated resources', withoutAllocated, '200m'],
      // Adding up only the readable node would under-count the cluster and could refuse a rollout that fits: so nothing is checked.
      ['one readable node and one without its Allocated resources', `${nodeText(node('worker-a', '2', '1000m'))}\n${withoutAllocated}`, '200m'],
      ['a request that is not a CPU quantity', describeNodes(node('worker-a', '2', '1000m')), 'lots'],
      ['no request', describeNodes(node('worker-a', '2', '1000m')), undefined],
    ];
    const verdicts = unreadable.map(([label, text, request]) => ({ label, fit: assessRolloutFit(text, 2, request) }));

    for (const { label, fit } of verdicts) {
      expect(fit, label).toMatchObject({ checked: false, warning: expect.stringContaining('cannot be read, so the rollout\'s fit is not checked') });
    }
  });

  // The parsing tests below pin what the parser did when it was written with regular expressions (SonarCloud flagged `(?:[ \t]+.*\n)+` and
  // `^\s+cpu:\s+(\S+)` as backtracking-prone); the rewrite by lines must read every one of these texts the same way.

  test('cuts the real output into the node name, the Allocatable block and the Allocated resources block, each as printed', () => {
    expect(nodeBlocks(REAL_SINGLE_NODE)).toMatchObject([
      {
        name: REAL_NODE_NAME,
        allocatable: [
          'Allocatable:',
          '  cpu:                16',
          '  ephemeral-storage:  931633648115',
          '  hugepages-1Gi:      0',
          '  hugepages-2Mi:      0',
          '  memory:             31483768Ki',
          '  pods:               200',
          '',
        ].join('\n'),
        allocated: [
          'Allocated resources:',
          '  (Total limits may be over 100 percent, i.e., overcommitted.)',
          '  Resource           Requests     Limits',
          '  --------           --------     ------',
          '  cpu                1700m (10%)  3350m (20%)',
          '  memory             1660Mi (5%)  5318Mi (17%)',
          '  ephemeral-storage  0 (0%)       0 (0%)',
          '  hugepages-1Gi      0 (0%)       0 (0%)',
          '  hugepages-2Mi      0 (0%)       0 (0%)',
          '',
        ].join('\n'),
      },
    ]);
    // Two nodes: each block is the node's own, and a block stops where the next node's text starts.
    expect(nodeBlocks(describeNodes(node('worker-a', '2', '500m'), node('worker-b', '4', '1'))).map((block) => block.name)).toMatchObject(['worker-a', 'worker-b']);
    expect(cpuOf(describeNodes(node('worker-a', '2', '500m'), node('worker-b', '4', '1')))).toMatchObject([[2000, 500], [4000, 1000]]);
  });

  test('a block is its header line and the indented lines after it: it ends at the first line that is not indented, and only its own cpu line counts', () => {
    const cases: Array<[string, string[], string[], Array<[number, number]> | undefined]> = [
      ['indented with tabs', ['\tcpu:\t2'], ['\tcpu\t100m (1%)'], [[2000, 100]]],
      ['a whitespace-only line stays inside the block', ['  memory: 1', ' ', '  cpu: 2'], ['  memory  1', '\t', '  cpu  100m (1%)'], [[2000, 100]]],
      ['an empty line ends the block, so the cpu line after it is not read (Allocatable)', ['  memory: 1', '', '  cpu: 2'], ['  cpu  100m (1%)'], undefined],
      ['an empty line ends the block, so the cpu line after it is not read (Allocated resources)', ['  cpu: 2'], ['  memory  1', '', '  cpu  100m (1%)'], undefined],
      ['a cpu line that is not indented is not part of the block', ['cpu: 2'], ['  cpu  100m (1%)'], undefined],
      ['spaces after the values do not matter', ['  cpu: 2  ', '  memory: 1 '], ['  cpu  100m (1%)   '], [[2000, 100]]],
      ['the first cpu line of a block is the one read', ['  cpu: 2', '  cpu: 4'], ['  cpu  100m (1%)', '  cpu  900m (9%)'], [[2000, 100]]],
      ['a word that only contains cpu is not a cpu line', ['  xcpu: 9', '  cpu-limit: 8', '  cpu: 2'], ['  cpu-x  9', '  cpus  8', '  cpu  100m (1%)'], [[2000, 100]]],
      ['no space between cpu: and its value is not a cpu line', ['  cpu:2'], ['  cpu  100m (1%)'], undefined],
      ['no cpu line in the Allocatable block', ['  memory: 1'], ['  cpu  100m (1%)'], undefined],
      ['no cpu line in the Allocated resources block', ['  cpu: 2'], ['  memory  1'], undefined],
      ['a value that is not a CPU quantity', ['  cpu: lots'], ['  cpu  100m (1%)'], undefined],
    ];
    expect(new Set(cases.map(([label]) => label)).size, 'every case has its own label').toBe(cases.length);

    const read = Object.fromEntries(cases.map(([label, allocatable, allocated]) => [label, cpuOf(miniNode(allocatable, allocated))]));
    const expected = Object.fromEntries(cases.map(([label, , , cpu]) => [label, cpu]));
    expect(read).toMatchObject(expected);
  });

  test('the parser reads what kubectl prints on Linux: a header must start its line and end it, CRLF text and a missing last newline are not read', () => {
    const real = (text: string, from: string, to: string): string => {
      const changed = text.split(from).join(to);
      expect(changed, `${JSON.stringify(from)} is in the fixture`).not.toBe(text);
      return changed;
    };
    const unreadable: Array<[string, string]> = [
      ['every line ends with \\r\\n', real(REAL_SINGLE_NODE, '\n', '\r\n')],
      ['a space after the Allocatable header', real(REAL_SINGLE_NODE, 'Allocatable:\n', 'Allocatable: \n')],
      ['a space after the Allocated resources header', real(REAL_SINGLE_NODE, 'Allocated resources:\n', 'Allocated resources: \n')],
      ['the Allocatable header is indented', real(REAL_SINGLE_NODE, '\nAllocatable:\n', '\n  Allocatable:\n')],
      ['the last line of the text has no newline after it', 'Name: n\nAllocatable:\n  cpu: 2\nAllocated resources:\n  cpu  100m (1%)'],
    ];
    for (const [label, text] of unreadable) {
      expect(assessRolloutFit(text, 2, '200m'), label).toMatchObject({ checked: false });
    }

    // The same text with its last newline is read, and a node name followed by \r\n is still the name.
    expect(cpuOf('Name: n\nAllocatable:\n  cpu: 2\nAllocated resources:\n  cpu  100m (1%)\n')).toMatchObject([[2000, 100]]);
    expect(nodeCpu('Name:   worker-crlf  \r\nAllocatable:\n  cpu: 2\nAllocated resources:\n  cpu  100m (1%)\n')).toMatchObject([{ name: 'worker-crlf', freeMillicores: 1900 }]);
  });

  test('parses long runs of whitespace in linear time (the regexes it replaced took quadratic time, which SonarCloud flagged as ReDoS)', () => {
    // `(?:[ \t]+.*\n)+` on a last line of n spaces with no newline: n^2 steps (4.6 s at n = 100000). `^\s+cpu:\s+(\S+)` on b whitespace-only lines
    // with no cpu line: b^2 steps for each of the two blocks. The bound is 1 s, far above what a line walk needs (milliseconds) so a slow
    // machine does not fail it, and far below what the old regexes needed.
    const blanks = ' \n'.repeat(50000);
    const inputs: Array<[string, string]> = [
      ['a last line of 100000 spaces with no newline after it', `Name: slow\nAllocatable:\n${' '.repeat(100000)}`],
      ['50000 whitespace-only lines in each block and no cpu line', `Name: slow\nAllocatable:\n${blanks}PodCIDR: x\nAllocated resources:\n${blanks}Events: <none>\n`],
    ];
    for (const [label, text] of inputs) {
      const started = performance.now();
      const cpu = nodeCpu(text);
      const milliseconds = performance.now() - started;

      expect(cpu, label).toBeUndefined();
      expect(milliseconds, `${label}: took ${Math.round(milliseconds)} ms`).toBeLessThan(1000);
    }
  });
});
