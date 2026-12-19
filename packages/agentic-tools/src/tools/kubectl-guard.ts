/**
 * The argument checks of the kubectl tools (GitHub issues #645, #670 and #707; OpenSpec changes
 * fix-kubectl-exec-denylist-flag-bypass, restrict-kubectl-exec-command-to-get-and-delete and
 * restrict-kubectl-plugin-flags).
 *
 * `kubectl_exec_command` runs kubectl for a call whose command is `get` or `delete`, the two commands the server sends
 * through it (src/core/knowledge-ingestion-job.ts), and takes only the flags of those calls (the owner's decision of
 * 2026-12-16 on GitHub issue #707). Every other command and every other flag is refused. Both are lists of what runs:
 * a list of what is refused cannot be complete. Until issue #670 the tool refused four command words and passed the rest, and until
 * issue #707 it did not read the flags after the command, where `-o jsonpath-file=<path>` prints a file of the plugin pod
 * (the ServiceAccount token among them) and `--server`, `--kubeconfig`, `--token` and `--as` change where kubectl
 * connects and as whom.
 *
 * The flags the tool allows:
 * - `-n`/`--namespace`, before the command or after it. It is the only flag that may stand before the command.
 * - After the command: `-o`/`--output` with the value `json`, `yaml`, `name`, `wide` or `jsonpath=<template>`,
 *   `-l`/`--selector`, `--field-selector`, `--ignore-not-found` and `--wait`. The other output formats are refused:
 *   kubectl reads the template of `jsonpath-file`, `go-template-file`, `templatefile` and `custom-columns-file` from the
 *   file the value names. `-f` is refused with the rest, so no call the tool allows reads the call's `stdin`.
 *
 * `kubectl_logs` takes no flag in its `args` but `--tail`, the one the server passes, and it and
 * `kubectl_get_resource_json` refuse a `resource` that starts with `-`, which kubectl reads as a flag.
 *
 * A flag is read as kubectl (pflag) reads it: `--name value`, `--name=value`, `-x value`, `-xvalue` and `-x=value`; a
 * flag that takes a value takes the next argument whatever it is, and a flag that takes none does not take it. Every
 * short flag on a list takes a value, so what follows the letter in one argument is the value and never a second flag
 * (the type of the lists does not let a short flag without a value in). A name is compared as given: kubectl also takes
 * `_` for `-` in a long flag's name, and such a spelling is refused. A flag kubectl adds later is refused until it is put
 * on a list.
 *
 * Why only the namespace flag before the command: kubectl looks the command up (cobra) before it parses the flags, and
 * there a flag its root command does not know, written without `=`, takes the next argument as its value. A flag of `get`
 * or `delete` that takes no value, such as `--wait`, would be read as taking none by this check and as taking the command
 * by kubectl, which would then run the word after it. `-n` is a flag of the root command, so both read it the same way.
 * The same rule keeps out the help flags, which kubectl reads in two ways (review finding CR-001 of issue #645).
 *
 * The command is compared with `get` and `delete` as given, letter for letter: kubectl compares a command's name that way
 * (`GET` is not a command of kubectl), so `GET` is refused, and a refusal names the word as the caller wrote it. A kuberc
 * alias is a word other than `get` and `delete` and is refused with the rest; an alias named `get` or `delete` did not
 * replace the built-in command (observed with kubectl v1.36.0, design.md of the change of #670, E8).
 *
 * A call these checks do not understand is refused, so that a case they did not foresee costs a refusal and not a bypass.
 * That is the intent and not a proof. For `kubectl_exec_command` the refusals also are:
 * - A call that names no command, an empty argument or a `-` in the place of the command, and a command that is not a
 *   plain word (ASCII letters, digits and `-`, starting with a letter). The word is tested and compared as given and is
 *   never lower-cased: the runner (./base) passes a string argument to kubectl without changing a character of it
 *   (GitHub issue #657). The Kelvin sign (U+212A) lower-cases to the ASCII `k`, so a test made after lower-casing would
 *   pass a word that is not the word kubectl receives.
 * - A `--` that is not the value of a flag, a flag that needs a value and is the last argument.
 * - An argument that is not a string, which the runner passes to kubectl as an empty argument.
 * - An argument that holds `$` or a backtick, in any position. The tool refuses an argument that holds `$` or a backtick
 *   as a precaution (defence in depth), by the owner's decision of 2026-12-15 (GitHub issue #677). Since GitHub issue
 *   #657 the runner starts kubectl itself, with an argument list: no shell sits between the plugin and kubectl, so a
 *   shell does not read an argument before kubectl receives it. The refusal does not ask whether an expansion would
 *   follow: it refuses the characters, so a literal `$` or backtick in an argument, for example in a Go template with
 *   `$variables`, is refused too and cannot be sent through this tool. The message of the refusal makes this statement
 *   (DOLLAR_BACKTICK_REASON, below). Its second sentence is about the runner (`executeKubectl` in ./base): a change that
 *   starts a shell there makes it false, and has to correct it. The refusal was added for GitHub issue #645, when the
 *   runner gave the arguments to `sh -c`; D5 of the design of the OpenSpec change fix-kubectl-exec-denylist-flag-bypass
 *   records why.
 *
 * The flags and their arity are those of `kubectl get --help`, `kubectl delete --help` and `kubectl logs --help` for
 * kubectl v1.36.0, the version the plugin image pins (packages/agentic-tools/Dockerfile). On a kubectl upgrade, check that
 * the listed flags still take a value or none as written here (GitHub issue #674).
 *
 * `scripts/kubectl-guard-differential.js` makes that check against the new kubectl, and also checks that no argument
 * list these checks allow is read by it as `exec`, `port-forward`, `proxy` or `cp`. Run it when the pin changes. It reads
 * the allowed commands and the three flag lists, which are exported for it.
 */

