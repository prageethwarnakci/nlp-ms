## Comments on the Remaining AI Model and Secret-Key Mismatches

Comments only, no behavior change. `tests/integration/infrastructure/run-integration-tests.sh` notes that its `anthropic-auth-token` Secret key is not read by the chart, and `.github/workflows/build-qdrant-test-image.yml` notes that its `ai.provider=anthropic` deploy runs the chart's default model.
