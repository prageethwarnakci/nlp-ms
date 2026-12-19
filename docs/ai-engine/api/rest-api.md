# REST API Gateway

**Complete guide for accessing nlp-ms functionality via standard HTTP REST endpoints.**

## Overview

The REST API Gateway provides HTTP access to all nlp-ms capabilities without requiring MCP protocol implementation. Perfect for:

- **DevOps Engineers**: Integrate tools into automation scripts and CI/CD pipelines
- **Platform Teams**: Add AI-powered Kubernetes assistance to existing HTTP-based infrastructure  
- **QA/Testing Teams**: Create comprehensive integration tests with simple HTTP calls
- **Kubernetes Controller Developers**: Access AI tools via familiar REST patterns

### What it provides:
- **Dedicated Tool Endpoints**: Each tool has its own REST route (e.g. `GET /api/v1/version`, `POST /api/v1/nlp/resolutions`, `POST /api/v1/knowledge`) — there is no generic catch-all endpoint
- **Auto-Generated Documentation**: OpenAPI 3.0 specification with interactive documentation
- **Zero Maintenance**: Automatically stays current when new tools are added
- **Standard HTTP**: JSON request/response with proper status codes
- **Tool Discovery**: Searchable catalog of available tools and capabilities

## Setup

The REST API is automatically available when you deploy nlp-ms. **No special configuration is needed** - the same server provides MCP protocol, CLI, and REST API access simultaneously.

**🎯 Follow the [Deployment Guide](../setup/deployment.md) to deploy the server.**

The Kubernetes deployment automatically provides:
- ✅ **REST API endpoints** on the configured ingress URL  
- ✅ **MCP protocol access** for AI development tools
- ✅ **All dependencies** including Qdrant vector database
- ✅ **Both protocols simultaneously** with no conflicts

## Quick Start

### 1. Discover Available Tools

```bash
curl -s http://localhost:3456/api/v1/tools | jq '.data.tools[] | {name, description, category}'
```

**Response**: List of 5 available tools with descriptions:
```json
[
  {
    "name": "version",
    "description": "Get comprehensive system health and diagnostics",
    "category": "System"
  },
  {
    "name": "resolveIntent",
    "description": "Convert natural language intent instructions into structured POST /intentManagement/v5/intent request bodies, resolving entities and defaults from the knowledge base.",
    "category": "Intent"
  },
  {
    "name": "dispatchIntent",
    "description": "Execute a classified operation (from resolveIntent) against IC-MS/ID-MS, routed by safety class.",
    "category": "Intent"
  },
  {
    "name": "manageKnowledge",
    "description": "Manage the knowledge base: ingest documents, search with natural language, or delete chunks.",
    "category": "Knowledge"
  },
  {
    "name": "askQueries",
    "description": "Ask a question and receive an AI-synthesized answer from the intent domain knowledge base.",
    "category": "Knowledge"
  }
]
```

### 2. Get System Status

```bash
curl -s http://localhost:3456/api/v1/version
```

**Response**: Comprehensive system status (truncated):
```json
{
  "success": true,
  "data": {
    "result": {
      "status": "success",
      "system": {
        "version": {
          "version": "1.0.0",
          "nodeVersion": "v23.11.0",
          "platform": "darwin"
        },
        "vectorDB": {
          "connected": true,
          "collections": {
            "patterns": {"exists": true, "documentsCount": 3},
            "policies": {"exists": true, "documentsCount": 3},
            "capabilities": {"exists": true, "documentsCount": 157}
          }
        },
        "kubernetes": {
          "connected": true,
          "context": "kind-kind"
        }
      }
    }
  }
}
```

### 3. Access Interactive API Documentation

```bash
# Get OpenAPI specification
curl -s http://localhost:3456/api/v1/openapi | jq '.info'
```

**Response**: OpenAPI 3.0 specification with all tool schemas:
```json
{
  "title": "nlp-ms REST API",
  "description": "REST API gateway for nlp-ms MCP tools - provides HTTP access to natural-language intent resolution, dispatch, and the knowledge base",
  "version": "1.0.0",
  "contact": {
    "name": "nlp-ms maintainers",
    "url": "https://git.example.com/example/nlp-ms",
    "email": "maintainers@example.com"
  },
  "license": {
    "name": "MIT",
    "url": "https://git.example.com/example/nlp-ms/-/blob/main/LICENSE"
  }
}
```

