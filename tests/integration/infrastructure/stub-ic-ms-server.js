/**
 * Stub IC-MS / ID-MS Server for M3 Write-Flow Integration Tests
 *
 * Minimal HTTP mock that responds like IC-MS/ID-MS for:
 * - Create operations (POST /intent, /intentSpecification)
 * - Conditional updates (GET for ETag, PATCH with If-Match)
 * - Error cases (4xx/5xx with semantic meanings)
 *
 * Plain Node.js (built-ins only: http, crypto) so it runs with `node` directly
 * — no ts-node, no npm install at pod startup. In-memory storage; deterministic
 * responses based on request content.
 */

'use strict';

const { createServer } = require('http');
const { randomUUID, createHash } = require('crypto');

/** @type {Record<string, {id: string, body: unknown, etag: string, createdAt: number}>} */
const intentStore = {};
const specStore = {};
/** @type {Record<string, Array<{id: string, intentId: string, creationDate: string}>>} keyed by intentId */
const reportStore = {};

/** Deterministic ETag from the body (same body = same ETag). */
function generateETag(body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return `W/"${hash.substring(0, 16)}"`;
}

/**
 * Error triggers in the request body:
 * - name: "invalid"   → 422 (semantic validation)
 * - name: "error-500" → 500 (server error)
 */
function getErrorStatus(body) {
  if (body && typeof body === 'object' && 'name' in body) {
    const name = body.name;
    if (name === 'invalid') return 422;
    if (name === 'error-500') return 500;
  }
  return null;
}

function sendJson(res, status, obj, extraHeaders) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}));
  res.end(JSON.stringify(obj));
}

/** POST /intent or /intentSpecification — create a new resource. */
function handleCreate(req, res, store) {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return sendJson(res, 401, { error: 'Missing Authorization header' });
    }
    if (!authHeader.startsWith('Bearer ')) {
      return sendJson(res, 403, { error: 'Invalid Authorization' });
    }

    let bodyObj;
    try {
      bodyObj = JSON.parse(body);
    } catch (e) {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }

    const errorStatus = getErrorStatus(bodyObj);
    if (errorStatus) {
      return sendJson(res, errorStatus, { error: 'Semantic validation failed' });
    }

    const id = randomUUID();
    const etag = generateETag(bodyObj);
    store[id] = { id, body: bodyObj, etag, createdAt: Date.now() };

    sendJson(res, 201, { id, state: bodyObj && bodyObj.submit === true ? 'admitted' : 'draft', createdAt: new Date().toISOString(), etag }, { ETag: etag });
  });
}

/** GET /intent/{id} — fetch a resource and its ETag. */
function handleGet(req, res, store, id) {
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  const resource = store[id];
  const responseBody = Object.assign({}, resource.body, { etag: resource.etag });
  sendJson(res, 200, responseBody, { ETag: resource.etag });
}

/**
 * GET /intent/slow-reply-{ms} — answers after `ms` milliseconds of silence, at most two minutes: a reply that the ingress
 * must wait for (tests/integration/interfaces/ingress-slow-transfers.test.ts, GitHub #608).
 */
function handleSlowReply(res, ms) {
  const delayedMs = Math.min(ms, 120000);
  const timer = setTimeout(() => sendJson(res, 200, { id: `slow-reply-${delayedMs}`, delayedMs }), delayedMs);
  res.on('close', () => clearTimeout(timer));
}

/** GET /intent — list all intents. */
function handleList(req, res, store) {
  const items = Object.values(store).map((r) => Object.assign({}, r.body, { id: r.id, etag: r.etag }));
  sendJson(res, 200, items);
}

/** Lazily synthesize a single deterministic report the first time a report
 *  endpoint is hit for a given intent — IC-MS generates reports through its
 *  own assurance loop (no consumer-facing create API per the spec), so the
 *  stub fabricates one on first read instead of requiring a separate seed
 *  mechanism. Repeated calls return the same report (cached in reportStore). */
function ensureReport(intentId) {
  if (!reportStore[intentId]) {
    reportStore[intentId] = [
      { id: `IR-${intentId}-001`, intentId, creationDate: new Date().toISOString() },
    ];
  }
  return reportStore[intentId];
}

