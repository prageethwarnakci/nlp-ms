/**
 * Base utilities for kubectl tools
 *
 * Provides common types, validation, and kubectl execution for all tool implementations.
 */

import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { ToolDefinition } from '../types';

const execFileAsync = promisify(execFile);

/**
 * Configuration for kubectl command execution
 */
export interface KubectlConfig {
  kubeconfig?: string;
  context?: string;
  namespace?: string;
  timeout?: number;
  stdin?: string;
}

/**
 * Why a kubectl call failed, as a closed set (GitHub issue #691). It is what a caller reads instead of the text of the
 * failure, which cannot tell these apart: the text of a timeout holds nothing but the command line.
 *
 * - `NotFound`, `Forbidden`: kubectl printed the API server's answer, `Error from server (NotFound)` or `(Forbidden)`. The
 *   kind is the API reason only; it does not say which object was not found, or which server answered.
 * - `Timeout`: Node ended kubectl because the timeout of the call ran out (30 s unless the call sets one).
 * - `Other`: anything else, including a reason of kubectl's frame that is not listed here, a missing kubectl binary, an
 *   output over the limit and a signal that Node did not send.
 */
export type KubectlFailureKind = 'NotFound' | 'Forbidden' | 'Timeout' | 'Other';

/**
 * Result returned by tool handlers
 */
export interface ToolResult {
  success: boolean;
  data?: string;
  error?: string;
  /**
   * The kind of a failed kubectl call (GitHub issue #691), next to its unchanged text. Optional: only the handlers that
   * answer a kubectl read set it, and only for a failure of the kubectl call itself (not for a refused call, a missing
   * parameter or output that is not JSON). A caller that does not read it, and an older plugin that does not send it,
   * both leave the result as it was.
   */
  errorKind?: KubectlFailureKind;
  message: string;
}

/**
 * Self-contained kubectl tool definition
 * Combines the tool definition (for describe hook) with its handler (for invoke hook)
 */