## API Reference

### Base URL and Versioning

**Base URL**: `http://localhost:3456/api/v1`

All endpoints use `/api/v1/` prefix for versioning. Future API changes will use new version paths (`/api/v2/`) maintaining backward compatibility.

### Core Endpoints

#### Tool Discovery
```http
GET /api/v1/tools
```

**Query Parameters**:
- `category` - Filter by tool category (e.g., "Intent", "System", "Knowledge")
- `tag` - Filter by a single tag (e.g., "intent", "search", "diagnostics")
- `search` - Search tool names and descriptions

**Examples**:
```bash
# Get all Intent-category tools
curl "http://localhost:3456/api/v1/tools?category=Intent"

# Find search-related tools
curl "http://localhost:3456/api/v1/tools?tag=search"

# Search for intent-resolution tools
curl "http://localhost:3456/api/v1/tools?search=intent"
```

#### Tool Execution
Every tool has its own dedicated REST route (see the OpenAPI spec at `/api/v1/openapi`
for the full list and per-route request/response schemas) — for example:
```http
GET  /api/v1/version
POST /api/v1/nlp/resolutions
POST /api/v1/nlp/dispatches
POST/PUT/GET/DELETE /api/v1/knowledge
```

**Request Body**: Tool-specific parameters (see OpenAPI spec for schemas)
**Response**: Standardized JSON response with tool results

#### OpenAPI Documentation
```http
GET /api/v1/openapi
```

Returns complete OpenAPI 3.0 specification with:
- All tool endpoints and schemas
- Parameter descriptions and validation rules
- Response formats and error codes
- Interactive documentation support

### Response Format

All REST API responses follow this standard format:

```json
{
  "success": boolean,
  "data": {
    "result": any,           // Tool execution result
    "tool": string,          // Tool name
    "executionTime": number  // Execution time in milliseconds
  },
  "error": {                 // Only present if success: false
    "code": string,
    "message": string,
    "details": any
  },
  "meta": {
    "timestamp": string,     // ISO 8601 timestamp
    "requestId": string,     // Unique request identifier
    "version": string        // API version
  }
}
```

### HTTP Status Codes

- **200 OK**: Successful tool execution
- **400 Bad Request**: Invalid request parameters or missing required fields
- **404 Not Found**: Endpoint does not exist
- **405 Method Not Allowed**: Invalid HTTP method for that endpoint
- **500 Internal Server Error**: Tool execution failure or server error

## Tool Discovery and Filtering

Instead of listing all tools statically, use the API to discover available tools dynamically:

### Discover All Tools
```bash
curl http://your-ingress-url/api/v1/tools | jq '.data.tools[] | {name, description, category}'
```

### Filter by Category
```bash
# Get all Intent-category tools
curl "http://your-ingress-url/api/v1/tools?category=Intent"

# Available categories: System, Intent, Knowledge
```

### Filter by Tags
```bash
# Find intent-resolution tools
curl "http://your-ingress-url/api/v1/tools?tags=intent"

# Find knowledge-base tools
curl "http://your-ingress-url/api/v1/tools?tags=knowledge"
```

### Search Tools
```bash
# Search for specific functionality
curl "http://your-ingress-url/api/v1/tools?search=intent"
curl "http://your-ingress-url/api/v1/tools?search=knowledge"
```

### Get Complete Tool Documentation
For detailed parameter schemas and usage instructions:
```bash
# Get OpenAPI specification with all tool schemas
curl http://your-ingress-url/api/v1/openapi | jq '.paths'
```

## Workflows and Use Cases

The REST API provides the same workflows as MCP and CLI. The only difference is using HTTP POST requests.

**For complete workflow patterns and use cases, see the tool-specific guides:**
- **Knowledge Base**: [Knowledge Base Guide](../tools/knowledge-base.md)
- **System Status**: [System Status Guide](../tools/version.md)

**Example: REST API call**
```bash
# REST API:
curl -X POST http://your-ingress-url/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -d '{"intent": "deploy PostgreSQL database"}'
```

The business logic, parameters, responses, and multi-step workflows are identical across all access methods.
