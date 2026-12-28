import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';

export const MAX_WEBHOOK_PAYLOAD_BYTES = 256 * 1024; // 256 KiB (MCP Events spec cap)
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
export const MAX_WEBHOOK_RESPONSE_BYTES = 32 * 1024;

export type WebhookTransportErrorReason =
  | 'invalid_url'
  | 'ssrf_blocked'
  | 'redirect_blocked'
  | 'payload_too_large'
  | 'timeout'
  | 'dns_error'
  | 'network_error'
  | 'proxy_error';

export class WebhookTransportError extends Error {
  readonly reason: WebhookTransportErrorReason;
  readonly statusCode?: number;

  constructor(reason: WebhookTransportErrorReason, message: string, statusCode?: number) {
    super(message);
    this.name = 'WebhookTransportError';
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

export interface DnsAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddress[]>;

export interface SafeHttpsPostRequest {
  url: string;
  body: Buffer;
  headers: Record<string, string>;
  timeoutMs?: number;
  lookupFn?: DnsLookupFn;
  /**
   * Optional outbound HTTP(S) proxy URL for tests or callers.
   * When omitted, reads MCP_EVENTS_HTTPS_PROXY, then HTTPS_PROXY.
   * Empty string forces a direct connection.
   */
  proxyUrl?: string;
}

export interface SafeHttpsPostResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type SafeHttpsPostFn = (req: SafeHttpsPostRequest) => Promise<SafeHttpsPostResponse>;

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function ipv4InCidr(ipNum: number, network: string, prefixLen: number): boolean {
  const netNum = parseIpv4ToUint32(network);
  if (netNum === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8],       // "This" network / unspecified
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // RFC 6598 CGNAT / shared address space
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local / cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.88.99.0', 24],  // 6to4 relay anycast
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4]      // Reserved / broadcast
];

function isPublicIpv4(ip: string): boolean {
  const num = parseIpv4ToUint32(ip);
  if (num === null) return false;
  for (const [network, prefix] of BLOCKED_IPV4_CIDRS) {
    if (ipv4InCidr(num, network, prefix)) return false;
  }
  return true;
}

function expandIpv6Groups(raw: string): number[] | null {
  const noZone = raw.split('%')[0].toLowerCase();
  if (!noZone) return null;

  let working = noZone;
  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(v4Part);
    if (v4Num === null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6(ip: string): boolean {
  const groups = expandIpv6Groups(ip);
  if (!groups) return false;

  // Unspecified ::
  if (groups.every((g) => g === 0)) return false;
  // Loopback ::1
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false;

  // IPv4-mapped ::ffff:0:0/96 -> unmap and validate as IPv4
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isPublicIpv4(v4);
  }

  // IPv4-translated / NAT64 well-known prefix 64:ff9b::/96 -> unmap and validate as IPv4
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isPublicIpv4(v4);
  }

  // ULA fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return false;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return false;
  // 2001::/23 (IETF protocol assignments, Teredo, etc.)
  if (groups[0] === 0x2001 && (groups[1] & 0xfe00) === 0x0000) return false;
  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  // 6to4 2002::/16
  if (groups[0] === 0x2002) return false;
  // Documentation 3fff::/20
  if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0x0000) return false;

  // Must be within global unicast 2000::/3
  return (groups[0] & 0xe000) === 0x2000;
}

/**
 * Strictly validates that an IPv4 or IPv6 address is globally routable public unicast.
 */
export function isPublicIpAddress(ip: string): boolean {
  const cleaned = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(cleaned);
  if (version === 4) return isPublicIpv4(cleaned);
  if (version === 6) return isPublicIpv6(cleaned);
  return false;
}

export function validateCallbackUrl(
  raw: unknown
): { ok: true; url: URL } | { ok: false; reason: WebhookTransportErrorReason; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL is required' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 2048) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL exceeds 2048 characters' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL is not a valid URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL must use https://' };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL is missing hostname' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL must not contain embedded credentials' };
  }
  if (parsed.hash) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL must not contain a fragment' };
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost') || bareHost.endsWith('.internal')) {
    return { ok: false, reason: 'ssrf_blocked', error: 'Callback URL hostname is not public' };
  }
  if (net.isIP(bareHost) && !isPublicIpAddress(bareHost)) {
    return { ok: false, reason: 'ssrf_blocked', error: 'Callback URL IP address is not public' };
  }

  return { ok: true, url: parsed };
}

