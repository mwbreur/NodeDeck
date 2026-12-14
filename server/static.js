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
  'theme.js', 'notify.js', 'boards.js', 'integrations.js',
  'topology-map.js', 'rule-editor.js', 'rules-panel.js', 'metrics-panel.js', 'assistant-panel.js'
]);

function isPublicAsset(relativePath) {
  const parts = relativePath.split(path.sep);
  if (parts.length === 1) return PUBLIC_ROOT_FILES.has(parts[0]);
  return parts[0] === 'icons' && parts.slice(1).every((part) => part && !part.startsWith('.'));
}

async function serveStatic(pathname, res, method = 'GET') {
  const requested = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try { decoded = decodeURIComponent(requested); } catch { res.writeHead(400).end('Bad request'); return; }
  const file = path.resolve(ROOT, '.' + decoded);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    // Serve only the dashboard's public assets. Never expose the repository tree.
    const real = await fs.realpath(file);
    const relative = path.relative(ROOT, real);
    if (!isPublicAsset(relative)) {
      res.writeHead(404).end('Not found');
      return;
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      res.writeHead(404).end('Not found');
      return;
    }
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    if (method === 'HEAD') res.end();
    else res.end(data);
  } catch (error) {
    res.writeHead(error.code === 'ENOENT' ? 404 : 500).end(error.code === 'ENOENT' ? 'Not found' : 'Server error');
  }
}

module.exports = { serveStatic, isPublicAsset, PUBLIC_ROOT_FILES, MIME, ROOT };