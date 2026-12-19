## Context

At `59ddb2a7`:

- `checkKubectlArgs` (`packages/agentic-tools/src/tools/kubectl-guard.ts:206`) takes the arguments from the first to the last, refuses one that is not a string (`:210`) and one that holds `$` or a backtick (`:211`, through `expandingArgument`, `:140-148`), and only then reads the command. Its `message` says that "the shell that runs kubectl can expand an expression that contains '$' or a backtick inside double quotes" (`:145-146`). Its header comment (`:33-42`) says that this reason no longer holds and that whether to keep the refusal is GitHub issue #677.
- `executeKubectl` (`packages/agentic-tools/src/tools/base.ts:134`) starts kubectl with an argument list and `shell: false` (`:154`, `:192`). `packages/agentic-tools/tests/unit/tools/kubectl-runner-no-shell.test.ts` shows it with a fake kubectl (GitHub issue #657, PR #682, `b072093e`).
- The owner decided on 2026-12-15, in the comment recorded on #677: keep the refusal, and reword the message, the header comment and the requirement so that they no longer blame a shell. "Dropping or narrowing it is not approved: the set of refused and allowed inputs does not change."
- The living spec `kubectl-exec-command-guard` keeps the old clause of the requirement ("Because the plugin runs kubectl through `sh -c` ...") until the change `run-plugin-kubectl-without-a-shell` is archived. That change's delta restates the requirement with the clause turned into a note. This change's delta restates it again, from that text.

See proposal.md, Why, for the motivation.

## Goals / Non-Goals

**Goals:**
- State why the refusal exists, and what it does not do, once, and quote that statement wherever a text gives the reason in full. A shorter mention points to it.
- Leave the verdict on each input as it is (the code that decides it is not edited), and show that with evidence.

**Non-Goals:**
- Narrowing or dropping the refusal (#677 named both; the owner approved neither).
- Naming a threat the refusal defends against. The owner's decision names none.
- The runner, the other plugin tools, the `stdin` of a call, the tool's description, and the follow-ups #678, #670, #674, #671 and #619.

## Decisions

**The statement.** It is the one place that says why the refusal exists and what it does not do:

> The tool refuses an argument that holds `$` or a backtick as a precaution (defence in depth), by the owner's decision of 2026-12-15 (GitHub issue #677). Since GitHub issue #657 the runner starts kubectl itself, with an argument list: no shell sits between the plugin and kubectl, so a shell does not read an argument before kubectl receives it. The refusal does not ask whether an expansion would follow: it refuses the characters, so a literal `$` or backtick in an argument, for example in a Go template with `$variables`, is refused too and cannot be sent through this tool.

The `message` of the refusal carries it word for word, with `'$'` and `'$variables'` in single quotes, as the message already quoted the character. The header comment of `kubectl-guard.ts`, the requirement, the changelog fragment and the PR description quote it too. A sentence of history follows it in the header comment and in the requirement: the refusal was added for GitHub issue #645, when the runner gave the arguments to `sh -c`. The message has no history, because it tells a caller why the call was refused now.

**D1. Keep the refusal as it is.** The owner's decision. The other two options of #677, narrowing it to the forms a shell expands and dropping it, are not designed here.

**D2. The `error` and the shape of the result stay; the `message` changes after its first clause.** Callers and tests match the `error` (`Argument <position> holds '$' or a backtick`; `kubectl-runner-no-shell.test.ts` does). The `message` keeps its beginning, `kubectl_exec_command did not run kubectl: argument <position> holds <'$' or a backtick>`, and gets the statement in place of the sentence about the shell. It repeats no part of the argument.

**D3. The statement names no threat (the owner's words are "a precaution (defence in depth)").** What it says about the runner is a fact about the runner. It shows that the refusal does not rest on a shell reading an argument today. Whether the refusal stops anything else is not claimed.

**D4. The header comment names the sentence that can go stale.** The second sentence of the statement is about `executeKubectl`. A change that starts a shell there makes it false, and the header says so, as the earlier sentence about `sh -c` was false once #657 landed and nothing said that it could be.

**D5. "No behaviour change" is shown, not stated.** The diff of `kubectl-guard.ts` is comments and the one string `expandingArgument` returns. In addition, a script (not committed) runs the old and the new `checkKubectlArgs` on the same inputs and compares the verdict (refused or allowed) and the `error` of a refusal: on each input that the 320 unit cases pass to the guard (recorded while the file runs), and on each argument list of up to three elements over a fixed vocabulary. Its output is in the PR description.

**D6. The human design gate of AGENTS.md.** Its first item (a change that settles a question its issue leaves to a human) applies: #677 asks to keep, narrow or drop the refusal. The owner's decision settles it, so the PR carries an "Owner decision (2026-12-15)" section and no section that asks a human. None of the other items applies: the refused and allowed inputs, the `error` and the shape of the result are the same, so no contract changes (the fragment is `misc`); the refusal is kept, so the security model is not weakened; no ownership boundary moves; there is no dependency and no migration; and Engram `architecture/kubectl-exec-command-guard` (#3106) and D5 of the design of `fix-kubectl-exec-denylist-flag-bypass` keep the refusal. What changes is the reason recorded for it, which the owner's decision replaces. That design is left as archived, as a record.

## Risks / Trade-offs

- [The second sentence of the statement goes stale if a later change gives the arguments to a shell again] → `kubectl-runner-no-shell.test.ts` fails on such a change, and the header comment names the sentence (D4).
- [A reader takes "defence in depth" for a claim that the refusal stops an attack today] → The statement names no threat and says what is true of the runner (D3).
- [The message is longer than before] → It is the `message`, not the `error`, and it tells a caller why a literal `$` or backtick in an argument cannot be sent, so that the caller does not retry it.
- [A caller outside this repository matched the old text of the `message`] → None is known. The unit and integration files of this repository match the `error`, or no text of this refusal at all. The `error` is the same.
- [A caller that needs a literal `$` or backtick in an argument, for example a Go template with `$variables`, has no way to send it through this tool] → That is the refusal the owner kept. The message says so.
- [The name of one scenario, "An argument that expands to nothing is refused before it can shift a flag's value", still uses the wording of an expansion] → `openspec validate --strict` reports an error when a MODIFIED block omits a scenario name that the current spec has, and the check offers no way to drop one, so the three names stay as they are and the body of each is worded as this change words the requirement. Renaming that scenario is not done here.

## Migration Plan

None is needed. The change is to the text of a message, of comments and of documents: there is no data, configuration or deployment step. Reverting the PR restores the old texts.