/**
 * Validates a Standard Webhooks signing secret: must start with "whsec_" and base64-decode to 24..64 bytes.
 */
export function validateSigningSecret(
  raw: unknown
): { ok: true; secret: string; keyBytes: Buffer } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.startsWith('whsec_')) {
    return { ok: false, error: 'Signing secret must start with whsec_' };
  }
  const b64 = raw.slice(6);
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    return { ok: false, error: 'Signing secret must be valid base64 after whsec_' };
  }
  const keyBytes = Buffer.from(b64, 'base64');
  if (keyBytes.byteLength < 24 || keyBytes.byteLength > 64) {
    return { ok: false, error: 'Signing secret decoded length must be between 24 and 64 bytes' };
  }
  return { ok: true, secret: raw, keyBytes };
}

/**
 * Signs a payload per Standard Webhooks v1 specification:
 * signature = "v1," + base64(HMAC-SHA256(key, webhookId + "." + timestampSec + "." + rawBody))
 * Supports multiple space-separated signatures for secret rotation windows.
 */
export function signStandardWebhook(params: {
  webhookId: string;
  timestampSec: number;
  rawBody: Buffer | string;
  secrets: string[];
}): string {
  const { webhookId, timestampSec, secrets } = params;
  if (!webhookId) throw new Error('webhookId is required');
  if (!Number.isInteger(timestampSec) || timestampSec <= 0) {
    throw new Error('timestampSec must be a positive integer');
  }
  if (!secrets.length) throw new Error('At least one signing secret is required');

  const bodyBuf = Buffer.isBuffer(params.rawBody)
    ? params.rawBody
    : Buffer.from(params.rawBody, 'utf8');
  const prefixBuf = Buffer.from(`${webhookId}.${timestampSec}.`, 'utf8');
  const signedBuf = Buffer.concat([prefixBuf, bodyBuf]);

  const sigs: string[] = [];
  for (const secret of secrets) {
    const rawB64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
    const key = Buffer.from(rawB64, 'base64');
    if (key.byteLength === 0) throw new Error('Empty signing key');
    const digest = createHmac('sha256', key).update(signedBuf).digest('base64');
    sigs.push(`v1,${digest}`);
  }
  return sigs.join(' ');
}

/**
 * Verifies a Standard Webhooks signature header against a secret and exact raw body bytes.
 */
export function verifyStandardWebhookSignature(params: {
  webhookId: string;
  timestampSec: number;
  rawBody: Buffer | string;
  signatureHeader: string;
  secret: string;
}): boolean {
  const expected = signStandardWebhook({
    webhookId: params.webhookId,
    timestampSec: params.timestampSec,
    rawBody: params.rawBody,
    secrets: [params.secret]
  });
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidates = String(params.signatureHeader || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (const candidate of candidates) {
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(candBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const res = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => ({ address: r.address, family: r.family }));
};


/**
 * Resolve the optional MCP Events outbound proxy.
 * Explicit proxyUrl (including empty string) wins over environment variables.
 */
export function resolveEventsHttpsProxy(explicit?: string): string {
  if (typeof explicit === 'string') return explicit.trim();
  return process.env.MCP_EVENTS_HTTPS_PROXY?.trim() || process.env.HTTPS_PROXY?.trim() || '';
}

export function isEventsHttpsProxyConfigured(explicit?: string): boolean {
  return Boolean(resolveEventsHttpsProxy(explicit));
}

export function callbackHostname(raw: string): string | null {
  try {
    const host = new URL(raw).hostname;
    return host || null;
  } catch {
    return null;
  }
}

function parseEventsProxyUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new WebhookTransportError('proxy_error', 'MCP events HTTPS proxy URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebhookTransportError('proxy_error', 'MCP events HTTPS proxy must use http:// or https://');
  }
  if (!parsed.hostname) {
    throw new WebhookTransportError('proxy_error', 'MCP events HTTPS proxy URL is missing hostname');
  }
  return parsed;
}

function proxyAuthorizationHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}

function connectTargetAuthority(hostname: string, port: number): string {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const host = bare.includes(':') ? `[${bare}]` : bare;
  return `${host}:${port}`;
}

