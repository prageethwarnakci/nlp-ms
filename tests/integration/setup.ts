/**
 * Integration Test Setup
 *
 * Global setup and configuration for integration tests.
 * Sets environment variables and validates test cluster connection.
 */

import * as fs from 'fs';
import * as path from 'path';
import { beforeAll } from 'vitest';

// Ensure we're using the test kubeconfig. NLP_MS_TEST_KUBECONFIG names another test cluster's kubeconfig (a disposable
// Kind cluster of its own, for a run that must not touch the shared `nlp-ms-test` cluster, GitHub #619 task 4.1); the file
// name must still end in kubeconfig-test.yaml, because several tests check for that name. Unset, nothing changes.
const testKubeconfig = process.env.NLP_MS_TEST_KUBECONFIG
  ? path.resolve(process.env.NLP_MS_TEST_KUBECONFIG)
  : path.join(process.cwd(), 'kubeconfig-test.yaml');
process.env.KUBECONFIG = testKubeconfig;

// Configure test Qdrant instance (port 6335 to avoid conflicts)
process.env.QDRANT_URL = 'http://localhost:6335';

// Enable debug mode for better test diagnostics
process.env.DEBUG_NLP_MS = 'true';

// Verify test kubeconfig exists before running tests
beforeAll(() => {
  if (!fs.existsSync(testKubeconfig)) {
    throw new Error(
      `Test kubeconfig not found at ${testKubeconfig}.\n` +
      'Run "npm run test:integration" — it creates the test cluster automatically on first run.'
    );
  }

});