import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'Integration Tests',
    include: ['tests/integration/**/*.test.ts'],
    setupFiles: ['tests/integration/setup.ts'],
    testTimeout: 1200000, // 20 minutes global timeout to override any defaults
    maxConcurrency: 10, // Allow up to 10 tests to run concurrently within same file
    hookTimeout: 60000, // 60 seconds for setup/teardown (30 parallel workers can saturate RPC)
    pool: 'forks', // Use separate processes for isolation
    maxWorkers: 30, // Allow up to 30 parallel test workers for maximum parallelism (vitest 4 renamed maxForks to maxWorkers)
    reporters: ['verbose'],
    env: {
      // The runner exports NLP_MS_TEST_KUBECONFIG, the kubeconfig of the cluster it works on (GitHub #615); a fixed path here
      // would shadow it. Unset or empty, it is the old default. This file cannot source cluster-identity.sh, which holds that
      // default too (a unit test pins both).
      KUBECONFIG: process.env.NLP_MS_TEST_KUBECONFIG || './kubeconfig-test.yaml',
      DEBUG_NLP_MS: 'true'
    }
  },
  esbuild: {
    target: 'node18'
  }
});