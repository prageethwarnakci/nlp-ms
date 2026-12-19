The argument checks of the kubectl tools (`packages/agentic-tools/src/tools/kubectl-guard.ts`) are split into smaller
functions, so that no function there exceeds SonarCloud's Cognitive Complexity limit. What the tools refuse, in which
order and with which `error` and `message`, is unchanged (GitHub issue #687).
