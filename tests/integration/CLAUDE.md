# Integration Tests - Claude Code Integration Guide

## ⚠️ CRITICAL INTEGRATION TESTING PRINCIPLES ⚠️

**🔴 BEFORE WRITING ANY INTEGRATION TEST:**

□ **Eliminate Redundancy**: Always check if functionality is already covered by existing tests
□ **One Comprehensive Test**: Prefer one complete workflow test over multiple fragmented tests
□ **Consistent Validation**: Use `toMatchObject` pattern throughout - no mixed assertion styles
□ **Specific Assertions**: Use actual values instead of `expect.any()` wherever possible
□ **Race Condition Safety**: Use `beforeAll` for cleanup, unique test data, avoid parallel data conflicts
□ **Concurrent Execution**: Always use `describe.concurrent` at the top level so test files run in parallel. Only use `describe.concurrent` for nested blocks if tests are truly independent (no shared state)

**🔴 RUNNING INTEGRATION TESTS IN CLAUDE CODE:**

Integration tests take several minutes to complete. When running via Claude Code Bash tool:
- Use higher timeout: `timeout: 600000` (10 minutes) in Bash tool calls
- Or run tests manually in terminal and report results back

**Commands:**
```bash
# Run all integration tests
npm run test:integration

# Run a specific test file (by filename pattern)
npm run test:integration recommend          # Runs recommend.test.ts
npm run test:integration build-platform     # Runs build-platform.test.ts
npm run test:integration version            # Runs version.test.ts

# Run with debug metrics enabled
DEBUG_NLP_MS=true npm run test:integration

# Run tests with specific models (generates eval datasets)
npm run test:integration:sonnet    # Claude via Vercel AI SDK
npm run test:integration:gpt       # GPT via Vercel AI SDK
```

**🔍 DEBUGGING FAILED TESTS:**

When tests fail with `DEBUG_NLP_MS=true`, debug prompts and AI responses are written to `/app/tmp/debug-ai/` inside the MCP pod. Files follow the naming convention: `{timestamp}_{id}_{operation}_prompt.md` and `{timestamp}_{id}_{operation}_response.md`. These files can help diagnose AI-related test failures by showing the exact prompts sent and responses received.

**⚠️ IMPORTANT:** Always run complete test files, not individual tests. The test infrastructure sets up a fresh cluster for each run, so filtering to individual tests doesn't save time and may cause issues with test isolation.

**❌ TEST IS NOT ACCEPTABLE IF:**
- It duplicates functionality already tested elsewhere
- It uses inconsistent validation patterns (mixing `.toBe()` with `toMatchObject`)
- It uses generic assertions when specific values are known
- It has speculative comments like "likely does X or Y"

## PERMANENT INTEGRATION TESTING STANDARDS

### Test Structure Requirements

**MANDATORY: Follow the Comprehensive Workflow Pattern**

```typescript
describe('Tool Integration Tests', () => {
  // Clean state ONCE before all tests to prevent race conditions.
  // There is no generic /api/v1/tools/:toolName catch-all — call the tool's
  // own dedicated, RBAC-checked RESTful route (e.g. POST/GET/DELETE
  // /api/v1/knowledge; DELETE accepts an optional ?uri= for deleteByUri).
  beforeAll(async () => {
    // Clean slate for all tests. deleteAllKnowledge (helpers/kb-delete-all.ts) throws with the
    // delete's own response if the delete-all fails, so a failed wipe is not reported later as
    // a 409 DUPLICATE_URI from the first ingest (#371). Never ignore the delete's response.
    await deleteAllKnowledge(integrationTest.httpClient);
  });

  test('should complete full interactive workflow with CRUD operations', async () => {
    // 1. CREATE with complete workflow
    // 2. GET to verify creation
    // 3. LIST to verify appears in listings
    // 4. SEARCH to verify searchability (if applicable)
    // 5. DELETE to verify removal
    // 6. GET again to verify deletion

    // This ONE test covers all integration scenarios
  }, 300000); // Long timeout for comprehensive test

  // Only add separate tests for UNIQUE scenarios not covered above
});
```

### Validation Pattern Requirements

**MANDATORY: Consistent toMatchObject Pattern**