function openProxyConnectTunnel(proxy: URL, targetHost: string, targetPort: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const authority = connectTargetAuthority(targetHost, targetPort);
    const headers: Record<string, string> = { Host: authority };
    const auth = proxyAuthorizationHeader(proxy);
    if (auth) headers['Proxy-Authorization'] = auth;

    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
    const transport = proxy.protocol === 'https:' ? https : http;

    let settled = false;
    const fail = (err: WebhookTransportError) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const ok = (socket: net.Socket) => {
      if (settled) return;
      settled = true;
      resolve(socket);
    };

    const req = transport.request({
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: timeoutMs,
      ...(proxy.protocol === 'https:'
        ? { servername: net.isIP(proxyHost) ? undefined : proxyHost, rejectUnauthorized: true }
        : {})
    });

    req.on('connect', (res, socket, head) => {
      if ((res.statusCode ?? 0) !== 200) {
        socket.destroy();
        fail(
          new WebhookTransportError(
            'proxy_error',
            `HTTPS proxy CONNECT failed (HTTP ${res.statusCode ?? 0})`,
            res.statusCode
          )
        );
        return;
      }
      if (head && head.length) socket.unshift(head);
      ok(socket);
    });

    // Some proxies answer CONNECT failures as a normal HTTP response.
    req.on('response', (res) => {
      res.resume();
      fail(
        new WebhookTransportError(
          'proxy_error',
          `HTTPS proxy rejected CONNECT (HTTP ${res.statusCode ?? 0})`,
          res.statusCode
        )
      );
    });

    req.on('timeout', () => {
      req.destroy();
      fail(new WebhookTransportError('timeout', 'HTTPS proxy connection timed out'));
    });

    req.on('error', () => {
      fail(new WebhookTransportError('proxy_error', 'HTTPS proxy connection failed'));
    });

    req.end();
  });
}

function upgradeTunnelTls(socket: net.Socket, servername: string, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const tlsSocket = tls.connect({
      socket,
      servername: net.isIP(servername) ? undefined : servername,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1']
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      tlsSocket.destroy();
      socket.destroy();
      reject(new WebhookTransportError('timeout', 'Webhook TLS handshake via proxy timed out'));
    }, timeoutMs);

    tlsSocket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.destroy();
      socket.destroy();
      reject(new WebhookTransportError('network_error', 'Webhook TLS handshake via proxy failed'));
    });
  });
}

async function postHttpsViaProxy(
  req: SafeHttpsPostRequest,
  parsed: URL,
  bareHost: string,
  proxyRaw: string
): Promise<SafeHttpsPostResponse> {
  const proxy = parseEventsProxyUrl(proxyRaw);
  const timeoutMs = req.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const port = parsed.port ? Number(parsed.port) : 443;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());

  const tunnel = await openProxyConnectTunnel(proxy, bareHost, port, remaining());
  let tlsSocket: tls.TLSSocket;
  try {
    tlsSocket = await upgradeTunnelTls(tunnel, bareHost, remaining());
  } catch (err) {
    tunnel.destroy();
    throw err;
  }

  return await new Promise<SafeHttpsPostResponse>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      tlsSocket.destroy();
      reject(err);
    };
    const finishOk = (resp: SafeHttpsPostResponse) => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };

    const requestHeaders: Record<string, string | number> = {
      ...req.headers,
      Host: parsed.host,
      'Content-Length': req.body.byteLength
    };

    const httpReq = http.request(
      {
        hostname: bareHost,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: requestHeaders,
        timeout: remaining(),
        createConnection: () => tlsSocket
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finishError(
            new WebhookTransportError(
              'redirect_blocked',
              `Webhook redirects are not allowed (HTTP ${status})`,
              status
            )
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (totalBytes < MAX_WEBHOOK_RESPONSE_BYTES) {
            const slice = chunk.subarray(0, MAX_WEBHOOK_RESPONSE_BYTES - totalBytes);
            chunks.push(slice);
            totalBytes += slice.byteLength;
          }
        });
        res.on('end', () => {
          finishOk({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
        res.on('error', () => {
          finishError(new WebhookTransportError('network_error', 'Error reading webhook response'));
        });
      }
    );

    httpReq.on('timeout', () => {
      httpReq.destroy();
      finishError(new WebhookTransportError('timeout', 'Webhook request timed out'));
    });

    httpReq.on('error', (err) => {
      if (err instanceof WebhookTransportError) {
        finishError(err);
      } else {
        finishError(new WebhookTransportError('network_error', 'Webhook connection failed'));
      }
    });

    httpReq.write(req.body);
    httpReq.end();
  });
}