/** What a check returns for a call that must not go on to the runner: the `error` and the `message` of the tool result. */
export interface KubectlArgsRefusal {
  error: string;
  message: string;
}

/** The commands the tool runs: the two that the server sends through it (src/core/knowledge-ingestion-job.ts). */
export const ALLOWED_COMMANDS: readonly string[] = ['get', 'delete'];

/** A flag a tool allows. Only a flag that takes a value has a short spelling (see the module comment). */
type AllowedFlag =
  | { long: string; short?: string; takesValue: true; accepts?: (value: string) => boolean }
  | { long: string; short?: never; takesValue: false };

/** The output formats that print what the API server answered and read no file, and the prefix of an inline JSONPath. */
const OUTPUT_FORMATS: ReadonlySet<string> = new Set(['json', 'yaml', 'name', 'wide']);
const INLINE_JSONPATH = 'jsonpath=';

const NAMESPACE_FLAG: AllowedFlag = { long: '--namespace', short: '-n', takesValue: true };

/** The flags of `kubectl_exec_command` before the command. */
export const FLAGS_BEFORE_COMMAND: readonly AllowedFlag[] = [NAMESPACE_FLAG];

/** The flags of `kubectl_exec_command` after `get` or `delete`. */
export const FLAGS_AFTER_COMMAND: readonly AllowedFlag[] = [
  NAMESPACE_FLAG,
  {
    long: '--output',
    short: '-o',
    takesValue: true,
    accepts: (value) => OUTPUT_FORMATS.has(value) || value.startsWith(INLINE_JSONPATH),
  },
  { long: '--selector', short: '-l', takesValue: true },
  { long: '--field-selector', takesValue: true },
  { long: '--ignore-not-found', takesValue: false },
  { long: '--wait', takesValue: false },
];

/** The flag of the `args` of `kubectl_logs`. */
export const LOGS_FLAGS: readonly AllowedFlag[] = [{ long: '--tail', takesValue: true }];

/** A command word of ASCII letters, digits and `-`, starting with a letter. The word is compared as given, and the runner passes it to kubectl unchanged. */
const PLAIN_WORD = /^[A-Za-z][A-Za-z0-9-]*$/;

/** The most characters of a refused flag's name that a refusal repeats. */
const MAX_FLAG_NAME_SHOWN = 40;

const UNDETERMINED_MESSAGE =
  'kubectl_exec_command did not run kubectl, because it could not determine which command the call names. ' +
  'Name the command first; only -n/--namespace may stand before it.';

/** What the tools allow, as their refusals say it. */
const EXEC_FLAGS_ALLOWED =
  'Before the command the tool allows only -n/--namespace. After get or delete it allows -n/--namespace, ' +
  '-o/--output (json, yaml, name, wide or jsonpath=<template>), -l/--selector, --field-selector, --ignore-not-found ' +
  'and --wait.';
const LOGS_FLAGS_ALLOWED = 'The only flag the tool allows is --tail.';

/**
 * Why the refusal of `$` and a backtick is kept: the statement of the module comment, as the message of the refusal
 * makes it, with `'$'` in single quotes as that message already quoted the character.
 */
const DOLLAR_BACKTICK_REASON =
  "The tool refuses an argument that holds '$' or a backtick as a precaution (defence in depth), by the owner's decision of 2026-12-15 (GitHub issue #677). " +
  'Since GitHub issue #657 the runner starts kubectl itself, with an argument list: no shell sits between the plugin and kubectl, so a shell does not read an argument before kubectl receives it. ' +
  "The refusal does not ask whether an expansion would follow: it refuses the characters, so a literal '$' or backtick in an argument, for example in a Go template with '$variables', is refused too and cannot be sent through this tool.";