export interface KubectlTool {
  /** Tool definition for the describe hook */
  definition: ToolDefinition;
  /** Handler function for the invoke hook */
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

/**
 * Validation error thrown when required parameters are missing
 */
export class ValidationError extends Error {
  constructor(
    public readonly param: string,
    public readonly toolName: string
  ) {
    super(`${toolName} requires parameter: ${param}`);
    this.name = 'ValidationError';
  }
}

/**
 * Require a parameter, throwing ValidationError if missing
 */
export function requireParam<T>(
  args: Record<string, unknown>,
  param: string,
  toolName: string
): T {
  const value = args[param];
  if (value === undefined || value === null || value === '') {
    throw new ValidationError(param, toolName);
  }
  return value as T;
}

/**
 * Get an optional parameter with a default value
 */
export function optionalParam<T>(
  args: Record<string, unknown>,
  param: string,
  defaultValue: T
): T {
  const value = args[param];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  return value as T;
}

/**
 * An argument as kubectl receives it: a string as it is, and a value that is not a string as an empty string. The
 * type `string[]` is not checked at run time, and a non-string was an empty argument before kubectl was started
 * without a shell (Node's `execFile` would turn a number into text, so the runner converts it itself).
 */
function asArgument(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Build the argument list kubectl receives: the `--kubeconfig`, `--context` and `--namespace` pairs that `config` sets,
 * in that order, and then the elements of `args`. A string is passed on without a change of a character, because no
 * shell reads it; a value that is not a string is an empty argument.
 */
export function buildKubectlArgs(args: string[], config?: KubectlConfig): string[] {
  const argv: string[] = [];

  if (config?.kubeconfig) {
    argv.push('--kubeconfig', asArgument(config.kubeconfig));
  }

  if (config?.context) {
    argv.push('--context', asArgument(config.context));
  }

  if (config?.namespace) {
    argv.push('--namespace', asArgument(config.namespace));
  }

  args.forEach(arg => argv.push(asArgument(arg)));

  return argv;
}

/**
 * Execute a kubectl command
 *
 * Starts the kubectl executable itself, as a child process, with the argument list of `buildKubectlArgs`. No shell sits
 * between the plugin and kubectl.
 *
 * @param args - Array of kubectl arguments (e.g., ['get', 'pods'])
 * @param config - Optional configuration (kubeconfig, context, namespace, timeout, stdin)
 * @returns Command output as string
 * @throws Error if command fails
 */
export async function executeKubectl(args: string[], config?: KubectlConfig): Promise<string> {
  const argv = buildKubectlArgs(args, config);
  const timeout = config?.timeout || 30000;

  // If stdin is provided, use spawn for proper stdin piping
  if (config?.stdin) {
    return new Promise((resolve, reject) => {
      // One UTF-8 decoder per stream, over all of its bytes: a multi-byte
      // character whose bytes two chunks split between them is held back
      // until its last byte arrives, instead of turning into U+FFFD as it
      // would if each chunk were decoded on its own (#355). Each chunk is
      // released once decoded, so no second copy of the output is kept.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';

      // `shell: false` is Node's default; it is written out to show that kubectl is started with the argument list.
      const proc = spawn('kubectl', argv, { // NOSONAR S4036: kubectl is found through the PATH of the plugin process, as the shell found it; the image installs it in /usr/local/bin, the runner passes no env option and no shell, and no tool argument reaches the PATH
        timeout,
        shell: false,
      });

      proc.stdout.on('data', (data: Buffer) => {
        stdout += stdoutDecoder.write(data);
      });

      proc.stderr.on('data', (data: Buffer) => {
        stderr += stderrDecoder.write(data);
      });

      proc.on('error', (error: Error) => reject(error));

      proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        // end() emits a character cut short at the end as U+FFFD rather than
        // dropping it.
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        if (code !== 0) {
          reject(runnerError(`kubectl command failed: ${stderr || stdout}`, stderr, proc.killed, signal));
        } else if (stderr && !isIgnorableStderr(stderr)) {
          reject(runnerError(`kubectl command failed: ${stderr}`, stderr, proc.killed, signal));
        } else {
          resolve(stdout.trim());
        }
      });

      proc.stdin.on('error', () => {
        // When kubectl ends (it exits, or the timeout kills it) while a write of its stdin is still pending, which an
        // input larger than the pipe holds can leave, that write can fail (with EPIPE in the runs behind #678), and Node
        // emits the failure as an 'error' event of this stream. An 'error' event that nothing listens for is thrown, and
        // in this process that is an uncaught exception. The error is dropped, whatever its code: the call is settled by
        // the 'close' and 'error' handlers of the process above, as it is for an input that the pipe holds.
      });

      // Write stdin and close
      proc.stdin.write(config.stdin);
      proc.stdin.end();
    });
  }

  // No stdin - use execFile, which also starts kubectl with the argument list
  try {
    const { stdout, stderr } = await execFileAsync('kubectl', argv, { // NOSONAR S4036: found through the PATH, for the reason given at the spawn above
      timeout,
      maxBuffer: 100 * 1024 * 1024, // 100MB buffer for large clusters
      shell: false,
    });

    if (stderr && !isIgnorableStderr(stderr)) {
      throw runnerError(`kubectl command failed: ${stderr}`, stderr, false, null);
    }

    return stdout.trim();
  } catch (error: unknown) {
    if (error instanceof Error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('kubectl binary not found. Please install kubectl and ensure it\'s in your PATH.');
      }
      throw error;
    }
    throw new Error(String(error));
  }
}

/**
 * An error that the runner builds itself, with the fields that Node's own error of a failed `execFile` carries and that
 * `kubectlFailureKind` reads: what kubectl wrote to stderr, whether Node killed it (the timeout), and the signal that ended
 * it, if one did. The message is the runner's text, as it was; the fields are extra, so a call with stdin is classified like
 * a call without. They are not enumerable, so the error still compares equal to `new Error(message)` and lists the keys it
 * listed before.
 */
function runnerError(message: string, stderr: string, killed: boolean, signal: string | null): Error {
  return Object.defineProperties(new Error(message), {
    stderr: { value: stderr },
    killed: { value: killed },
    signal: { value: signal },
  });
}

