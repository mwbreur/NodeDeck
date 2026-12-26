// Issue #97: minimal SMTP delivery for the notification email adapter.
// Zero-dependency conversation over node:net (optionally upgraded to TLS via
// STARTTLS), with a hard timeout on every step, bounded recipient lists and
// payload sizes. Error messages never carry credentials or mailbox contents.
'use strict';

const net = require('node:net');
const tls = require('node:tls');

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RECIPIENTS = 10;
const MAX_BODY_BYTES = 20_000;
const EHLO_DOMAIN = 'nodedeck.local';

function fail(message) {
  const error = new Error(message);
  error.code = 'SMTP_FAILURE';
  return error;
}

/* One command/response exchange with a per-step timeout. The reply is only
 * complete when its LAST line matches "NNN " (RFC 5321 final line); lines of
 * the form "NNL-..." keep accumulating. */
function converse(socket, payload, { expectCodes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(fail('SMTP step timed out'));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n').filter(Boolean);
      if (!lines.length) return;
      const last = lines[lines.length - 1];
      if (!/^\d{3} /.test(last)) return; // mid-reply ("NNN-..." continuation)
      socket.off('data', onData);
      const code = Number(last.slice(0, 3));
      if (!expectCodes.includes(code)) {
        finish(fail('SMTP server replied ' + code));
        return;
      }
      finish(null, buffer);
    };
    socket.on('data', onData);
    if (payload !== null) socket.write(payload.endsWith('\r\n') ? payload : payload + '\r\n');
  });
}

function dotStuff(body) {
  // RFC 5321 §4.5.2: leading dots are doubled; lines may not start with one.
  return String(body).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

/* sendMail(config, deps) — config: { host, port, startTLS, user, pass, from,
 * to[], subject, text }. deps: { timeoutMs }. Resolves { ok, accepted };
 * throws Error with a redacted message on any failure (auth, reply codes,
 * timeouts). Credentials are never included in error text. */
async function sendMail(config = {}, deps = {}) {
  const timeoutMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;
  const host = typeof config.host === 'string' ? config.host.trim() : '';
  const port = Number.isInteger(config.port) ? config.port : 587;
  const from = typeof config.from === 'string' ? config.from.trim() : '';
  const recipients = (Array.isArray(config.to) ? config.to : [])
    .map((value) => String(value).trim())
    .filter(Boolean)
    .slice(0, MAX_RECIPIENTS);
  if (!host) throw fail('SMTP host is not configured');
  if (!from) throw fail('SMTP sender is not configured');
  if (!recipients.length) throw fail('No SMTP recipients configured');
  const subject = String(config.subject || 'NodeDeck alert').slice(0, 200);
  const text = String(config.text || '').slice(0, MAX_BODY_BYTES);

  const socket = await new Promise((resolve, reject) => {
    const conn = net.connect({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      conn.destroy();
      reject(fail('SMTP connection timed out'));
    }, timeoutMs);
    conn.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(conn);
    });
    conn.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(fail('SMTP connection failed'));
    });
  });

  let active = socket;
  try {
    // The server speaks first: consume the greeting (220) before any command.
    await converse(active, null, { expectCodes: [220], timeoutMs });
    await converse(active, 'EHLO ' + EHLO_DOMAIN, { expectCodes: [250], timeoutMs });
    if (config.startTLS !== false) {
      await converse(active, 'STARTTLS', { expectCodes: [220], timeoutMs });
      const upgraded = tls.connect({ socket: active, host, servername: host, rejectUnauthorized: true });
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          upgraded.destroy();
          reject(fail('SMTP TLS upgrade timed out'));
        }, timeoutMs);
        upgraded.once('secureConnect', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
        upgraded.once('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(fail('SMTP TLS upgrade failed'));
        });
      });
      active = upgraded;
      await converse(active, 'EHLO ' + EHLO_DOMAIN, { expectCodes: [250], timeoutMs });
    }
    if (config.user && config.pass) {
      const cred = Buffer.from('\0' + config.user + '\0' + config.pass).toString('base64');
      await converse(active, 'AUTH PLAIN ' + cred, { expectCodes: [230], timeoutMs });
    }
    await converse(active, 'MAIL FROM:<' + from + '>', { expectCodes: [250], timeoutMs });
    for (const recipient of recipients) {
      await converse(active, 'RCPT TO:<' + recipient + '>', { expectCodes: [250, 251], timeoutMs });
    }
    await converse(active, 'DATA', { expectCodes: [354], timeoutMs });
    const payload = [
      'From: ' + from,
      'To: ' + recipients.join(', '),
      'Subject: ' + subject,
      '',
      dotStuff(text),
      '.'
    ].join('\r\n');
    await converse(active, payload + '\r\n', { expectCodes: [250], timeoutMs });
    await converse(active, 'QUIT', { expectCodes: [221, 250], timeoutMs }).catch(() => {});
    return { ok: true, accepted: recipients.length };
  } finally {
    active.destroy();
  }
}

module.exports = { sendMail, MAX_RECIPIENTS, MAX_BODY_BYTES, DEFAULT_TIMEOUT_MS };
