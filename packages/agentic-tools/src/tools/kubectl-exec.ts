/**
 * kubectl_exec tool
 *
 * Run `kubectl get` or `kubectl delete` with the arguments the caller gives. Any other command is refused
 * (GitHub issue #670); before that the tool ran every command but four and was described as running arbitrary kubectl
 * commands for remediation. PRD #343 gave it that purpose; nothing in this repository sends it a command other than
 * `get` and `delete` (src/core/knowledge-ingestion-job.ts).
 *
 * SECURITY NOTE: This tool executes kubectl commands directly. It should only be
 * used for user-approved actions, not for arbitrary AI-driven exploration.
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
import { checkKubectlArgs } from './kubectl-guard';

export const kubectlExec: KubectlTool = {
  definition: {
    name: 'kubectl_exec_command',
    type: 'agentic',
    description:
      'Run kubectl get or kubectl delete with the given arguments. The command must be the first argument, or follow -n/--namespace; any other command is refused, and so is any flag that args does not name. Only use for user-approved actions.',
    inputSchema: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Array of kubectl arguments (excluding "kubectl" itself), starting with get or delete. The only flags accepted are -n/--namespace, -o/--output (json, yaml, name, wide or jsonpath=<template>), -l/--selector, --field-selector, --ignore-not-found and --wait. Example: ["delete", "job/my-job", "-n", "default", "--ignore-not-found=true"]',
        },
        stdin: {
          type: 'string',
          description: 'Optional stdin input for kubectl. No flag the tool accepts makes kubectl read it.',
        },
      },
      required: ['args'],
    },
  },

  handler: withValidation(async (args) => {
    const cmdArgs = requireParam<string[]>(args, 'args', 'kubectl_exec_command');
    const stdin = optionalParam<string | undefined>(args, 'stdin', undefined);

    if (!Array.isArray(cmdArgs) || cmdArgs.length === 0) {
      return errorResult(
        'Invalid args parameter',
        'kubectl_exec_command requires a non-empty array of arguments'
      );
    }

    // Security: run only a call whose command is get or delete (GitHub issue #670) and whose flags are all on the list of
    // checkKubectlArgs (GitHub issue #707), before the command and after it: kubectl's flags can print a file of the pod
    // and send kubectl to another server. kubectl-guard.ts says what is allowed and why.
    const refusal = checkKubectlArgs(cmdArgs);
    if (refusal) {
      return errorResult(refusal.error, refusal.message);
    }

    try {
      const output = await executeKubectl(cmdArgs, stdin ? { stdin } : undefined);
      return successResult(output, `Successfully executed: kubectl ${cmdArgs.join(' ')}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(message, `Command failed: kubectl ${cmdArgs.join(' ')}: ${message}`, kubectlFailureKind(error));
    }
  }),
};