```typescript
// ✅ ALWAYS use this pattern
const expectedResponse = {
  success: true,
  data: {
    result: {
      success: true,
      operation: 'create',
      // Use SPECIFIC values when known
      data: {
        id: patternId, // Specific ID we created
        description: expect.stringContaining('Database clustering'), // Known content
        triggers: expect.arrayContaining(['databases', 'SQL databases']), // Actual values
        rationale: 'StatefulSet provides ordered deployment...', // Exact text we provided
        createdBy: 'Integration Test Suite' // Known value
      }
    }
  }
};

expect(response).toMatchObject(expectedResponse);

// ❌ NEVER mix patterns like this
expect(response.success).toBe(true);
expect(response.data.result.success).toBe(true);
```

### Specific vs Generic Assertions

**ALWAYS prefer specific values over generic matchers:**

```typescript
// ✅ GOOD - Use actual known values
triggers: expect.arrayContaining(['databases', 'SQL databases', 'persistent storage']),
rationale: 'StatefulSet provides ordered deployment and persistent identity',
prompt: expect.stringContaining('What deployment capability does this pattern provide'),
error: { message: expect.stringContaining('Pattern ID is required') }

// ❌ BAD - Generic when specific is known
triggers: expect.any(Array),
rationale: expect.any(String),
prompt: expect.any(String),
error: expect.any(Object)
```

### Race Condition Prevention

**CRITICAL: Prevent parallel test conflicts**

```typescript
// ✅ GOOD - Clean once, use unique data
beforeAll(async () => {
  await cleanup(); // Once before ALL tests
});

test('workflow test', async () => {
  const testId = Date.now(); // Unique per execution
  const response = `Database clustering ${testId}`; // Unique data
});

// ❌ BAD - Race conditions with parallel tests
beforeEach(async () => {
  await cleanup(); // Will conflict with parallel tests
});
```

### Test Organization Anti-Patterns

**❌ AVOID THESE COMMON MISTAKES:**

```typescript
// ❌ DON'T create separate tests for operations covered in comprehensive test
test('should create pattern', async () => { /* Already covered */ });
test('should list patterns', async () => { /* Already covered */ });
test('should search patterns', async () => { /* Already covered */ });
test('should delete pattern', async () => { /* Already covered */ });

// ❌ DON'T use speculative comments
// "Should handle gracefully - likely creates new session or returns error"

// ❌ DON'T create empty describe blocks
describe('CRUD Operations', () => {
  // Empty after consolidation
});

// ❌ DON'T use different validation patterns in same file
expect(response.success).toBe(true); // Inconsistent with toMatchObject elsewhere
```

### Tests that need a deterministic AI answer

