## Integration Runner: Double-Bracket Shell Tests

Two single-bracket tests (`[ ... ]`) in the integration runner script, `tests/integration/infrastructure/run-integration-tests.sh` (the `vitest_mode` selection and the post-run `EXIT_CODE` check), were changed to double-bracket tests (`[[ ... ]]`) to clear two SonarCloud code smells and match the rest of that Bash script. No behaviour change.