/** GET /intent/{intentId}/intentReport — list reports for an intent. */
function handleListReports(req, res, intentStoreRef, intentId) {
  if (!intentStoreRef[intentId]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  sendJson(res, 200, ensureReport(intentId));
}

/** GET /intent/{intentId}/intentReport/{id} — retrieve a single report. */
function handleGetReport(req, res, intentStoreRef, intentId, reportId) {
  if (!intentStoreRef[intentId]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  const report = ensureReport(intentId).find((r) => r.id === reportId);
  if (!report) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  sendJson(res, 200, report);
}

/** PATCH /intent/{id} — conditional update with If-Match. */
function handlePatch(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (!body) {
      return sendJson(res, 400, { error: 'Request body is required' });
    }
    let bodyObj;
    try {
      bodyObj = JSON.parse(body);
    } catch (e) {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }

    const errorStatus = getErrorStatus(bodyObj);
    if (errorStatus) {
      return sendJson(res, errorStatus, { error: 'Semantic validation failed' });
    }

    const newETag = generateETag(bodyObj);
    store[id].body = bodyObj;
    store[id].etag = newETag;

    sendJson(
      res,
      200,
      { id, state: bodyObj && bodyObj.submit === true ? 'admitted' : 'draft', updatedAt: new Date().toISOString(), etag: newETag },
      { ETag: newETag }
    );
  });
}

/** PUT /intent/{id} — full replace with If-Match. */
function handlePut(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (!body) {
      return sendJson(res, 400, { error: 'Request body is required' });
    }
    let bodyObj;
    try {
      bodyObj = JSON.parse(body);
    } catch (e) {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }

    const errorStatus = getErrorStatus(bodyObj);
    if (errorStatus) {
      return sendJson(res, errorStatus, { error: 'Semantic validation failed' });
    }

    const newETag = generateETag(bodyObj);
    store[id].body = bodyObj;
    store[id].etag = newETag;

    sendJson(
      res,
      200,
      { id, state: bodyObj && bodyObj.submit === true ? 'admitted' : 'draft', updatedAt: new Date().toISOString(), etag: newETag },
      { ETag: newETag }
    );
  });
}

/** DELETE /intent/{id} — terminates intent (sets lifecycleStatus: Terminated). */
function handleDeleteIntent(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  // Consume request body (may exist if using X-HTTP-Method-Override with POST)
  req.on('data', () => {});
  req.on('end', () => {
    // Mark as terminated (not physically deleted)
    const terminatedBody = Object.assign({}, store[id].body, { lifecycleStatus: 'Terminated' });
    const newETag = generateETag(terminatedBody);
    store[id].body = terminatedBody;
    store[id].etag = newETag;

    sendJson(
      res,
      202,
      {
        id,
        lifecycleStatus: 'Terminated',
        statusReason: 'Intent termination requested and accepted.',
        updatedAt: new Date().toISOString(),
        etag: newETag
      },
      { ETag: newETag }
    );
  });
  req.on('error', (err) => {
    console.error(`[stub-ic-ms] DELETE intent error: ${err.message}`);
    sendJson(res, 500, { error: 'Internal server error' });
  });
}

/** PUT /intentSpecification/{id} — full replace spec with If-Match. */
function handlePutSpec(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (!body) {
      return sendJson(res, 400, { error: 'Request body is required' });
    }
    let bodyObj;
    try {
      bodyObj = JSON.parse(body);
    } catch (e) {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }

    const errorStatus = getErrorStatus(bodyObj);
    if (errorStatus) {
      return sendJson(res, errorStatus, { error: 'Semantic validation failed' });
    }

    const newETag = generateETag(bodyObj);
    store[id].body = bodyObj;
    store[id].etag = newETag;

    sendJson(
      res,
      200,
      { id, state: 'active', updatedAt: new Date().toISOString(), etag: newETag },
      { ETag: newETag }
    );
  });
}

/** DELETE /intentSpecification/draft/{id} — delete unused draft spec. */
function handleDeleteSpecDraft(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  // Consume request body (may exist if using X-HTTP-Method-Override with POST)
  req.on('data', () => {});
  req.on('end', () => {
    // Physically delete the draft
    delete store[id];

    res.writeHead(204, { 'Content-Type': 'application/json' });
    res.end();
  });
  req.on('error', (err) => {
    console.error(`[stub-ic-ms] DELETE spec draft error: ${err.message}`);
    sendJson(res, 500, { error: 'Internal server error' });
  });
}

