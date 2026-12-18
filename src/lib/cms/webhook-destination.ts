/*
 * Outgoing automation webhook destination hardening (SSRF guard) and
 * secretRef allowlist.
 *
 * Node-only: DNS lookup uses `node:dns/promises` by default, and an injectable
 * resolver keeps tests and callers offline. Nothing here performs HTTP
 * requests or reads environment variables. Error messages are fixed strings
 * and never echo the URL, hostname, credentials or query string.
 *
 * Integration contract for the runner:
 *   1. Call `validateWebhookDestination(rule.config.url, { allowedHosts })`
 *      immediately before sending and abort when `ok` is false.
 *   2. Call `fetch(result.url, { ..., redirect: 'error' })` so a 3xx response
 *      cannot bounce the POST to an internal address.
 *   3. Only read secrets whose names pass `validateWebhookSecretRef`.
 *
 * Residual risk (DNS rebinding / TOCTOU): validation resolves the hostname
 * with `dns.lookup` and checks every returned address, but `fetch()` resolves
 * the hostname again on its own. A hostile DNS server with a very short TTL
 * can answer with a public address during validation and a private address
 * during fetch. Standard `fetch` exposes no hook to pin the validated IP
 * (a custom undici dispatcher/agent would be required), so this gap cannot be
 * closed here. Mitigations: configure an exact hostname allowlist (e.g. from
 * an env allowlist in the runner) so only known public endpoints are
 * reachable, validate immediately before fetch, and never follow redirects.
 * Without an allowlist this module is not a sandbox against a compromised
 * DNS server.
 */
import { lookup } from 'node:dns/promises';

/* ------------------------------------------------------------ IP parsing */

const MAX_URL_LENGTH = 2048;
const MAX_HOSTNAME_LENGTH = 253;

type Octets = [number, number, number, number];

function parseIpv4(input: string): Octets | null {
  if (/[^0-9.]/.test(input)) return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(input);
  if (!match) return null;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const part = match[i];
    if (part.length > 1 && part.startsWith('0')) return null; // reject octal-looking forms
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6(input: string): number[] | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 45) return null;
  if (/[^0-9a-fA-F:.]/.test(input)) return null; // rejects zone ids, brackets, whitespace
  let text = input.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (lastColon === -1) return null;
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    text =
      text.slice(0, lastColon + 1) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ':' +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const values: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      values.push(parseInt(group, 16));
    }
    return values;
  };
  const left = parseGroups(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseGroups(halves[1]);
  if (!right) return null;
  if (left.length + right.length >= 8) return null;
  const zeros: number[] = [];
  for (let i = left.length + right.length; i < 8; i += 1) zeros.push(0);
  return [...left, ...zeros, ...right];
}

function isBlockedIpv4(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 documentation
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 deprecated 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 documentation
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 documentation
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, broadcast
  return false;
}

function classifyIpv6(h: number[]): IpAddressClass {
  // IPv4-mapped ::ffff:0:0/96 -> apply IPv4 rules to the embedded address.
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isBlockedIpv4(h[6] >> 8, h[6] & 0xff, h[7] >> 8) ? 'blocked' : 'public';
  }
  // NAT64 well-known prefix 64:ff9b::/96 -> apply IPv4 rules to the embedded address.
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isBlockedIpv4(h[6] >> 8, h[6] & 0xff, h[7] >> 8) ? 'blocked' : 'public';
  }
  if ((h[0] & 0xff00) === 0) return 'blocked'; // ::/8: unspecified, loopback, IPv4-compatible, 64:ff9b:1::/48
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return 'blocked'; // 100::/64 discard-only
  if (h[0] === 0x2001 && h[1] <= 0x01ff) return 'blocked'; // 2001::/23: Teredo, ORCHID, benchmarking, AMT
  if (h[0] === 0x2001 && h[1] === 0x0db8) return 'blocked'; // 2001:db8::/32 documentation
  if (h[0] === 0x2002) return 'blocked'; // 2002::/16 6to4
  if (h[0] === 0x3fff && (h[1] & 0xf000) === 0) return 'blocked'; // 3fff::/20 documentation
  if ((h[0] & 0xfe00) === 0xfc00) return 'blocked'; // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return 'blocked'; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return 'blocked'; // fec0::/10 deprecated site-local
  if ((h[0] & 0xff00) === 0xff00) return 'blocked'; // ff00::/8 multicast
  return 'public';
}

export type IpAddressClass = 'public' | 'blocked' | 'invalid';

/**
 * Classify an IPv4 or IPv6 address literal. `blocked` covers private,
 * loopback, link-local, CGNAT, multicast, documentation, unspecified and
 * reserved ranges. IPv4-mapped and NAT64 addresses inherit the class of the
 * embedded IPv4 address. Anything unparseable is `invalid`.
 */
