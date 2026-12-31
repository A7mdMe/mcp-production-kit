import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { z } from 'zod';
import { ServerConfig } from '../config.js';
import { HostResolver, ResolvedAddress, normalizeHostname, resolvePublicHost } from './networkGuard.js';

export const SecureFetchInputSchema = z.object({
  url: z.string().url().describe('The HTTP/HTTPS URL to fetch'),
  method: z.enum(['GET', 'POST', 'HEAD']).default('GET').describe('HTTP request method'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional request headers'),
  body: z.string().optional().describe('Optional payload for POST requests')
});

export type SecureFetchInput = z.infer<typeof SecureFetchInputSchema>;

/** Replaceable network pieces, used by the tests to reach a local server. */
export interface SecureFetchOverrides {
  resolver?: HostResolver;
  isBlockedAddress?: (address: string) => boolean;
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Set by the transport itself; letting a caller choose them allows request smuggling.
const TRANSPORT_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'upgrade', 'te', 'trailer', 'expect'
]);
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

class PolicyError extends Error {}

function assertAllowedUrl(url: URL, config: ServerConfig) {
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new PolicyError(`[Security Violation] Disallowed protocol '${url.protocol}'. Only HTTP and HTTPS are permitted.`);
  }
  if (config.ALLOWED_DOMAINS !== '*') {
    const allowed = config.ALLOWED_DOMAINS.split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
    const host = normalizeHostname(url.hostname);
    if (!allowed.some(d => host === d || host.endsWith(`.${d}`))) {
      throw new PolicyError(`[Security Violation] Host '${url.hostname}' is not in the allowed domains whitelist.`);
    }
  }
}

function sendRequest(
  url: URL,
  addresses: ResolvedAddress[],
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  // The socket may only use the addresses that were checked.
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, { method, headers, lookup, signal, agent: false }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

function decode(response: http.IncomingMessage): Readable {
  const encoding = (response.headers['content-encoding'] || 'identity').trim().toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip()
    : encoding === 'deflate' ? zlib.createInflate()
    : encoding === 'br' ? zlib.createBrotliDecompress()
    : null;
  if (!decoder) return response;
  response.on('error', err => decoder.destroy(err));
  return response.pipe(decoder);
}

/** Reads the body and stops at the limit, so an oversized reply is never buffered whole. */
async function readLimited(response: http.IncomingMessage, maxBytes: number, limitKb: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of decode(response)) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      throw new Error(`[Payload Too Large] Response body exceeds maximum limit of ${limitKb} KB.`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)])
  );
}

export async function executeSecureFetch(
  input: SecureFetchInput,
  config: ServerConfig,
  overrides: SecureFetchOverrides = {}
) {
  // One deadline covers DNS, every redirect and the whole body.
  const controller = new AbortController();
  const timeoutError = new Error(`Request exceeded the ${config.REQUEST_TIMEOUT_MS} ms time limit.`);
  let onTimeout!: (err: Error) => void;
  const deadline = new Promise<never>((_, reject) => { onTimeout = reject; });
  const timer = setTimeout(() => {
    onTimeout(timeoutError);
    controller.abort();
  }, config.REQUEST_TIMEOUT_MS);

  try {
    return await Promise.race([runFetch(input, config, overrides, controller.signal), deadline]);
  } catch (err: unknown) {
    if (err instanceof PolicyError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('[Security Violation]')) throw err;
    throw new Error(`[Fetch Error] Request failed: ${message}`);
  } finally {
    clearTimeout(timer);
    controller.abort(); // Releases the socket on every early exit
  }
}

async function runFetch(
  input: SecureFetchInput,
  config: ServerConfig,
  overrides: SecureFetchOverrides,
  signal: AbortSignal
) {
  const maxBytes = config.MAX_FETCH_SIZE_KB * 1024;
  let url = new URL(input.url);
  let method: string = input.method;
  let body = method === 'POST' ? input.body : undefined;
  let headers: Record<string, string> = {
    'user-agent': `${config.SERVER_NAME}/${config.SERVER_VERSION} (Model Context Protocol)`,
    accept: '*/*'
  };
  for (const [name, value] of Object.entries(input.headers || {})) {
    if (!TRANSPORT_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
  }
  if (body !== undefined && !headers['content-type']) headers['content-type'] = 'text/plain;charset=UTF-8';

  for (let redirects = 0; ; redirects++) {
    // Every hop is checked again: a public host may redirect to a private one.
    assertAllowedUrl(url, config);
    const addresses = await resolvePublicHost(url.hostname, overrides.resolver, overrides.isBlockedAddress);
    signal.throwIfAborted();

    const requestHeaders: Record<string, string> = { ...headers, 'accept-encoding': 'identity' };
    if (body !== undefined) requestHeaders['content-length'] = String(Buffer.byteLength(body));
    const response = await sendRequest(url, addresses, method, requestHeaders, body, signal);
    const status = response.statusCode || 0;

    if (REDIRECT_STATUSES.has(status) && response.headers.location) {
      response.destroy();
      if (redirects >= MAX_REDIRECTS) throw new Error(`Too many redirects (limit ${MAX_REDIRECTS}).`);
      const next = new URL(response.headers.location, url);
      if (next.origin !== url.origin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !CREDENTIAL_HEADERS.has(k)));
      }
      if (method === 'POST' && (status === 301 || status === 302 || status === 303)) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      url = next;
      continue;
    }

    const declared = Number(response.headers['content-length']);
    if (method !== 'HEAD' && declared > maxBytes) {
      throw new Error(`[Payload Too Large] Content-Length (${declared} bytes) exceeds maximum limit of ${maxBytes} bytes.`);
    }

    const result = {
      status,
      statusText: response.statusMessage || '',
      headers: flattenHeaders(response.headers),
      body: method === 'HEAD' ? '' : await readLimited(response, maxBytes, config.MAX_FETCH_SIZE_KB)
    };

    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  }
}
