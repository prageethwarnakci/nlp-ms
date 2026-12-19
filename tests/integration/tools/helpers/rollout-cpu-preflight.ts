/**
 * The capacity preflight of multi-replica-mcp-and-nonce.test.ts as pure functions: the text of `kubectl describe nodes` in,
 * numbers and a verdict out. Nothing here runs kubectl, so rollout-cpu-preflight.test.ts exercises it without a cluster.
 *
 * GitHub issue #406, review finding CR-003.
 *
 * What the check is for. `helm upgrade --set replicaCount=2` runs up to three server pods at once (see the header of
 * multi-replica-mcp-and-nonce.test.ts). A pod whose CPU request no node can still hold stays Pending until helm's 420 s timeout, so
 * the test compares what the extra pods ask for with what the cluster has not yet requested and fails at once, with the numbers.
 *
 * What it proves. It is a NECESSARY condition only. The nodes' free CPU summed up is the most that all the pods together could be
 * given: when the sum is below what the extra pods need, they cannot all be scheduled. When the sum is enough the check says nothing
 * more, because it ignores everything else the scheduler looks at (taints, node selectors, an unschedulable node, one node's free
 * CPU being smaller than one pod's request). So it never refuses a rollout that fits, and it passes some that will not.
 */

/** CPU in millicores from a Kubernetes quantity: `1700m`, or cores as whole or decimal numbers (`2`, `0.5`). undefined for anything else. */
export function millicores(quantity: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(m?)$/.exec(quantity.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  return match[2] === 'm' ? value : Math.round(value * 1000);
}

/** One node's text of `kubectl describe nodes`: its name and its "Allocatable" and "Allocated resources" blocks, as printed. */
export interface NodeBlocks {
  name: string;
  allocatable: string;
  allocated: string;
}

// The text is read by lines, not by one regular expression over the whole block: a pattern such as `(?:[ \t]+.*\n)+` lets the spaces of a
// line be matched by `[ \t]+` or by `.*`, which takes quadratic time on long whitespace-only lines (SonarCloud rule S5852). Splitting on "\n"
// and testing one line at a time takes linear time. What counts as a line is what the regular expressions accepted: kubectl's own "\n"
// endings. So a text with "\r\n" endings, or a header with a space after it, has no block and is reported as unreadable, as before.

/** The words of a text: what is left when every whitespace character is a separator. */
function words(text: string): string[] {
  return text.split(/\s/).filter((word) => word !== '');
}

/** The characters, other than the "\n" that ends a line, that a regular expression's `.` does not match: a line holding one is not part of a block. */
const LINE_BREAKS = /[\r\u2028\u2029]/;

/** A line of a block: it starts with a space or a tab and holds no line break other than the "\n" that ended it (a "\r" would be one). */
function isIndented(line: string): boolean {
  return (line.startsWith(' ') || line.startsWith('\t')) && !LINE_BREAKS.test(line);
}

/**
 * The block that `header` opens: the header line and the indented lines after it, each with the "\n" that ended it, as printed. It is ''
 * when no line is exactly `header` or no indented line follows it. `lines` are the text's lines that a "\n" ended (not a last piece without one).
 */
function indentedBlock(lines: string[], header: string): string {
  for (let start = lines.indexOf(header); start !== -1; start = lines.indexOf(header, start + 1)) {
    let end = start + 1;
    while (end < lines.length && isIndented(lines[end])) end++;
    if (end > start + 1) return lines.slice(start, end).map((line) => `${line}\n`).join('');
  }
  return '';
}

/** Each node's blocks of `kubectl describe nodes`: the requests the scheduler adds up against what the node offers. */
export function nodeBlocks(describeNodesText: string): NodeBlocks[] {
  return describeNodesText
    .split(/^Name:\s+/m)
    .slice(1)
    .map((block) => {
      const lines = block.split('\n').slice(0, -1);
      return {
        name: block.split('\n', 1)[0].trim(),
        allocatable: indentedBlock(lines, 'Allocatable:'),
        allocated: indentedBlock(lines, 'Allocated resources:'),
      };
    });
}

/**
 * The word after `label` in a block, `label` being the first word of one of its lines: `  cpu:   16` gives "16" for `cpu:`. undefined when
 * there is none. Like the `\s+` it replaces, it takes the next word even from a later line (kubectl prints the value on the label's line).
 */
function wordAfter(block: string, label: string): string | undefined {
  const lines = block.split('\n');
  const at = lines.findIndex((line) => words(line)[0] === label);
  return at === -1 ? undefined : words(lines.slice(at).join('\n'))[1];
}

/** What one node offers and what pods have requested of it, in millicores. */
export interface NodeCpu {
  name: string;
  allocatableMillicores: number;
  requestedMillicores: number;
  /** allocatable less requested. */
  freeMillicores: number;
}

/** The CPU of each node; undefined when there is no node block or any block's CPU cannot be read. */
export function nodeCpu(describeNodesText: string): NodeCpu[] | undefined {
  const blocks = nodeBlocks(describeNodesText);
  if (blocks.length === 0) return undefined;
  const nodes: NodeCpu[] = [];
  for (const { name, allocatable, allocated } of blocks) {
    const offered = wordAfter(allocatable, 'cpu:');
    const requested = wordAfter(allocated, 'cpu');
    const allocatableMillicores = offered === undefined ? undefined : millicores(offered);
    const requestedMillicores = requested === undefined ? undefined : millicores(requested);
    if (allocatableMillicores === undefined || requestedMillicores === undefined) return undefined;
    nodes.push({ name, allocatableMillicores, requestedMillicores, freeMillicores: allocatableMillicores - requestedMillicores });
  }
  return nodes;
}

/** What `assessRolloutFit` found. */
export type RolloutFit =
  | {
      /** The nodes' CPU or the request could not be read: nothing was checked, and `warning` says so. Not a failure. */
      checked: false;
      warning: string;
    }
  | {
      checked: true;
      /** false when the CPU the pods need is more than the cluster has left. */
      fits: boolean;
      freeMillicores: number;
      neededMillicores: number;
      nodes: NodeCpu[];
      /** One line with the numbers, per node included, for the log. */
      summary: string;
      /** The numbers and the verdict when `fits` is false, for the error. */
      failure: string;
    };

function perNode(nodes: NodeCpu[]): string {
  return nodes.map((node) => `${node.name}: ${node.freeMillicores}m (${node.allocatableMillicores}m allocatable - ${node.requestedMillicores}m requested)`).join('; ');
}

/**
 * Whether the cluster has the CPU for `extraPods` more server pods asking `cpuRequest` each, from the text of `kubectl describe nodes`.
 * See the header for what a pass proves (little) and what a refusal proves (the pods cannot all fit).
 */
export function assessRolloutFit(describeNodesText: string, extraPods: number, cpuRequest: string | undefined): RolloutFit {
  const requestMillicores = cpuRequest === undefined ? undefined : millicores(cpuRequest);
  const nodes = nodeCpu(describeNodesText);
  if (requestMillicores === undefined || nodes === undefined) {
    return { checked: false, warning: "the nodes' free CPU or the server's CPU request cannot be read, so the rollout's fit is not checked" };
  }
  // The sum over the nodes, each at least 0: a node that already has more requested than it offers has no CPU to give, and must not take
  // CPU away from the others (that would refuse a rollout that fits).
  const freeMillicores = nodes.reduce((total, node) => total + Math.max(0, node.freeMillicores), 0);
  const neededMillicores = extraPods * requestMillicores;
  const cluster = `the cluster has ${freeMillicores}m CPU not yet requested across ${nodes.length} node(s)`;
  return {
    checked: true,
    fits: freeMillicores >= neededMillicores,
    freeMillicores,
    neededMillicores,
    nodes,
    summary: `${cluster}; the rollout adds up to ${extraPods} server pod(s) x ${cpuRequest} = ${neededMillicores}m at its peak (${perNode(nodes)})`,
    failure: `${cluster} (${perNode(nodes)}) but the rollout needs ${neededMillicores}m (${extraPods} x ${cpuRequest}) for its extra pods, so they cannot all be scheduled: a pod would stay Pending (the sum is a necessary condition only: taints, node selectors and unschedulable nodes are not looked at)`,
  };
}