function refusedCommand(command: string): KubectlArgsRefusal {
  return {
    error: `Command '${command}' is not allowed`,
    message: `kubectl_exec_command runs only these commands: ${ALLOWED_COMMANDS.join(', ')}`,
  };
}

function undetermined(reason: string): KubectlArgsRefusal {
  return { error: `Command could not be determined: ${reason}`, message: UNDETERMINED_MESSAGE };
}

function expandingArgument(position: number, argument: string): KubectlArgsRefusal {
  const holds = argument.includes('$') ? "'$'" : 'a backtick';
  return {
    error: `Argument ${position} holds '$' or a backtick`,
    message: `kubectl_exec_command did not run kubectl: argument ${position} holds ${holds}. ${DOLLAR_BACKTICK_REASON}`,
  };
}

function notAString(position: number, value: unknown): KubectlArgsRefusal {
  return {
    error: `Argument ${position} is not a string`,
    message: `kubectl_exec_command requires every argument to be a string: argument ${position} is ${describeType(value)}.`,
  };
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

/**
 * How a refusal names a flag that is not on the list: a long flag by its name up to `=`, cut at MAX_FLAG_NAME_SHOWN
 * characters, and a flag with one dash by its first two characters. What follows is a value or an attached value, and is
 * never repeated.
 */
function describeFlag(argument: string): string {
  if (argument.startsWith('--')) {
    const equals = argument.indexOf('=');
    const name = equals === -1 ? argument : argument.slice(0, equals);
    const shown = name.length > MAX_FLAG_NAME_SHOWN ? `${name.slice(0, MAX_FLAG_NAME_SHOWN)}...` : name;
    return equals === -1 ? shown : `${shown}=...`;
  }
  return argument.length > 2 ? `${argument.slice(0, 2)}...` : argument;
}

/** Whether an argument is a flag: it starts with `-` and is not `-` alone, which kubectl reads as a plain argument. */
const isFlag = (argument: string): boolean => argument.length > 1 && argument.startsWith('-');

/**
 * A flag argument as pflag splits it: the name of the flag, and the value that the argument itself holds, if it holds
 * one. A long name starts with `--` and a short one does not, so a name matches one spelling of a flag only.
 */
function splitFlag(argument: string): { name: string; value?: string } {
  if (argument.startsWith('--')) {
    const equals = argument.indexOf('=');
    if (equals === -1) return { name: argument };
    return { name: argument.slice(0, equals), value: argument.slice(equals + 1) };
  }
  const name = argument.slice(0, 2);
  if (argument.length <= 2) return { name };
  // pflag reads `-o=x` as `x`, `-ox` as `x`, and `-o=` as `=`.
  return { name, value: argument.slice(argument.length > 3 && argument[2] === '=' ? 3 : 2) };
}

/**
 * The value of the flag at `position`, which takes one, and the position after it: the value the argument holds, or else
 * the next argument, whatever it is. `undefined` when there is neither.
 */
function takeValue(
  args: readonly string[],
  position: number,
  held: string | undefined
): { value: string; next: number } | undefined {
  if (held !== undefined) return { value: held, next: position + 1 };
  if (position + 1 >= args.length) return undefined;
  return { value: args[position + 1], next: position + 2 };
}

/**
 * Read the flag at `position` against the flags of `allowed`, as pflag reads it: the position of the argument after the
 * flag and its value, or the `error` of the refusal. Neither a value nor what is attached to a refused flag is repeated.
 */
function readFlag(
  args: readonly string[],
  position: number,
  allowed: readonly AllowedFlag[]
): { next: number } | { error: string } {
  const argument = args[position];
  const { name, value } = splitFlag(argument);
  const flag = allowed.find((candidate) => candidate.long === name || candidate.short === name);

  if (!flag) return { error: `Flag '${describeFlag(argument)}' is not allowed` };
  if (!flag.takesValue) return { next: position + 1 };

  const taken = takeValue(args, position, value);
  if (!taken) return { error: `Flag '${name}' needs a value` };
  if (flag.accepts && !flag.accepts(taken.value)) return { error: `Flag '${name}' is not allowed with this value` };
  return { next: taken.next };
}

const dashDash = (position: number): string => `Argument ${position} is '--', which is not allowed`;

function refusedExecArgument(position: number, error: string): KubectlArgsRefusal {
  return {
    error,
    message: `kubectl_exec_command did not run kubectl: argument ${position} is not allowed. ${EXEC_FLAGS_ALLOWED}`,
  };
}

/**
 * The arguments of a `kubectl_exec_command` call as strings, or the refusal of the first one, left to right, that is not
 * a string or that holds `$` or a backtick.
 */
function readExecArguments(args: readonly unknown[]): { words: string[] } | { refusal: KubectlArgsRefusal } {
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (typeof argument !== 'string') return { refusal: notAString(index, argument) };
    if (argument.includes('$') || argument.includes('`')) return { refusal: expandingArgument(index, argument) };
    words.push(argument);
  }
  return { words };
}