Real AI is the default. Only a test whose subject is how the service handles a *specific* AI answer (valid JSON, non-JSON text, a provider error) uses the scripted AI provider stub. Full reference: [README.md → Deterministic AI provider stub](README.md#deterministic-ai-provider-stub).

**Rules:**
- ✅ Use `withAiScript` from `../helpers/ai-stub.js` (register, run, always clear) — not bare `scriptAi` plus hand-written cleanup
- ✅ **One distinct intent per test** (and its own script id). A script is chosen by a substring of the last user message, so distinct intents are what keep `describe.concurrent` safe
- ✅ Assert **reason codes and values** (`reason: 'AI_PATH_FAILED'`), never AI-written or provider-written message text
- ✅ Prefer **`status: 400`** for failure cases — the service retries 5xx and 429 up to 9 times. Assert call counts with `>= 1`
- ✅ Read `getAiCalls` inside the `withAiScript` callback — clearing the script drops the calls
- ❌ **Never put such a test in a batch that runs against a live provider** — an unscripted request answers 400 and the test fails. Register the file in `BATCH_AI_STUB` in `infrastructure/run-integration-tests.sh` (run with `npm run test:integration:batch:ai-stub`; CI job `ai-stub`), and keep its name out of `intent-resolution-*`
- ❌ No audit assertions (`expectAuditResolutionPath`) — the `ai-stub` job runs without CNPG

```typescript
// Trimmed from tools/ai-stub-resolve-intent.test.ts: a 400 from the "provider" fails the AI path,
// so the service returns the deterministic result plus an AI_PATH_FAILED warning
const calibrationResponse = await withAiScript(
  integrationTest,
  { id: POSITIVE_CALIBRATION_SCRIPT_ID, match: POSITIVE_INTENT, status: 400 },
  () => resolve(POSITIVE_INTENT)
);

expect(calibrationResponse).toMatchObject({
  success: true,
  data: {
    result: {
      resolved: true,
      warnings: expect.arrayContaining([expect.objectContaining({ reason: 'AI_PATH_FAILED' })]),
    },
  },
});
```

## Integration Test Categories

### 1. Comprehensive Workflow Tests
- **Purpose**: Test complete end-to-end functionality
- **Pattern**: CREATE → READ → LIST → SEARCH → DELETE in one test
- **Timeout**: Long (300000ms) to accommodate full workflow
- **Coverage**: All major operations, session continuity, data persistence

### 2. Error Handling Tests
- **Purpose**: Test specific error conditions
- **Pattern**: Send invalid input, validate specific error response
- **Validation**: Use exact error messages when known
- **Focus**: Edge cases, validation failures, missing parameters

### 3. Parameter Validation Tests
- **Purpose**: Test input parameter requirements
- **Pattern**: Omit required parameters, validate error response
- **Specificity**: Check exact validation messages

## Examples of Well-Structured Integration Tests

### Comprehensive Workflow Test Example

```typescript
test('should search the knowledge base', async () => {
  // manageKnowledge has its own dedicated, RBAC-checked RESTful routes (not
  // a generic catch-all) — see GET /api/v1/knowledge?q=...
  const searchResponse = await integrationTest.httpClient.get(
    `/api/v1/knowledge?q=${encodeURIComponent('load balancer service types')}`
  );

  const expectedSearchResponse = {
    success: true,
    data: {
      chunks: expect.any(Array),
    },
  };

  expect(searchResponse).toMatchObject(expectedSearchResponse);

  // Continue through further operations (POST to ingest, DELETE ?uri= for
  // deleteByUri, DELETE with no query for deleteAll) with specific
  // validation each time...
}, 300000);
```

### Error Handling Test Example

```typescript
test('should handle missing query for search', async () => {
  const errorResponse = await integrationTest.httpClient.get('/api/v1/knowledge');
  // Missing ?q= query parameter — handleKnowledgeSearch validates this
  // itself, before ever calling the manageKnowledge tool.

  const expectedErrorResponse = {
    success: false,
    error: {
      message: expect.stringContaining('q'),
    },
  };

  expect(errorResponse).toMatchObject(expectedErrorResponse);
});
```

## Integration Test Maintenance

### Before Adding New Tests

1. **Search existing tests** - Is this functionality already covered?
2. **Check comprehensive tests** - Can this be added to an existing comprehensive test?
3. **Validate uniqueness** - Does this test something truly new?
4. **Follow patterns** - Use established validation patterns

### When Refactoring Tests

1. **Eliminate redundancy first** - Remove duplicate coverage
2. **Consolidate related tests** - Combine CRUD operations into workflows
3. **Update validation patterns** - Ensure consistency across all tests
4. **Verify race condition safety** - Check cleanup and data isolation

### Quality Checklist

- [ ] No test duplicates functionality of existing tests
- [ ] All tests use consistent `toMatchObject` validation pattern
- [ ] Specific values used instead of generic matchers where possible
- [ ] No speculative comments or unclear expected behaviors
- [ ] Race condition safe with unique test data and proper cleanup
- [ ] Long-running comprehensive tests have appropriate timeouts
- [ ] Error tests validate specific, expected error messages

## Common Integration Test Patterns

### Tool Testing Pattern

```typescript
describe('[ToolName] Integration Tests', () => {
  beforeAll(async () => {
    // Clean state once
  });

  test('should complete full [operation] workflow', async () => {
    // Comprehensive test covering all major operations
  });

  describe('Error Handling', () => {
    // Specific error condition tests
  });
});
```

### API Response Validation Pattern

```typescript
const expectedResponse = {
  success: true,
  data: {
    result: {
      success: true,
      operation: 'operationName',
      dataType: 'resourceType',
      data: expect.objectContaining({
        // Specific known values
      })
    },
    tool: 'toolName',
    executionTime: expect.any(Number)
  },
  meta: expect.objectContaining({
    version: 'v1'
  })
};
```

Remember: **Integration tests should validate real system behavior with real data flows, not just check that APIs return something.**