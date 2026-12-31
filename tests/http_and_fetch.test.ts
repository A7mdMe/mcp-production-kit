/**
 * http_and_fetch.test.ts
 *
 * Integration tests against real sockets:
 *   - the HTTP/SSE server as a separate process, driven by the official SDK client
 *   - secure_http_fetch against a local HTTP server
 */

import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { loadConfig } from '../dist/config.js';
import { isBlockedAddress } from '../dist/tools/networkGuard.js';
import { executeSecureFetch, type SecureFetchOverrides } from '../dist/tools/secureFetch.js';

const entryPoint = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/index.js');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err: unknown) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function startServer(env: Record<string, string> = {}): Promise<{ child: ChildProcess; port: number }> {
  const port = await freePort();
  const child = spawn(process.execPath, [entryPoint, '--transport=sse', `--port=${port}`], {
    env: { ...process.env, ...env },
    stdio: 'ignore'
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { child, port };
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  child.kill();
  throw new Error('Server did not start');
}

/** Sends bytes that a normal HTTP client would refuse to produce. */
function rawRequest(port: number, head: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${head}\r\nConnection: close\r\n\r\n`));
    let reply = '';
    socket.on('data', d => { reply += d; });
    socket.on('close', () => resolve(reply));
    socket.on('error', reject);
  });
}

async function connectSse(port: number): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`)));
  return client;
}

