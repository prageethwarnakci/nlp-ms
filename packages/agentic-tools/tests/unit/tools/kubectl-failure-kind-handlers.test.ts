/**
 * GitHub issue #691: a failed kubectl read reaches the server as text only, so the server cannot tell NotFound, Forbidden
 * and kubectl's own timeout apart. The plugin sends a closed kind of failure, `errorKind`, next to the text.
 *
 * `executeKubectl` is mocked here and rejects with errors shaped as Node's `execFile` shapes them (`killed`, `signal`,
 * `code`, `stderr`; the measured values are in the table of the issue). Each of the four handlers that answers a read
 * (`kubectl_get_resource_json`, `kubectl_logs`, `kubectl_version`, `kubectl_exec_command`) must set the kind, and the text
 * of every failure (`error` and `message`) must stay what it was. `kubectl_apply` is a write and is not in the tables. The
 * runner's own errors, from real child processes, are in kubectl-failure-kind-runner.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as base from '../../../src/tools/base';
import { kubectlFailureKind } from '../../../src/tools/base';
import { kubectlGetResourceJson } from '../../../src/tools/kubectl-get-resource-json';
import { kubectlLogs } from '../../../src/tools/kubectl-logs';
import { kubectlVersion } from '../../../src/tools/kubectl-version';
import { kubectlExec } from '../../../src/tools/kubectl-exec';
import { handleInvoke } from '../../../src/hooks/invoke';

vi.mock('../../../src/tools/base', async () => {
  const actual = await vi.importActual<typeof base>('../../../src/tools/base');
  return { ...actual, executeKubectl: vi.fn() };
});

const mockExecuteKubectl = vi.mocked(base.executeKubectl);

beforeEach(() => {
  mockExecuteKubectl.mockReset();
});

const NOT_FOUND_FRAME = 'Error from server (NotFound): pods "x" not found\n';
const FORBIDDEN_FRAME = 'Error from server (Forbidden): pods "x" is forbidden: User "u" cannot get resource "pods"\n';
const CONNECTION_REFUSED = 'The connection to the server 10.0.0.1:443 was refused - did you specify the right host or port?\n';

/** What Node's `execFile` rejects with when kubectl ends with a failure: the fields measured in the issue. */
function nodeError(fields: { code: number | null; killed: boolean; signal: string | null; stderr: string }): Error {
  return Object.assign(new Error(`Command failed: kubectl get pod/x\n${fields.stderr}`), fields);
}

const FAILURES = {
  NotFound: nodeError({ code: 1, killed: false, signal: null, stderr: NOT_FOUND_FRAME }),
  Forbidden: nodeError({ code: 1, killed: false, signal: null, stderr: FORBIDDEN_FRAME }),
  Timeout: nodeError({ code: null, killed: true, signal: 'SIGTERM', stderr: '' }),
  Other: nodeError({ code: 1, killed: false, signal: null, stderr: CONNECTION_REFUSED }),
} as const;

/** The four handlers that answer a read, and the text each puts in `message` for a failure with the text `m`. */
const HANDLERS = [
  {
    tool: 'kubectl_get_resource_json',
    call: () => kubectlGetResourceJson.handler({ resource: 'pod/x' }),
    message: (m: string) => `Failed to get pod/x as JSON: ${m}`,
  },
  {
    tool: 'kubectl_logs',
    call: () => kubectlLogs.handler({ resource: 'pod/x', namespace: 'ns' }),
    message: (m: string) => `Failed to get logs for pod/x: ${m}`,
  },
  {
    tool: 'kubectl_version',
    call: () => kubectlVersion.handler({}),
    message: (m: string) => `Failed to get Kubernetes version: ${m}`,
  },
  {
    tool: 'kubectl_exec_command',
    call: () => kubectlExec.handler({ args: ['get', 'pod/x'] }),
    message: (m: string) => `Command failed: kubectl get pod/x: ${m}`,
  },
];

const KINDS = Object.keys(FAILURES) as (keyof typeof FAILURES)[];
const CASES = HANDLERS.flatMap((handler) => KINDS.map((kind) => ({ ...handler, kind })));

describe('the four read handlers send the kind of a failed kubectl call', () => {
  it.each(CASES)('$tool: $kind', async ({ call, kind, message }) => {
    const failure = FAILURES[kind];
    mockExecuteKubectl.mockRejectedValue(failure);

    expect(await call()).toStrictEqual({
      success: false,
      error: failure.message,
      errorKind: kind,
      message: message(failure.message),
    });
  });
});