export function classifyIpAddress(address: string): IpAddressClass {
  if (typeof address !== 'string' || address.length === 0) return 'invalid';
  if (address.includes(':')) {
    const hextets = parseIpv6(address);
    return hextets ? classifyIpv6(hextets) : 'invalid';
  }
  const octets = parseIpv4(address);
  if (!octets) return 'invalid';
  return isBlockedIpv4(octets[0], octets[1], octets[2]) ? 'blocked' : 'public';
}

/** Fail-closed: true for blocked ranges and for anything that is not a valid IP literal. */
export function isPrivateOrReservedAddress(address: string): boolean {
  return classifyIpAddress(address) !== 'public';
}

/* -------------------------------------------------------- URL / host rules */

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CONTROL_SPACE_BACKSLASH = /[\u0000-\u001F\u007F-\u009F\s\\]/;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
]);
const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.lan',
  '.home',
  '.corp',
  '.intranet',
  '.svc',
];

function isBlockedHostname(hostname: string): boolean {
  if (BLOCKED_HOSTNAMES.has(hostname)) return true;
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function isValidDnsHostname(hostname: string): boolean {
  if (hostname.length > MAX_HOSTNAME_LENGTH) return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false; // single-label / internal names
  if (!labels.every((label) => DNS_LABEL.test(label))) return false;
  if (/^\d+$/.test(labels[labels.length - 1])) return false; // numeric TLD
  return true;
}

function normalizeAllowedHost(entry: unknown): string | null {
  if (typeof entry !== 'string') return null;
  let host = entry.trim().toLowerCase();
  if (!host) return null;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  else if (host.endsWith('.')) host = host.slice(0, -1);
  return host || null;
}

type ParsedDestination =
  | { ok: true; url: URL; hostname: string; kind: 'ipv4' | 'ipv6' | 'hostname' }
  | { ok: false; error: string };

const ERR_INVALID_HOST = 'Webhook URL hostname is not a valid public DNS name.';
const ERR_BLOCKED_LITERAL = 'Webhook URL points to a private, loopback or reserved address.';
const ERR_NOT_ALLOWED = 'Webhook URL hostname is not allowed by the allowlist.';
const ERR_RESOLVE_FAILED = 'Webhook URL hostname could not be resolved.';
const ERR_NO_ADDRESSES = 'Webhook URL hostname did not resolve to any addresses.';
const ERR_BAD_ADDRESS = 'Webhook URL hostname resolved to an invalid address.';
const ERR_BLOCKED_RESOLVED = 'Webhook URL hostname resolves to a private, loopback or reserved address.';

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function parseDestination(input: unknown): ParsedDestination {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (input instanceof URL) raw = input.href;
  else return fail('Webhook URL must be text.');
  if (raw.length === 0) return fail('Webhook URL is required.');
  if (raw.length > MAX_URL_LENGTH) return fail('Webhook URL is too long (maximum 2048 characters).');
  if (CONTROL_SPACE_BACKSLASH.test(raw)) {
    return fail('Webhook URL must not contain whitespace, control characters or backslashes.');
  }
  if (!/^https:\/\//i.test(raw)) return fail('Webhook URL must be an absolute https URL.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('Webhook URL must be a valid absolute URL.');
  }
  if (url.protocol !== 'https:') return fail('Webhook URL must use https.');
  if (url.username !== '' || url.password !== '') {
    return fail('Webhook URL must not include embedded credentials (username or password).');
  }
  const rawHost = url.hostname;
  if (!rawHost) return fail('Webhook URL must include a hostname.');
  if (rawHost.startsWith('[')) {
    if (!rawHost.endsWith(']')) return fail(ERR_INVALID_HOST);
    const inner = rawHost.slice(1, -1).toLowerCase();
    if (!parseIpv6(inner)) return fail(ERR_INVALID_HOST);
    return { ok: true, url, hostname: inner, kind: 'ipv6' };
  }
  let hostname = rawHost.toLowerCase();
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (!hostname) return fail(ERR_INVALID_HOST);
  if (hostname.includes(':')) return fail(ERR_INVALID_HOST);
  if (/^[0-9.]+$/.test(hostname)) {
    if (!parseIpv4(hostname)) return fail(ERR_INVALID_HOST);
    return { ok: true, url, hostname, kind: 'ipv4' };
  }
  return { ok: true, url, hostname, kind: 'hostname' };
}

async function defaultResolveHostname(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export interface WebhookDestinationOptions {
  /**
   * DNS resolver used for hostnames. Defaults to `dns.lookup(hostname, { all: true, verbatim: true })`.
   * Must return every address the hostname resolves to (IPv4 and/or IPv6).
   */
  resolveHostname?: (hostname: string) => Promise<readonly string[]>;
  /**
   * Optional exact-hostname allowlist (case-insensitive, trailing dot ignored,
   * no ports, no wildcards or suffix matching). When supplied, including an
   * empty list, the destination hostname must match an entry.
   */
  allowedHosts?: readonly string[];
}

export type WebhookDestinationResult =
  | { ok: true; url: URL; addresses: string[] }
  | { ok: false; error: string };

/**
 * Validate an outgoing webhook destination.
 *
 * Accepts only absolute `https://` URLs with no embedded credentials, no
 * whitespace/control characters/backslashes and no userinfo. Query strings
 * and fragments are preserved and allowed (the caller's rule validation is
 * responsible for rejecting credential-looking query parameters). The
 * hostname must be a public IP literal or a multi-label DNS name that is not
 * an internal/metadata name; DNS must resolve and every resolved address must
 * be public (mixed public/private answers are rejected). Never throws for
 * invalid destinations; error messages are fixed strings without input data.
 *
 * Residual DNS rebinding risk: see the module header. Always pair this with
 * `fetch(..., { redirect: 'error' })`.
 */
export async function validateWebhookDestination(
  input: unknown,
  options: WebhookDestinationOptions = {}
): Promise<WebhookDestinationResult> {
  const parsed = parseDestination(input);
  if (!parsed.ok) return parsed;
  const { url, hostname, kind } = parsed;
  const opts = options && typeof options === 'object' ? options : {};

  if (opts.allowedHosts !== undefined) {
    if (!Array.isArray(opts.allowedHosts)) return fail(ERR_NOT_ALLOWED);
    const allowed = new Set<string>();
    for (const entry of opts.allowedHosts) {
      const normalized = normalizeAllowedHost(entry);
      if (normalized) allowed.add(normalized);
    }
    if (!allowed.has(hostname)) return fail(ERR_NOT_ALLOWED);
  }

  if (kind !== 'hostname') {
    if (classifyIpAddress(hostname) !== 'public') return fail(ERR_BLOCKED_LITERAL);
    return { ok: true, url, addresses: [hostname] };
  }

  if (isBlockedHostname(hostname) || !isValidDnsHostname(hostname)) return fail(ERR_INVALID_HOST);

  const resolver = opts.resolveHostname ?? defaultResolveHostname;
  let resolved: unknown;
  try {
    resolved = await resolver(hostname);
  } catch {
    return fail(ERR_RESOLVE_FAILED);
  }
  if (!Array.isArray(resolved) || resolved.length === 0) return fail(ERR_NO_ADDRESSES);

  const addresses: string[] = [];
  for (const address of resolved) {
    if (typeof address !== 'string') return fail(ERR_BAD_ADDRESS);
    const candidate = address.trim().toLowerCase();
    const cls = classifyIpAddress(candidate);
    if (cls === 'invalid') return fail(ERR_BAD_ADDRESS);
    if (cls === 'blocked') return fail(ERR_BLOCKED_RESOLVED);
    addresses.push(candidate);
  }
  return { ok: true, url, addresses };
}

/* ------------------------------------------------------------- secretRef */

export const MAX_WEBHOOK_SECRET_REF_LENGTH = 64;

// Approved namespace only: CMS_WEBHOOK_SECRET or CMS_WEBHOOK_SECRET_<UPPER_SNAKE>.
const WEBHOOK_SECRET_REF_PATTERN = /^CMS_WEBHOOK_SECRET(?:_[A-Z0-9]+)*$/;

/**
 * True only for names inside the CMS_WEBHOOK_SECRET namespace: uppercase
 * letters, digits and single underscores, no whitespace, at most 64 chars.
 */
export function isAllowedWebhookSecretRef(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= MAX_WEBHOOK_SECRET_REF_LENGTH &&
    !/\s/.test(name) && // `$` in JS also matches before a trailing newline
    WEBHOOK_SECRET_REF_PATTERN.test(name)
  );
}

/**
 * Return null when `name` is an allowed webhook secret reference, otherwise a
 * fixed error message. The rejected value is never echoed.
 */
export function validateWebhookSecretRef(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0) {
    return 'Webhook secretRef must be an environment variable name in the CMS_WEBHOOK_SECRET namespace (e.g. CMS_WEBHOOK_SECRET).';
  }
  if (!isAllowedWebhookSecretRef(name)) {
    return (
      'Webhook secretRef must be CMS_WEBHOOK_SECRET or CMS_WEBHOOK_SECRET_<UPPER_SNAKE> ' +
      '(uppercase letters, digits and underscores, maximum ' +
      MAX_WEBHOOK_SECRET_REF_LENGTH +
      ' characters).'
    );
  }
  return null;
}