async function httpServerTests() {
  console.log('\n[Module: HTTP/SSE Server]');
  const { child, port } = await startServer();
  try {
    await test('Serves several SSE clients at the same time', async () => {
      const clients = [await connectSse(port), await connectSse(port), await connectSse(port)];
      for (const client of clients) assert.strictEqual((await client.listTools()).tools.length, 3);
      await clients[1].close();
      assert.strictEqual((await clients[0].listTools()).tools.length, 3);
      assert.strictEqual((await clients[2].listTools()).tools.length, 3);
      await clients[0].close();
      await clients[2].close();
    });

    await test('Answers 400 to a request target that is not a URL and keeps running', async () => {
      assert.match(await rawRequest(port, 'GET // HTTP/1.1\r\nHost: x'), /^HTTP\/1\.1 400/);
      assert.match(await rawRequest(port, 'GET /health HTTP/1.1\r\nHost: a b'), /^HTTP\/1\.1 200/);
      assert.strictEqual(child.exitCode, null);
      assert.ok((await fetch(`http://127.0.0.1:${port}/health`)).ok);
    });

    await test('Releases the session when a client disconnects', async () => {
      const client = await connectSse(port);
      await client.close();
      let active = -1;
      for (let i = 0; i < 40 && active !== 0; i++) {
        active = (await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { activeSessions: number }).activeSessions;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.strictEqual(active, 0);
    });
  } finally {
    child.kill();
  }

  const secured = await startServer({ AUTH_TOKEN: 'unit-test-value' });
  try {
    await test('Requires the bearer token on /sse and /messages when AUTH_TOKEN is set', async () => {
      const base = `http://127.0.0.1:${secured.port}`;
      assert.strictEqual((await fetch(`${base}/sse`)).status, 401);
      assert.strictEqual((await fetch(`${base}/messages?sessionId=x`, { method: 'POST' })).status, 401);
      assert.strictEqual(
        (await fetch(`${base}/messages?sessionId=x`, { method: 'POST', headers: { authorization: 'Bearer unit-test-value' } })).status,
        400
      );
      assert.match(await rawRequest(secured.port, 'GET // HTTP/1.1\r\nHost: x'), /^HTTP\/1\.1 400/);
      assert.strictEqual(secured.child.exitCode, null);
    });
  } finally {
    secured.child.kill();
  }
}

async function secureFetchTests() {
  console.log('\n[Module: Secure Fetch over real sockets]');

  const seen: Array<{ url: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  let sentChunks = 0;
  const target = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url!, method: req.method!, headers: req.headers, body });
    switch (req.url) {
      case '/to-private': return void res.writeHead(302, { location: 'http://127.0.0.1:1/secret' }).end();
      case '/to-file': return void res.writeHead(302, { location: 'file:///etc/passwd' }).end();
      case '/to-other': return void res.writeHead(302, { location: `http://other.test:${port}/ok` }).end();
      case '/loop': return void res.writeHead(302, { location: '/loop' }).end();
      case '/gzip': return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync('zipped'));
      case '/bomb': return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(20_000_000)));
      case '/drip': {
        res.writeHead(200);
        const timer = setInterval(() => res.write('.'), 50);
        return void res.on('close', () => clearInterval(timer));
      }
      case '/big': {
        res.writeHead(200);
        const chunk = Buffer.alloc(64 * 1024, 97);
        const push = () => {
          while (sentChunks < 1600 && !res.destroyed) {
            sentChunks++;
            if (!res.write(chunk)) return void res.once('drain', push);
          }
          res.end();
        };
        return push();
      }
      default: res.end('hello');
    }
  });
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
  const port = (target.address() as net.AddressInfo).port;

  // Names under .test stand for public hosts; they lead to the local server.
  const overrides: SecureFetchOverrides = {
    resolver: async () => [{ address: '127.0.0.1', family: 4 }],
    isBlockedAddress: () => false
  };
  const config = loadConfig({ REQUEST_TIMEOUT_MS: '3000' });
  const get = async (route: string, extra = {}, cfg = config) => {
    const res = await executeSecureFetch({ url: `http://public.test:${port}${route}`, method: 'GET', ...extra }, cfg, overrides);
    return JSON.parse(res.content[0].text) as { status: number; body: string };
  };

  await test('Returns a normal response, including a compressed one', async () => {
    assert.deepStrictEqual([(await get('/ok')).status, (await get('/ok')).body], [200, 'hello']);
    assert.strictEqual((await get('/gzip')).body, 'zipped');
  });

  await test('Sends POST bodies', async () => {
    await get('/post', { method: 'POST', body: 'päyload' });
    assert.strictEqual(seen.at(-1)!.body, 'päyload');
  });

  for (const host of ['[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fd00::1]', '[fe80::1]', '[64:ff9b::7f00:1]', 'localhost.',
    'api.localhost', '2130706433', '0x7f000001', '0177.0.0.1', '127.1', '100.64.0.1', '0.0.0.0']) {
    await test(`Blocks http://${host}/`, () => assert.rejects(
      executeSecureFetch({ url: `http://${host}:${port}/`, method: 'GET' }, config),
      /Access to private host or link-local address/
    ));
  }

  await test('Blocks a public name that resolves to a private address', async () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1']) {
      await assert.rejects(
        executeSecureFetch({ url: `http://public.test:${port}/`, method: 'GET' }, config, {
          resolver: async () => [{ address: '8.8.8.8', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }]
        }),
        /Access to private host/
      );
    }
  });

  await test('Resolves once and connects to the checked address (DNS rebinding)', async () => {
    let calls = 0;
    await executeSecureFetch({ url: `http://public.test:${port}/ok`, method: 'GET' }, config, {
      isBlockedAddress: () => false,
      resolver: async () => { calls++; return [{ address: '127.0.0.1', family: 4 }]; }
    });
    assert.strictEqual(calls, 1);
  });

  await test('Checks every redirect target', async () => {
    // The first hop is allowed so that the request reaches the local server; the real check applies after it.
    let firstHop = true;
    await assert.rejects(
      executeSecureFetch({ url: `http://public.test:${port}/to-private`, method: 'GET' }, config, {
        resolver: overrides.resolver,
        isBlockedAddress: address => {
          if (!firstHop) return isBlockedAddress(address);
          return (firstHop = false);
        }
      }),
      /Access to private host/
    );
    await assert.rejects(get('/to-file'), /Disallowed protocol 'file:'/);
    await assert.rejects(get('/to-other', {}, loadConfig({ ALLOWED_DOMAINS: 'public.test' })), /not in the allowed domains/);
    await assert.rejects(get('/loop'), /Too many redirects/);
  });

  await test('Drops credentials on a redirect to another origin', async () => {
    await get('/to-other', { headers: { Authorization: 'Bearer x', Cookie: 'a=b', 'X-Keep': '1' } });
    const last = seen.at(-1)!;
    assert.strictEqual(last.headers.host, `other.test:${port}`);
    assert.deepStrictEqual([last.headers.authorization, last.headers.cookie, last.headers['x-keep']], [undefined, undefined, '1']);
  });

  await test('Ignores a caller-supplied Host header', async () => {
    await get('/ok', { headers: { Host: 'internal' } });
    assert.strictEqual(seen.at(-1)!.headers.host, `public.test:${port}`);
  });

  await test('Applies the time limit to the body, not only the headers', async () => {
    const started = Date.now();
    await assert.rejects(get('/drip', {}, loadConfig({ REQUEST_TIMEOUT_MS: '500' })), /time limit/);
    assert.ok(Date.now() - started < 2000);
  });

  await test('Stops reading once the size limit is passed', async () => {
    await assert.rejects(get('/big'), /Payload Too Large/);
    assert.ok(sentChunks < 800, `server sent ${sentChunks} chunks of 64 KB`);
    await assert.rejects(get('/bomb'), /Payload Too Large/);
  });

  target.closeAllConnections();
  target.close();
}

await httpServerTests();
await secureFetchTests();

console.log(`\nHTTP and Fetch Test Results: ${passed} Passed, ${failed} Failed\n`);
process.exit(failed > 0 ? 1 : 0);
