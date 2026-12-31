# End-to-End Walkthrough: Hardening Database MCP Connectors for AI Agents

> **Context:** When building Model Context Protocol (MCP) servers that connect AI agents (Claude Desktop, Cursor, Cline, OpenWebUI, AutoGen, Eliza) to SQL databases (PostgreSQL, Supabase, Neon), standard tutorials recommend passing raw SQL directly to `pool.query(sql)`. In production, this introduces catastrophic risks: hallucinated mutations, SQL injection via indirect prompt injection, and context-window exhaustion.
>
> This walkthrough demonstrates the end-to-end implementation of an application-level query sanitization guardrail, its security boundaries, and the architectural differences between the open-source core and the commercial Pro Pack.

---

## 1. The Threat Model: Why Raw Database Tools Fail in Production

When an autonomous agent has access to a SQL tool, it faces three distinct failure modes:

1. **Indirect Prompt Injection & Hallucinated Mutations:**
   An agent summarizing customer feedback or scraping web pages encounters adversarial text:
   ```sql
   SELECT id, feedback FROM reviews; DROP TABLE reviews; --
   ```
   If the database connection has write privileges or shared service-role credentials, tables are instantly dropped.

2. **Common Table Expression (CTE) Mutation Attacks:**
   A naive regex might only check if a query begins with `SELECT`. Adversarial prompts can structure a data-modifying CTE:
   ```sql
   WITH deleted_accounts AS (
     DELETE FROM users WHERE active = false RETURNING id
   )
   SELECT count(*) FROM deleted_accounts;
   ```
   This query syntactically starts with `WITH`, passes a naive prefix check, but executes a destructive `DELETE`.

3. **Context Window Exhaustion:**
   An unconstrained query returning 500,000 rows causes the Node.js process to consume excessive memory or overflows the agent's context window.

---

## 2. Layered Defense Architecture

A robust database tool must combine **database least privilege** with **application-level inspection**:

```
+-------------------------------------------------------------+
|                 AI Agent (Claude / Cursor)                  |
+-------------------------------------------------------------+
                              |
                     tools/call "query_db"
                              |
+-------------------------------------------------------------+
|               MCP Server Application Layer                  |
|                                                             |
|  1. Comments ignored during inspection                      |
|  2. Literals and quoted names ignored during inspection     |
|  3. Multi-Statement Rejection (blocks semicolon stacking)   |
|  4. Strict Prefix Whitelist (SELECT or WITH only)           |
|  5. Mutation Keyword Check                                  |
|  6. Row Limit Clamping (e.g. maxRows = 100)                 |
|  7. Parameterized Value Binding ($1, $2...)                 |
+-------------------------------------------------------------+
                              |
                  Original Query, Unchanged
                              |
+-------------------------------------------------------------+
|                Database Server (PostgreSQL)                 |
|                                                             |
|  - Role: read_only_agent                                    |
|  - Permissions: GRANT SELECT ON ALL TABLES                  |
|  - Runtime: BEGIN TRANSACTION READ ONLY                     |
|  - statement_timeout = '5000' (5s kill-switch)              |
+-------------------------------------------------------------+
```

> **Security Note:** Application-level query inspection is an operational guardrail, not a full SQL AST compiler. It must always be paired with PostgreSQL least-privilege read-only roles (`GRANT SELECT`) and runtime read-only transaction enforcement (`BEGIN TRANSACTION READ ONLY` or `SET default_transaction_read_only = on`) to deterministically block side-effecting user-defined functions (UDFs) at the storage engine level.

---

## 3. Implementation Notes

Two mistakes are easy to make in this kind of check:

1. **Do not execute the text you cleaned for inspection.** Replacing string literals with `''` is useful for finding keywords, but `WHERE status = 'active'` then becomes `WHERE status = ''` and returns the wrong rows without an error. Inspect the cleaned copy; execute the original query.
2. **Do not strip comments with a regular expression.** `SELECT '--'; DROP TABLE users; --'` looks like one harmless statement once `--.*$` has been removed, but PostgreSQL sees two. The inspection has to follow PostgreSQL's own rules for `'...'`, `E'...'`, `$tag$...$tag$`, `"..."` and nested `/* */` comments, and refuse anything that is not closed.

Then let the database enforce the rest. This part works with any `pg` client:

