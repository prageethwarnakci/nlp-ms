/**
 * kubectl_logs tool
 *
 * Get container logs from pods.
 */

import {
  KubectlTool,
  executeKubectl,
  successResult,
  errorResult,
  kubectlFailureKind,
  requireParam,
  optionalParam,
  withValidation,
} from './base';
import { checkKubectlLogsArgs, checkResourceArgument } from './kubectl-guard';

export const kubectlLogs: KubectlTool = {
  definition: {
    name: 'kubectl_logs',
    type: 'agentic',
    description:
      'Get container logs from pods. Essential for debugging application crashes, errors, and understanding runtime behavior.',
    inputSchema: {
      type: 'object',
      properties: {
        resource: {
          type: 'string',
          description: 'Pod name to get logs from (e.g., "my-pod" or "pod/my-pod"). Must not start with "-".',
        },
        namespace: {
          type: 'string',
          description: 'Kubernetes namespace where the pod is running.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Additional log arguments: ["--tail=50"] to limit the output, and a container name for a specific container. The only flag accepted is --tail; any other flag is refused.',
        },
      },
      required: ['resource', 'namespace'],
    },
  },

  handler: withValidation(async (args) => {
    const resource = requireParam<string>(args, 'resource', 'kubectl_logs');
    const namespace = requireParam<string>(args, 'namespace', 'kubectl_logs');
    const extraArgs = optionalParam<string[]>(args, 'args', []);

    // Security (GitHub issue #707): neither the resource nor args may give kubectl another flag (kubectl-guard.ts).
    const refusal = checkResourceArgument('kubectl_logs', resource) ?? checkKubectlLogsArgs(extraArgs);
    if (refusal) {
      return errorResult(refusal.error, refusal.message);
    }

    const cmdArgs = ['logs', resource, '-n', namespace];
    cmdArgs.push(...extraArgs);

    try {
      const output = await executeKubectl(cmdArgs);
      return successResult(output, `Successfully retrieved logs for ${resource} in namespace ${namespace}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(message, `Failed to get logs for ${resource}: ${message}`, kubectlFailureKind(error));
    }
  }),
};