/** DELETE /intentSpecification/{id} — retire active spec. */
function handleDeleteSpec(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  // Consume request body (may exist if using X-HTTP-Method-Override with POST)
  req.on('data', () => {});
  req.on('end', () => {
    // Mark as retired (not physically deleted)
    const retiredBody = Object.assign({}, store[id].body, { lifecycleStatus: 'Retired' });
    const newETag = generateETag(retiredBody);
    store[id].body = retiredBody;
    store[id].etag = newETag;

    res.writeHead(204, { 'Content-Type': 'application/json' });
    res.end();
  });
  req.on('error', (err) => {
    console.error(`[stub-ic-ms] DELETE spec error: ${err.message}`);
    sendJson(res, 500, { error: 'Internal server error' });
  });
}

function handleRequest(req, res) {
  const rawPath = req.url || '/';

  if (rawPath === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ok' });
  }

  // Request logging (helps diagnose dispatch wiring in integration tests)
  console.log(`[stub] ${req.method} ${rawPath} auth=${req.headers.authorization ? 'yes' : 'no'} if-match=${req.headers['if-match'] || '-'}`);

  // The dispatcher targets real TMF platform paths, e.g.
  // /intentManagement/v5/intent or /intentManagement/v5/intentSpecification
  // (optionally under /tmf-api). Strip that base-path prefix so routing below
  // can match the bare resource paths. Keep accepting the old intentDefinition
  // alias so historical diagnostics/tests do not break while iterating.
  const path = rawPath.replace(/^(\/tmf-api)?\/(intentManagement|intentDefinition)\/v\d+/, '');

  const slowReplyMatch = path.match(/^\/intent\/slow-reply-(\d{1,6})$/);
  if (slowReplyMatch && req.method === 'GET') return handleSlowReply(res, Number(slowReplyMatch[1]));
  const intentMatch = path.match(/^\/intent\/([a-f0-9-]+)$/);
  const intentReportListMatch = path.match(/^\/intent\/([a-f0-9-]+)\/intentReport$/);
  const intentReportGetMatch = path.match(/^\/intent\/([a-f0-9-]+)\/intentReport\/([a-zA-Z0-9-]+)$/);
  if (path === '/intent' && req.method === 'POST') return handleCreate(req, res, intentStore);
  if (path === '/intent' && req.method === 'GET') return handleList(req, res, intentStore);
  if (intentMatch && req.method === 'GET') return handleGet(req, res, intentStore, intentMatch[1]);
  if (intentMatch && req.method === 'PATCH') return handlePatch(req, res, intentStore, intentMatch[1]);
  if (intentMatch && req.method === 'PUT') return handlePut(req, res, intentStore, intentMatch[1]);
  if (intentMatch && req.method === 'DELETE') return handleDeleteIntent(req, res, intentStore, intentMatch[1]);
  if (intentReportListMatch && req.method === 'GET') return handleListReports(req, res, intentStore, intentReportListMatch[1]);
  if (intentReportGetMatch && req.method === 'GET') return handleGetReport(req, res, intentStore, intentReportGetMatch[1], intentReportGetMatch[2]);

  const specMatch = path.match(/^\/intentSpecification\/([a-f0-9-]+)$/);
  if (path === '/intentSpecification' && req.method === 'POST') return handleCreate(req, res, specStore);
  if (specMatch && req.method === 'GET') return handleGet(req, res, specStore, specMatch[1]);
  if (specMatch && req.method === 'PATCH') return handlePatch(req, res, specStore, specMatch[1]);
  if (specMatch && req.method === 'PUT') return handlePutSpec(req, res, specStore, specMatch[1]);
  if (specMatch && req.method === 'DELETE') return handleDeleteSpec(req, res, specStore, specMatch[1]);

  const specDraftMatch = path.match(/^\/intentSpecification\/draft\/([a-f0-9-]+)$/);
  if (specDraftMatch && req.method === 'GET') return handleGet(req, res, specStore, specDraftMatch[1]);
  if (specDraftMatch && req.method === 'PATCH') return handlePatch(req, res, specStore, specDraftMatch[1]);
  if (specDraftMatch && req.method === 'PUT') return handlePutSpec(req, res, specStore, specDraftMatch[1]);
  if (specDraftMatch && req.method === 'DELETE') return handleDeleteSpecDraft(req, res, specStore, specDraftMatch[1]);

  sendJson(res, 404, { error: 'Not found' });
}

const port = parseInt(process.env.PORT || '3000', 10);
const server = createServer(handleRequest);
server.listen(port, '0.0.0.0', () => {
  console.log(`Stub IC-MS server listening on port ${port}`);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  server.close(() => { console.log('Server closed'); process.exit(0); });
});
