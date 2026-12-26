'use strict';

// Static file serving for the browser dashboard. Only the allowlisted public
// assets (root files + icons/) are reachable; the repository tree (config,
// data, source, tests, package metadata, dotfiles) stays private.

const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const PUBLIC_ROOT_FILES = new Set([
  'index.html', 'app.js', 'style.css', 'tokens.css', 'favicon.js',
  'history.js', 'kiosk.js', 'palette-upgrade.js', 'probe.js', 'sparkline.js',
  'alerts.js', 'reports.js', 'sw.js', 'manifest.webmanifest',
  // Dashboard modules loaded by index.html (admin panels + integrations).
  // Root-level only: the repository tree stays private either way.
  'theme.js', 'theme-picker.js', 'notify.js', 'boards.js', 'integrations.js',
  'topology-map.js', 'rule-editor.js', 'rules-panel.js', 'metrics-panel.js', 'assistant-panel.js'
]);

/* Issue #80: one Content-Security-Policy for every served response (2xx and
   error paths alike). What the dashboard legitimately needs, verified against
   the actual markup/JS before choosing directives:
   - script-src 'self': every <script> in index.html has a src=, no inline JS.
   - style-src 'self' 'unsafe-inline' + fonts.googleapis.com: index.html carries
     literal style="..." attributes (blocked without unsafe-inline) and loads
     the Inter/JetBrains Mono stylesheet from Google Fonts.
   - font-src 'self' + fonts.gstatic.com: the font binaries those styles pull.
   - img-src 'self' data: http: https:: card icons may be admin-configured
     external URLs (safeIconUrl allows http/https), plus the data: favicon.
   - connect-src 'self' http: https:: service probes, the GitHub repos API and
     notification targets (ntfy/gotify/generic) are all user/admin-configured
     endpoints on arbitrary origins — a tighter list would break core features.
   No form posts and no embedded objects exist, so form-action/object-src stay
   strict; frame-ancestors 'none' stops clickjacking of the admin panel. */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: http: https:",
    "connect-src 'self' http: https:",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'"
  ].join('; ')
};

function isPublicAsset(relativePath) {
  const parts = relativePath.split(path.sep);
  if (parts.length === 1) return PUBLIC_ROOT_FILES.has(parts[0]);
  return parts[0] === 'icons' && parts.slice(1).every((part) => part && !part.startsWith('.'));
}

async function serveStatic(pathname, res, method = 'GET') {
  const requested = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try { decoded = decodeURIComponent(requested); } catch { res.writeHead(400, SECURITY_HEADERS).end('Bad request'); return; }
  const file = path.resolve(ROOT, '.' + decoded);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS).end('Forbidden');
    return;
  }
  try {
    // Serve only the dashboard's public assets. Never expose the repository tree.
    const real = await fs.realpath(file);
    const relative = path.relative(ROOT, real);
    if (!isPublicAsset(relative)) {
      res.writeHead(404, SECURITY_HEADERS).end('Not found');
      return;
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      res.writeHead(404, SECURITY_HEADERS).end('Not found');
      return;
    }
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      ...SECURITY_HEADERS
    });
    if (method === 'HEAD') res.end();
    else res.end(data);
  } catch (error) {
    const code = error.code === 'ENOENT' ? 404 : 500;
    res.writeHead(code, SECURITY_HEADERS).end(code === 404 ? 'Not found' : 'Server error');
  }
}

module.exports = { serveStatic, isPublicAsset, PUBLIC_ROOT_FILES, MIME, ROOT, SECURITY_HEADERS };