/**
 * Strict Anti-SSRF HTTPS POST client:
 * - HTTPS only, no credentials/fragments
 * - Payload <= 256 KiB
 * - Resolves DNS and verifies EVERY returned IP is public
 * - Pins TCP connection to the validated IP while preserving original hostname for TLS SNI & Host header
 * - Rejects all 3xx redirects
 * - Enforces request timeout and bounded response body read
 */
export async function safeHttpsPost(req: SafeHttpsPostRequest): Promise<SafeHttpsPostResponse> {
  if (req.body.byteLength > MAX_WEBHOOK_PAYLOAD_BYTES) {
    throw new WebhookTransportError(
      'payload_too_large',
      `Webhook payload exceeds ${MAX_WEBHOOK_PAYLOAD_BYTES} bytes`
    );
  }

  const urlCheck = validateCallbackUrl(req.url);
  if (!urlCheck.ok) {
    throw new WebhookTransportError(urlCheck.reason, urlCheck.error);
  }
  const parsed = urlCheck.url;
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const lookupFn = req.lookupFn ?? defaultDnsLookup;

  let resolved: DnsAddress[];
  if (net.isIP(bareHost)) {
    resolved = [{ address: bareHost, family: net.isIP(bareHost) }];
  } else {
    try {
      resolved = await lookupFn(bareHost);
    } catch {
      throw new WebhookTransportError('dns_error', 'Failed to resolve callback hostname');
    }
  }

  if (!resolved.length) {
    throw new WebhookTransportError('dns_error', 'Callback hostname resolved to no addresses');
  }

  for (const entry of resolved) {
    if (!isPublicIpAddress(entry.address)) {
      throw new WebhookTransportError(
        'ssrf_blocked',
        'Callback hostname resolved to a non-public IP address'
      );
    }
  }

  const proxyRaw = resolveEventsHttpsProxy(req.proxyUrl);
  if (proxyRaw) {
    // Target URL + DNS anti-SSRF checks above still apply before any proxy tunnel is opened.
    return await postHttpsViaProxy(req, parsed, bareHost, proxyRaw);
  }

  const pinned = resolved[0];
  const timeoutMs = req.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const port = parsed.port ? Number(parsed.port) : 443;

  return await new Promise<SafeHttpsPostResponse>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const finishOk = (resp: SafeHttpsPostResponse) => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };

    const requestHeaders: Record<string, string | number> = {
      ...req.headers,
      Host: parsed.host,
      'Content-Length': req.body.byteLength
    };

    const httpReq = https.request(
      {
        protocol: 'https:',
        hostname: bareHost,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: requestHeaders,
        servername: bareHost,
        rejectUnauthorized: true,
        timeout: timeoutMs,
        lookup: (_hostname, _options, callback) => {
          // Pin TCP socket strictly to the already-validated public IP (prevents DNS rebinding)
          if (typeof _options === 'object' && _options !== null && (_options as any).all) {
            (callback as any)(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            callback(null, pinned.address, pinned.family);
          }
        }
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finishError(
            new WebhookTransportError(
              'redirect_blocked',
              `Webhook redirects are not allowed (HTTP ${status})`,
              status
            )
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (totalBytes < MAX_WEBHOOK_RESPONSE_BYTES) {
            const slice = chunk.subarray(0, MAX_WEBHOOK_RESPONSE_BYTES - totalBytes);
            chunks.push(slice);
            totalBytes += slice.byteLength;
          }
        });
        res.on('end', () => {
          finishOk({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
        res.on('error', () => {
          finishError(new WebhookTransportError('network_error', 'Error reading webhook response'));
        });
      }
    );

    httpReq.on('timeout', () => {
      httpReq.destroy();
      finishError(new WebhookTransportError('timeout', 'Webhook request timed out'));
    });

    httpReq.on('error', (err) => {
      if (err instanceof WebhookTransportError) {
        finishError(err);
      } else {
        finishError(new WebhookTransportError('network_error', 'Webhook connection failed'));
      }
    });

    httpReq.write(req.body);
    httpReq.end();
  });
}