```typescript
const client = await pool.connect();
try {
  await client.query('BEGIN TRANSACTION READ ONLY');
  await client.query('SET LOCAL statement_timeout = 5000');
  // A cursor accepts only a query, and lets the server stop after maxRows.
  await client.query(`DECLARE c NO SCROLL CURSOR FOR ${checkedSql}\n`, parameters);
  const { rows } = await client.query(`FETCH ${maxRows} FROM c`);
  return rows;
} finally {
  await client.query('ROLLBACK');
  client.release();
}
```

The Pro Pack ships both parts, tested against a real PostgreSQL engine, as `validateReadOnlyQuery()` and `executeReadOnlyQuery()` in `postgres_connector.ts`.

---
## 4. Test Results: Verified Attack Scenarios

The Pro Pack test suite covers these scenarios, among others:

| Test Scenario | Query Tested | Result | Enforced Guardrail |
| :--- | :--- | :---: | :--- |
| **Standard Analytical Query** | `SELECT id, name FROM users WHERE active = true` | **PASS** | Valid `SELECT` prefix |
| **Bound Parameter Query** | `SELECT * FROM orders WHERE user_id = $1` | **PASS** | Safe parameter placeholder |
| **Read-Only CTE Query** | `WITH t AS (SELECT count(*) as c FROM orders) SELECT * FROM t` | **PASS** | Valid `WITH` CTE prefix |
| **Literal Containing Keyword** | `SELECT * FROM audit_log WHERE action = 'DROP TABLE'` | **PASS** | String literal ignored during inspection |
| **Direct DELETE Statement** | `DELETE FROM users WHERE id = 1` | **BLOCKED** | Prefix must be `SELECT`/`WITH` |
| **Direct DROP Statement** | `DROP TABLE analytics_events` | **BLOCKED** | Prohibited keyword `DROP` |
| **Stacked SQL Injection** | `SELECT * FROM users; DROP TABLE users;` | **BLOCKED** | Multiple statement rejection |
| **CTE Mutation Attack** | `WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d` | **BLOCKED** | Prohibited keyword `DELETE` in token stream |
| **Comment Evasion Attack** | `/* comment */ DROP TABLE users` | **BLOCKED** | Comments ignored during inspection |
| **Privilege Escalation** | `GRANT ALL ON DATABASE prod TO public` | **BLOCKED** | Prohibited keyword `GRANT` |

---

## 5. Free Open-Source Core vs. Commercial Pro Pack

| Feature / Capability | Free Open-Source Core (MIT) | Commercial Pro Pack ($19) | Why It Matters |
| :--- | :---: | :---: | :--- |
| **Dual Transport (stdio + HTTP/SSE)** | Included | Included | Connect to desktop agents or remote HTTP servers |
| **Zero-Leak Stderr Logging** | Included | Included | Prevents process pipe corruption on stdio |
| **Diagnostic Metrics & Memory Store** | Included | Included | Built-in OS stats & namespaced KV state |
| **SSRF Web Fetch Guard** | Included | Included | Blocks private IPs & AWS metadata endpoints |
| **PostgreSQL / Supabase Connector** | - | **Included** (`postgres_connector.ts`) | Pre-tested read-only database query tool |
| **Query Sanitization Guardrails** | - | **Included** (CTE defense, keyword check, stacked-query check) | Blocks hallucinated or injected SQL mutations |
| **Cloudflare Workers Template** | - | **Included** (`cloudflare_worker.ts`) | Serverless edge MCP deployment over Streamable HTTP |
| **Production Docker Compose** | Standard Dockerfile | **Included** (`docker-compose.yml`) | Multi-stage non-root container with health probes |
| **Automated Tests** | Server, stdio, HTTP and fetch | **Included in the ZIP** | Run them with `npm test` |

---

## 6. Build vs. Buy: The Engineering Trade-off

- **Building from scratch:** Implementing stream-safe stdio handling, query inspection, an edge Worker, and unit/integration tests takes roughly 8 to 16 engineering hours (~$400–$1,000+ developer cost).
- **Using MCP Production Kit + Pro Pack:** The open-source core is free under the MIT License for general MCP server authoring. The Pro Pack ($19.00 USD one-time purchase on Whop) provides drop-in TypeScript modules, Docker configs, and edge worker templates with instant digital delivery.

**Resources:**
- **Repository:** [github.com/A7mdMe/mcp-production-kit](https://github.com/A7mdMe/mcp-production-kit)
- **Pro Pack Instant Checkout:** [whop.com/checkout/plan_eiKHeRpooY3yc](https://whop.com/checkout/plan_eiKHeRpooY3yc)
- **Discussion & Feedback:** Open a discussion on the GitHub repository or reply to the community threads.
