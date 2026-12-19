/**
 * Stub ID-MS / Intent Definition MS Server for M3 Write-Flow Integration Tests
 *
 * Minimal HTTP mock that responds like ID-MS for:
 * - Create spec operations (POST /intentSpecification)
 * - Conditional spec updates (GET for ETag, PATCH with If-Match)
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
const specStore = {};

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

/** POST /intentSpecification — create a new spec. */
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

    sendJson(res, 201, { id, state: 'draft', createdAt: new Date().toISOString() }, { ETag: etag });
  });
}

/** GET /intentSpecification — list all specs. */
function handleList(req, res, store) {
  const specs = Object.values(store).map(s => ({ id: s.id, state: 'draft', createdAt: new Date(s.createdAt).toISOString() }));
  sendJson(res, 200, { specs });
}

/** GET /intentSpecification/{id} — fetch a resource and its ETag. */
function handleGet(req, res, store, id) {
  if (!store[id]) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  const resource = store[id];
  sendJson(res, 200, resource.body, { ETag: resource.etag });
}

/** PATCH /intentSpecification/draft/{id} — conditional update with If-Match. */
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

    // PATCH activation per id_ms_specification.md §11.1: the real ID-MS
    // contract keys the DRAFT->ACTIVE transition off `lifecycleStatus:
    // "ACTIVE"` in a JSON Merge Patch body, not a `submit` flag (that
    // convention belongs to IC-MS's Intent admission, stub-ic-ms-server.js
    // — this stub previously copied it by mistake).
    sendJson(
      res,
      200,
      { id, state: bodyObj && bodyObj.lifecycleStatus === 'ACTIVE' ? 'active' : 'draft', updatedAt: new Date().toISOString() },
      { ETag: newETag }
    );
  });
}

/** PUT /intentSpecification/draft/{draftId} — full replace with If-Match. */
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
      { id, state: bodyObj && bodyObj.submit === true ? 'admitted' : 'draft', updatedAt: new Date().toISOString() },
      { ETag: newETag }
    );
  });
}

/** DELETE /intentSpecification/draft/{draftId} — delete unused DRAFT spec candidate. */
function handleDeleteDraft(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 409, { error: 'Conflict: Spec not found or already deleted' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  // Consume request body (may exist if using X-HTTP-Method-Override with POST)
  req.on('data', () => {});
  req.on('end', () => {
    // Delete the resource
    delete store[id];

    // 204 No Content — no response body
    res.writeHead(204, { 'Content-Type': 'application/json' });
    res.end();
  });
  req.on('error', (err) => {
    console.error(`[stub-id-ms] DELETE draft error: ${err.message}`);
    sendJson(res, 500, { error: 'Internal server error' });
  });
}

/** DELETE /intentSpecification/{id} — retire ACTIVE spec. */
function handleDeleteSpec(req, res, store, id) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) {
    return sendJson(res, 428, { error: 'Precondition Required: If-Match header is required' });
  }
  if (!store[id]) {
    return sendJson(res, 409, { error: 'Conflict: Spec not found' });
  }
  if (ifMatch !== store[id].etag) {
    return sendJson(res, 412, { error: 'Precondition Failed: ETag mismatch (resource was modified)' });
  }

  // Consume request body (may exist if using X-HTTP-Method-Override with POST)
  req.on('data', () => {});
  req.on('end', () => {
    // Check if status is ACTIVE (only ACTIVE specs can be retired)
    const currentStatus = store[id].body && store[id].body.lifecycleStatus;
    if (currentStatus === 'RETIRED') {
      return sendJson(res, 409, { error: 'Conflict: Spec is already RETIRED' });
    }

    // Mark as retired
    const retiredBody = Object.assign({}, store[id].body, { lifecycleStatus: 'RETIRED' });
    const newETag = generateETag(retiredBody);
    store[id].body = retiredBody;
    store[id].etag = newETag;

    // 204 No Content — no response body
    res.writeHead(204, { 'Content-Type': 'application/json' });
    res.end();
  });
  req.on('error', (err) => {
    console.error(`[stub-id-ms] DELETE spec error: ${err.message}`);
    sendJson(res, 500, { error: 'Internal server error' });
  });
}

function handleRequest(req, res) {
  const rawPath = req.url || '/';

  if (rawPath === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ok' });
  }

  // Support X-HTTP-Method-Override for browsers/clients that don't support PATCH/DELETE
  const method = req.headers['x-http-method-override'] || req.method;

  // Request logging (helps diagnose dispatch wiring in integration tests)
  console.log(`[stub-id-ms] ${method} ${rawPath} (actual: ${req.method}) auth=${req.headers.authorization ? 'yes' : 'no'} if-match=${req.headers['if-match'] || '-'}`);

  // The dispatcher targets real TMF platform paths, e.g.
  // /intentManagement/v5/intentSpecification
  // (optionally under /tmf-api). Strip that base-path prefix so routing below
  // can match the bare resource paths.
  const path = rawPath.replace(/^(\/tmf-api)?\/(intentManagement|intentDefinition)\/v\d+/, '');

  // POST /intentSpecification — create spec
  if (path === '/intentSpecification' && method === 'POST') return handleCreate(req, res, specStore);

  // GET /intentSpecification — list specs
  if (path === '/intentSpecification' && method === 'GET') return handleList(req, res, specStore);

  // GET /intentSpecification/{id} — get spec by id
  const specMatch = path.match(/^\/intentSpecification\/([a-f0-9-]+)$/);
  if (specMatch && method === 'GET') return handleGet(req, res, specStore, specMatch[1]);
  if (specMatch && method === 'DELETE') return handleDeleteSpec(req, res, specStore, specMatch[1]);

  // GET /intentSpecification/draft/{draftId} — get draft by draftId
  const specDraftMatch = path.match(/^\/intentSpecification\/draft\/([a-f0-9-]+)$/);
  if (specDraftMatch && method === 'GET') return handleGet(req, res, specStore, specDraftMatch[1]);

  // PATCH /intentSpecification/draft/{draftId} — update draft (supports X-HTTP-Method-Override)
  if (specDraftMatch && method === 'PATCH') return handlePatch(req, res, specStore, specDraftMatch[1]);

  // PUT /intentSpecification/draft/{draftId} — full replace draft (supports X-HTTP-Method-Override)
  if (specDraftMatch && method === 'PUT') return handlePut(req, res, specStore, specDraftMatch[1]);

  // DELETE /intentSpecification/draft/{draftId} — delete draft (supports X-HTTP-Method-Override)
  if (specDraftMatch && method === 'DELETE') return handleDeleteDraft(req, res, specStore, specDraftMatch[1]);

  sendJson(res, 404, { error: 'Not found' });
}

const port = parseInt(process.env.ID_MS_SERVER_PORT || '3001', 10);
const server = createServer(handleRequest);
server.listen(port, '0.0.0.0', () => {
  console.log(`Stub ID-MS server listening on port ${port}`);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  server.close(() => { console.log('Server closed'); process.exit(0); });
});