describe('the text of a failure is what it was before the kind existed', () => {
  /** The result as JSON, without `errorKind`: the fields and their order that a caller of the old plugin received. */
  const oldFields = (result: unknown): string => {
    const text = { ...(result as Record<string, unknown>) };
    delete text.errorKind;
    return JSON.stringify(text);
  };

  it.each(CASES)('$tool: $kind keeps error and message, in their order', async ({ call, kind, message }) => {
    const failure = FAILURES[kind];
    mockExecuteKubectl.mockRejectedValue(failure);

    expect(oldFields(await call())).toBe(
      JSON.stringify({ success: false, error: failure.message, message: message(failure.message) })
    );
  });

  it.each(HANDLERS)('$tool: a rejection that is not an Error keeps its string as the text, and the kind is Other', async ({ call, message }) => {
    mockExecuteKubectl.mockRejectedValue('plain text');

    const result = await call();

    expect(oldFields(result)).toBe(JSON.stringify({ success: false, error: 'plain text', message: message('plain text') }));
    expect(result).toHaveProperty('errorKind', 'Other');
  });
});

describe('only a failed kubectl call has a kind', () => {
  it('a refused call has none', async () => {
    const result = await kubectlGetResourceJson.handler({ resource: '--server=http://evil' });

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('errorKind');
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it('a missing parameter has none', async () => {
    const result = await kubectlGetResourceJson.handler({});

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('errorKind');
  });

  it('kubectl output that is not JSON has none', async () => {
    mockExecuteKubectl.mockResolvedValue('not json');

    const result = await kubectlGetResourceJson.handler({ resource: 'pod/x' });

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('errorKind');
  });

  // CR-003 of the review of #691: the parsing after the call can throw too (`field in parsed` on a JSON value that is not an
  // object). That failure keeps the text it had, and is not a failure of kubectl, so it has no kind.
  it.each(['null', '5'])('valid JSON that is not an object (%s), with a field, has none and keeps its text', async (output) => {
    mockExecuteKubectl.mockResolvedValue(output);

    const result = await kubectlGetResourceJson.handler({ resource: 'pod/x', field: 'spec' });

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('errorKind');
    expect(result.message).toBe(`Failed to get pod/x as JSON: ${result.error}`);
  });

  it('a successful call has none', async () => {
    mockExecuteKubectl.mockResolvedValue('{"kind":"Pod"}');

    const result = await kubectlGetResourceJson.handler({ resource: 'pod/x' });

    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty('errorKind');
  });
});

describe('the kind reaches the server inside the invoke hook result', () => {
  it('kubectl_get_resource_json: the nested failure carries errorKind next to its text', async () => {
    mockExecuteKubectl.mockRejectedValue(FAILURES.NotFound);

    const response = await handleInvoke('session-1', {
      tool: 'kubectl_get_resource_json',
      args: { resource: 'pod/x', namespace: 'ns' },
      state: {},
    });

    expect(response).toStrictEqual({
      sessionId: 'session-1',
      success: true,
      result: {
        success: false,
        error: FAILURES.NotFound.message,
        errorKind: 'NotFound',
        message: `Failed to get pod/x as JSON: ${FAILURES.NotFound.message}`,
      },
      state: {},
    });
  });
});

describe('kubectlFailureKind reads structured fields, never free text', () => {
  /** An error with the fields of a failed `execFile`, and the text `message`, whatever `message` says. */
  const withFields = (message: string, fields: Record<string, unknown>): Error => Object.assign(new Error(message), fields);

  interface FieldsRow {
    label: string;
    fields: Record<string, unknown>;
    kind: string;
  }
  const FIELD_ROWS: FieldsRow[] = [
    { label: 'killed by the timeout', fields: { killed: true, signal: 'SIGTERM', code: null, stderr: '' }, kind: 'Timeout' },
    { label: 'killed by the timeout while a NotFound frame was printed', fields: { killed: true, stderr: NOT_FOUND_FRAME }, kind: 'Timeout' },
    { label: 'a NotFound frame', fields: { killed: false, stderr: NOT_FOUND_FRAME }, kind: 'NotFound' },
    { label: 'a Forbidden frame', fields: { killed: false, stderr: FORBIDDEN_FRAME }, kind: 'Forbidden' },
    { label: 'a NotFound frame after a line of warning', fields: { killed: false, stderr: `Warning: deprecated\n${NOT_FOUND_FRAME}` }, kind: 'NotFound' },
    { label: 'a frame of a reason that is not on the list', fields: { killed: false, stderr: 'Error from server (Conflict): the object has been modified\n' }, kind: 'Other' },
    { label: 'an empty stderr', fields: { killed: false, stderr: '' }, kind: 'Other' },
    // CR-002 of the review of #691: a frame printed before a signal that Node did not send ended kubectl is not an answer.
    { label: 'a NotFound frame, then a signal that Node did not send', fields: { killed: false, signal: 'SIGKILL', code: null, stderr: NOT_FOUND_FRAME }, kind: 'Other' },
    { label: 'a Forbidden frame, then a signal that Node did not send', fields: { killed: false, signal: 'SIGTERM', code: null, stderr: FORBIDDEN_FRAME }, kind: 'Other' },
    { label: 'a NotFound frame and a signal that is null (kubectl exited by itself)', fields: { killed: false, signal: null, code: 1, stderr: NOT_FOUND_FRAME }, kind: 'NotFound' },
    { label: 'no stderr and no killed', fields: {}, kind: 'Other' },
  ];

  it.each(FIELD_ROWS)('$label: $kind', ({ fields, kind }) => {
    expect(kubectlFailureKind(withFields('Command failed: kubectl get pod/x', fields))).toBe(kind);
  });

  interface StderrRow {
    label: string;
    stderr: string;
  }
  const NEGATIVE_ROWS: StderrRow[] = [
    { label: 'NotFound as a word in a message of another failure', stderr: 'error: the resource "NotFound" is invalid\n' },
    { label: 'timeout as a word in a connection failure', stderr: 'Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout\n' },
    { label: 'Client.Timeout in a request failure', stderr: 'Error: net/http: request canceled (Client.Timeout exceeded while awaiting headers)\n' },
    { label: 'a frame that is not at the start of a line', stderr: 'error: see the line above: Error from server (NotFound): pods "x" not found\n' },
    { label: 'a frame of another reason that quotes NotFound', stderr: 'Error from server (Conflict): the stored (NotFound) object was replaced\n' },
    { label: 'the frame of another reason first, then a NotFound frame', stderr: `Error from server (Conflict): changed\n${NOT_FOUND_FRAME}` },
    { label: 'a frame with a reason in other letters', stderr: 'Error from server (notfound): pods "x" not found\n' },
    { label: 'a frame with a reason that only starts with NotFound', stderr: 'Error from server (NotFoundish): pods "x" not found\n' },
  ];

  it.each(NEGATIVE_ROWS)('$label is Other', ({ stderr }) => {
    expect(kubectlFailureKind(withFields(`Command failed: kubectl get pod/x\n${stderr}`, { killed: false, stderr }))).toBe('Other');
  });

  // A string `code` is a Node or system error, not the exit status of kubectl (a number): what stderr holds then is partial
  // or unrelated, so it is not read (CR-001 of the review of #691). The output-limit error has no `killed` at all.
  it.each(['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'ENOENT', 'EACCES'])(
    'a %s error with a NotFound frame in the stderr it captured is Other',
    (code) => {
      expect(kubectlFailureKind(withFields('stdout maxBuffer length exceeded', { code, stderr: NOT_FOUND_FRAME }))).toBe('Other');
      expect(kubectlFailureKind(withFields('stdout maxBuffer length exceeded', { code, killed: false, stderr: FORBIDDEN_FRAME }))).toBe('Other');
    }
  );

  it('the exit status of kubectl, a number, does not stop the frame from being read', () => {
    expect(kubectlFailureKind(withFields('x', { code: 1, killed: false, stderr: NOT_FOUND_FRAME }))).toBe('NotFound');
    expect(kubectlFailureKind(withFields('x', { code: 0, killed: false, stderr: FORBIDDEN_FRAME }))).toBe('Forbidden');
  });

  it('does not read the message: a message that holds a NotFound frame, with no stderr field, is Other', () => {
    expect(kubectlFailureKind(new Error(`Command failed: kubectl get pod/x\n${NOT_FOUND_FRAME}`))).toBe('Other');
  });

  it('does not read the message: a message that says timeout, killed false, is Other', () => {
    expect(kubectlFailureKind(withFields('Command failed: kubectl get pod/x: timeout', { killed: false, stderr: '' }))).toBe('Other');
  });

  it('a signal alone is not a timeout: Node did not kill a child that another signal ended', () => {
    expect(kubectlFailureKind(withFields('Command failed: kubectl get pod/x\n', { killed: false, signal: 'SIGKILL', code: null, stderr: '' }))).toBe('Other');
  });

  it.each(['killed', undefined, null, 7])('%j is not an error object: Other', (value) => {
    expect(kubectlFailureKind(value)).toBe('Other');
  });

  it('a killed that is not the boolean true is not a timeout', () => {
    expect(kubectlFailureKind(withFields('x', { killed: 'true', stderr: '' }))).toBe('Other');
    expect(kubectlFailureKind(withFields('x', { killed: 1, stderr: '' }))).toBe('Other');
  });

  it('a stderr that is not a string is not read', () => {
    expect(kubectlFailureKind(withFields('x', { killed: false, stderr: Buffer.from(NOT_FOUND_FRAME) }))).toBe('Other');
  });
});