/**
 * kubectl's frame for an answer of the API server, `Error from server (<Reason>): <text>`, at the start of a line of its
 * stderr. The reason in the parentheses is any text, so that the first frame decides, whatever its reason is. No `g` flag,
 * so the expression holds no state between calls.
 */
const API_ERROR_FRAME = /^Error from server \(([^)\n]*)\)/m;

/**
 * The kind of a failed kubectl call (GitHub issue #691), from the structured fields of the error that `executeKubectl`
 * threw, never from its text (`message`):
 *
 * - `killed` is `true`: Node ended kubectl because the timeout ran out, so `Timeout`. `killed` and not `signal`: measured
 *   on Node 26, a child that another party ended with a signal (the OOM killer, for example) has `signal` set and `killed`
 *   false, and the output limit raises an error with no `killed` at all. The timeout wins over a frame on stderr: kubectl
 *   was ended before it answered, or the answer came too late to tell.
 * - `signal` is a string, and `killed` is not `true`: a signal that Node did not send ended kubectl before it finished, so a
 *   frame in the stderr it had printed is not a complete answer to read: `Other`. The same holds when `code` is a string
 *   (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER` for the output limit, `ENOENT`, ...): a Node or system error, not the exit status of
 *   kubectl, which is a number, and the stderr it holds is partial or unrelated.
 * - `stderr` holds a frame at the start of a line: the reason of the first frame, when it is `NotFound` or `Forbidden`.
 *   A frame of another reason is `Other`, and so is the reason of a later frame behind it.
 * - Anything else, and a value that is not an error object, is `Other`.
 */
export function kubectlFailureKind(error: unknown): KubectlFailureKind {
  if (typeof error !== 'object' || error === null) {
    return 'Other';
  }
  const { killed, signal, code, stderr } = error as { killed?: unknown; signal?: unknown; code?: unknown; stderr?: unknown };
  if (killed === true) {
    return 'Timeout';
  }
  if (typeof signal === 'string' || typeof code === 'string') {
    return 'Other';
  }
  const reason = typeof stderr === 'string' ? API_ERROR_FRAME.exec(stderr)?.[1] : undefined;
  switch (reason) {
    case 'NotFound':
      return 'NotFound';
    case 'Forbidden':
      return 'Forbidden';
    default:
      return 'Other';
  }
}

/**
 * Check if stderr output can be safely ignored
 */
function isIgnorableStderr(stderr: string): boolean {
  const ignorable = ['Warning', 'No resources found'];
  return ignorable.some(s => stderr.includes(s));
}

/**
 * Create a successful tool result
 */
export function successResult(data: string, message: string): ToolResult {
  return { success: true, data, message };
}

/**
 * Create an error tool result. `errorKind` is the kind of a failed kubectl call (`kubectlFailureKind`); without it the
 * result has no `errorKind` key at all, as before.
 */
export function errorResult(error: string, message: string, errorKind?: KubectlFailureKind): ToolResult {
  return errorKind === undefined
    ? { success: false, error, message }
    : { success: false, error, errorKind, message };
}

/**
 * Wrap a tool handler to catch ValidationError and return proper error results
 */
export function withValidation(
  handler: (args: Record<string, unknown>) => Promise<ToolResult>
): (args: Record<string, unknown>) => Promise<ToolResult> {
  return async (args: Record<string, unknown>): Promise<ToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      if (error instanceof ValidationError) {
        return errorResult(
          `Missing required parameter: ${error.param}`,
          `${error.toolName} requires parameter: ${error.param}`
        );
      }
      throw error;
    }
  };
}

/**
 * Filter out output format args from kubectl arguments
 * Used by kubectl_get to enforce table format
 */
export function stripOutputFormatArgs(args: string[]): string[] {
  return args.filter(arg => {
    const argLower = arg.toLowerCase();
    return (
      !argLower.startsWith('-o=') &&
      !argLower.startsWith('-o') &&
      !argLower.startsWith('--output') &&
      !argLower.includes('=json') &&
      !argLower.includes('=yaml')
    );
  });
}

