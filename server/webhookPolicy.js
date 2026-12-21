'use strict';

// Issue #44: administrator-managed destination policy for webhook delivery.
// Operators can create rules with arbitrary http(s) URLs, which would
// otherwise let a compromised/less-trusted account turn the NodeDeck host
// into an SSRF probe against internal services, loopback endpoints and
// cloud metadata addresses.
//
// Policy (shared by save-time validation in rules.js and delivery-time
// checks in notifier.js):
//  - WHATWG URL parsing only; http/https schemes; no embedded credentials;
//    a real hostname is required.
//  - NODEDECK_WEBHOOK_ALLOWLIST (comma-separated hostnames/IPs, exact match,
//    case-insensitive) is the administrator-approved destination list. When
//    it is set, webhook URLs must match an entry — internal homelab endpoints
//    become possible through explicit admin approval.
//  - Without an allowlist, literal private/loopback/link-local/metadata IP
//    hosts are rejected at save time, and the resolved addresses of hostnames
//    are re-checked at delivery time (fail closed: unresolvable or
//    unparseable addresses count as private). Issue #78: delivery also PINS
//    the socket to the checked address via a connect-time lookup hook, so a
//    DNS rebind between check and connect cannot redirect the request.
//  - Delivery follows no redirects: a 3xx response fails the row instead of
//    being followed to an unvalidated destination.

const dns = require('node:dns').promises;

// IPv4 literal -> true when inside a private/reserved/metadata range.
function ipv4IsPrivate(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return true; // unparseable: fail closed
  const octets = parts.map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;                 // this-net, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true;                 // CGNAT
  if (a === 169 && b === 254) return true;                           // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;                  // private
  if (a === 192 && b === 168) return true;                           // private
  if (a >= 224) return true;                                         // multicast/reserved
  return false;
}

// IPv6 literal -> true when loopback, unique-local, link-local or unspecified.
// Deliberately conservative: anything not clearly public counts as private.
function ipv6IsPrivate(address) {
  let text = String(address).toLowerCase().trim();
  if (text.startsWith('::ffff:')) text = text.slice(7); // IPv4-mapped
  if (text.includes('.') && !text.includes(':')) return ipv4IsPrivate(text);
  if (!text.includes(':')) return true;
  const head = text.split(':', 1)[0];
  if (/^f[cd][0-9a-f]{0,2}$/.test(head)) return true; // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]?$/.test(head)) return true;  // fe80::/10 link-local
  if (text === '::' || text === '::1') return true;
  if (/^(2|3)/.test(head)) return false;              // 2000::/3 global unicast
  return true; // fail closed for anything else
}

function isPrivateAddress(address) {
  const text = String(address || '').trim();
  if (!text) return true;
  if (text.includes(':')) return ipv6IsPrivate(text);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return ipv4IsPrivate(text);
  return true; // hostname passed where an address was expected: fail closed
}

function allowlistEntries() {
  return String(process.env.NODEDECK_WEBHOOK_ALLOWLIST || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

// Parse and validate a webhook URL at save time. Returns the normalized URL
// string or throws with a clear message. `nowAllowlist` may be injected for
// tests; defaults to the NODEDECK_WEBHOOK_ALLOWLIST environment.
function validateWebhookUrl(rawUrl, nowAllowlist = null) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new Error('Webhook URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Webhook URL is malformed.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must be http(s).');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Webhook URL must not embed credentials.');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('Webhook URL requires a hostname.');

  const allowlist = nowAllowlist === null ? allowlistEntries() : nowAllowlist;
  if (allowlist.length > 0) {
    // Administrator-approved destinations only.
    if (!allowlist.includes(hostname.toLowerCase())) {
      throw new Error('Webhook host "' + hostname + '" is not in NODEDECK_WEBHOOK_ALLOWLIST.');
    }
    return parsed.toString();
  }
  // No allowlist configured: block literal internal addresses at save time.
  // Hostnames are allowed here — their resolved addresses are checked at
  // delivery time (resolveAndCheckDestination).
  const isLiteralIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
  if (isLiteralIp && isPrivateAddress(hostname)) {
    throw new Error('Webhook host "' + hostname + '" is an internal address; set NODEDECK_WEBHOOK_ALLOWLIST to approve it.');
  }
  return parsed.toString();
}

// Delivery-time check: resolve the hostname ONCE, reject internal addresses
// unless the administrator allowlisted them, and return both the parsed URL
// and the checked address. Issue #78 (DNS-rebinding TOCTOU): the caller must
// connect to `address`, not re-resolve the hostname — the notifier pins the
// socket through a lookup hook that only ever returns this pre-checked IP.
// Allowlisted hostnames are resolved too, so even admin-approved destinations
// are pinned (fail closed when they do not resolve). `deps.lookup` and
// `deps.allowlist` are injectable for tests.
async function resolveAndCheckDestination(urlString, deps = {}) {
  const lookup = deps.lookup || dns.promises.lookup;
  const parsed = new URL(urlString);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // `== null` (not `=== undefined`): callers such as createNotifier inject
  // `allowlist: null` by default and must still fall back to the env list.
  const allowlist = deps.allowlist == null ? allowlistEntries() : deps.allowlist;

  let candidates;
  try {
    const resolved = await lookup(hostname, { all: true });
    candidates = (Array.isArray(resolved) ? resolved : [resolved]).map((entry) => entry.address);
  } catch {
    throw new Error('Webhook hostname did not resolve: ' + hostname);
  }
  if (candidates.length === 0) {
    throw new Error('Webhook hostname did not resolve: ' + hostname);
  }
  // Fail closed on ANY private resolved address unless admin-approved. The
  // pin address is the first candidate; the connect-time lookup hook only
  // ever returns it, closing the rebinding window entirely.
  if (!allowlist.includes(hostname)) {
    const privateHit = candidates.find((addr) => isPrivateAddress(addr));
    if (privateHit) {
      throw new Error('Webhook destination ' + hostname + ' resolves to internal address ' + privateHit +
        '; set NODEDECK_WEBHOOK_ALLOWLIST to approve it.');
    }
  }
  return { url: parsed, address: candidates[0] };
}

module.exports = {
  validateWebhookUrl,
  resolveAndCheckDestination,
  isPrivateAddress,
  allowlistEntries
};
