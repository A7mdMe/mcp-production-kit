# MCP Production Kit — Cline / LLM Installation Guide

This guide provides explicit configuration instructions for automated coding agents (such as Cline, Claude Desktop, and Cursor) to build, configure, and run **mcp-production-kit**.

## Prerequisites
- Node.js >= 22.18.0
- npm >= 9.0.0

## Local Build & Run
```bash
npm ci
npm run build
node dist/index.js
```

## Cline MCP Configuration
Add to your Cline MCP settings (`cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "mcp-production-kit": {
      "command": "node",
      "args": ["<PATH_TO_CLONED_REPO>/dist/index.js"],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

## Docker Execution Setup
```bash
docker build -t mcp-production-kit .
```

```json
{
  "mcpServers": {
    "mcp-production-kit": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "mcp-production-kit:latest"],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

## Tools Provided
- `get_system_metrics`: Returns OS, CPU load and memory figures.
- `secure_http_fetch`: Sends an HTTP request and returns status, headers and body. Blocks private, loopback and metadata addresses.
- `agent_memory_store`: Namespaced in-memory key-value store (`set`, `get`, `delete`, `list`, `clear`) with optional expiry.