/** The refusal of the word at `position`, which stands in the place of the command: `undefined` for `get` and `delete`. */
function refusedCommandWord(word: string, position: number): KubectlArgsRefusal | undefined {
  if (word === '') return undetermined(`argument ${position} is empty`);
  if (!PLAIN_WORD.test(word)) return undetermined(`argument ${position} is not a plain command word`);
  return ALLOWED_COMMANDS.includes(word) ? undefined : refusedCommand(word);
}

/**
 * Read the arguments up to the command, which is the first one that is neither a flag nor the value of a flag: the
 * position after the command, or the refusal. A `--` is refused, and every flag must be one of FLAGS_BEFORE_COMMAND.
 */
function readUpToCommand(words: readonly string[]): { next: number } | { refusal: KubectlArgsRefusal } {
  let position = 0;
  while (position < words.length) {
    const word = words[position];
    if (word === '--') {
      return { refusal: undetermined(`argument ${position} is '--', which ends the flags before a command`) };
    }
    if (!isFlag(word)) {
      const refusal = refusedCommandWord(word, position);
      return refusal ? { refusal } : { next: position + 1 };
    }
    const read = readFlag(words, position, FLAGS_BEFORE_COMMAND);
    if ('error' in read) return { refusal: refusedExecArgument(position, read.error) };
    position = read.next;
  }
  return { refusal: undetermined('the call names no command') };
}

/**
 * Read the arguments from `position` on, left to right: a `--` is refused, every flag must be one of `allowed`, and an
 * argument that is not a flag passes. `refuse` makes the refusal of the tool from the position and the `error`.
 */
function checkFlagsFrom(
  words: readonly string[],
  position: number,
  allowed: readonly AllowedFlag[],
  refuse: (position: number, error: string) => KubectlArgsRefusal
): KubectlArgsRefusal | undefined {
  while (position < words.length) {
    const word = words[position];
    if (word === '--') return refuse(position, dashDash(position));
    const read = isFlag(word) ? readFlag(words, position, allowed) : { next: position + 1 };
    if ('error' in read) return refuse(position, read.error);
    position = read.next;
  }
  return undefined;
}

/**
 * Decide whether a `kubectl_exec_command` call may go on to the runner.
 *
 * Returns `undefined` when it may, and the `error` and `message` for the tool's error result when it may not. The
 * arguments are checked in a fixed order: each one, left to right, for being a string and then for `$` or a backtick,
 * and only then are the command and the flags read, left to right, so that the refusal of an argument does not depend on
 * the command. Positions in the texts count from 0. A refusal names a position, and a flag name where it names a flag,
 * and never repeats a value.
 */
export function checkKubectlArgs(args: readonly unknown[]): KubectlArgsRefusal | undefined {
  const strings = readExecArguments(args);
  if ('refusal' in strings) return strings.refusal;
  const command = readUpToCommand(strings.words);
  if ('refusal' in command) return command.refusal;
  return checkFlagsFrom(strings.words, command.next, FLAGS_AFTER_COMMAND, refusedExecArgument);
}

function refusedLogsArgument(position: number, error: string): KubectlArgsRefusal {
  return {
    error,
    message: `kubectl_logs did not run kubectl: argument ${position} of args is not allowed. ${LOGS_FLAGS_ALLOWED}`,
  };
}

/**
 * Decide whether the `args` of a `kubectl_logs` call may be appended to `logs <resource> -n <namespace>`: an array of
 * strings in which every flag is one of LOGS_FLAGS. An argument that is not a flag passes: kubectl takes it for the name
 * of a container.
 */
export function checkKubectlLogsArgs(args: unknown): KubectlArgsRefusal | undefined {
  if (!Array.isArray(args)) {
    return { error: 'Invalid args parameter', message: 'kubectl_logs requires args to be an array of strings' };
  }
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument: unknown = args[index];
    if (typeof argument !== 'string') {
      return {
        error: `Argument ${index} is not a string`,
        message: `kubectl_logs requires every element of args to be a string: argument ${index} is ${describeType(argument)}.`,
      };
    }
    words.push(argument);
  }

  return checkFlagsFrom(words, 0, LOGS_FLAGS, refusedLogsArgument);
}

/**
 * Decide whether the `resource` of a call may be an argument of kubectl: a string that does not start with `-`, so that
 * kubectl reads it as a resource and not as a flag.
 */
export function checkResourceArgument(tool: string, resource: unknown): KubectlArgsRefusal | undefined {
  if (typeof resource === 'string' && !resource.startsWith('-')) return undefined;
  return {
    error: 'Invalid resource parameter',
    message: `${tool} did not run kubectl: resource must be a string that does not start with '-', because kubectl would read it as a flag`,
  };
}
