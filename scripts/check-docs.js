'use strict';

// Static documentation consistency checks (issue #32). No Docker, no network,
// no external dependencies — pure fs + regex assertions so it runs anywhere
// CI runs (and locally before committing doc changes).
//
//   node scripts/check-docs.js          full check
//   node scripts/check-docs.js --help
//
// Checks:
//  1. Every environment variable read by server/ and scripts/ code is
//     documented in docs/DOCKER_SETUP.md, and no stale NODEDECK_* variable
//     is documented that the code does not read.
//  2. Every /api/v1/... endpoint referenced in the guides resolves to a real
//     route namespace/sub-path in server/api.js and server/routers/*.js
//     (issue #82 moved per-namespace routes into the routers dir).
//  3. Every "schema version N" claim in the docs equals the highest migration
//     version defined in server/db.js.
//  4. compose.yaml keeps the safe posture: localhost-only port publish,
//     read-only root filesystem, dropped capabilities, no-new-privileges,
//     health check on /api/v1/health, read-only config mount.
//  5. Dockerfile stays hardened: pinned base tag or digest, non-root USER, HEALTHCHECK.
//  6. The deployment guide keeps the "never expose an unauthenticated
//     instance to an untrusted network" warning.
//  7. Version carriers agree (issue #120): package-lock.json root versions
//     equal package.json, README's pinned GHCR example tag matches it, and
//     the declared Node engine (engines + .nvmrc) matches the Dockerfile base.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
}

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

// Issue #82: route literals live in server/api.js plus one file per namespace
// under server/routers/. Concatenate both surfaces so the endpoint checks keep
// identical semantics on a wider searched source.
function readRouteSources() {
  let source = read('server/api.js');
  const routersDir = path.join(ROOT, 'server', 'routers');
  if (fs.existsSync(routersDir)) {
    for (const f of fs.readdirSync(routersDir).sort()) {
      if (f.endsWith('.js')) source += '\n' + read(path.posix.join('server/routers', f));
    }
  }
  return source;
}

function fail(name, detail) {
  record(name, false, detail);
}

// --- 1. Environment variables -------------------------------------------------

const ENV_NAME_RE = /\b(NODEDECK_[A-Z0-9_]+|OLLAMA_[A-Z0-9_]+)\b/g;
// Variables the code reads but that are infrastructure-level, not product knobs.
const NON_PRODUCT_ENV = new Set(['npm_package_version', 'HOST', 'PORT']);

function collectCodeEnvVars() {
  const found = new Map(); // name -> first file that reads it
  const dirs = ['server', 'scripts'];
  for (const dir of dirs) {
    const abs = path.join(ROOT, dir);
    for (const file of fs.readdirSync(abs)) {
      if (!file.endsWith('.js')) continue;
      const text = fs.readFileSync(path.join(abs, file), 'utf8');
      const re = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
      let match;
      while ((match = re.exec(text)) !== null) {
        const name = match[1];
        if (!NON_PRODUCT_ENV.has(name) && !found.has(name)) found.set(name, dir + '/' + file);
      }
    }
  }
  return found;
}

function checkEnvVars(docText) {
  const codeEnv = collectCodeEnvVars();
  const documented = new Set();
  let match;
  const re = new RegExp(ENV_NAME_RE.source, 'g');
  while ((match = re.exec(docText)) !== null) documented.add(match[1]);

  const failures = [];
  for (const name of codeEnv.keys()) {
    if (!documented.has(name)) {
      failures.push(name + ' is read by ' + codeEnv.get(name) + ' but missing from docs/DOCKER_SETUP.md');
    }
  }
  for (const name of documented) {
    if (!codeEnv.has(name)) {
      failures.push(name + ' is documented but no code reads process.env.' + name);
    }
  }
  for (const f of failures) fail('env-var mismatch', f);
  record('env-var cross-reference (' + codeEnv.size + ' code vars, ' + documented.size + ' documented)',
    failures.length === 0, '');
}

// --- 2. API endpoints ---------------------------------------------------------

function collectApiRoutes(apiSource) {
  // Normalize escaped slashes inside regex literals so path strings are visible.
  const normalized = apiSource.replace(/\\\//g, '/');
  const namespaces = new Set();
  const literalRe = /\/api\/v1\/[a-z0-9](?:[a-z0-9/_-]*)/g;
  let match;
  while ((match = literalRe.exec(normalized)) !== null) {
    namespaces.add(match[0].split('/')[3]); // first path segment after /api/v1
  }
  const setMatch = /[A-Z0-9_]*NAMESPACES\s*=\s*new Set\(\[(.*?)\]\)/s.exec(normalized);
  if (setMatch) {
    for (const q of setMatch[1].matchAll(/'([^']+)'/g)) namespaces.add(q[1]);
  }
  return { namespaces, normalized };
}

function checkEndpoints(apiSource, docText, docName) {
  const { namespaces, normalized } = collectApiRoutes(apiSource);
  const endpointRe = /\/api\/v1\/[A-Za-z0-9_/-]+/g;
  let match;
  let count = 0;
  const failures = [];
  while ((match = endpointRe.exec(docText)) !== null) {
    count += 1;
    // Unfiltered split keeps indices stable: ['', 'api', 'v1', namespace, ...segments]
    const parts = match[0].split('/');
    const namespace = parts[3];
    if (!namespaces.has(namespace)) {
      failures.push(docName + ': ' + match[0] + ' — namespace "' + namespace + '" has no route in server/api.js');
      continue;
    }
    for (const seg of parts.slice(4)) {
      if (!seg || seg.startsWith('<')) continue; // skip empty parts and <placeholder> segments
      if (!normalized.includes("'" + seg + "'") && !normalized.includes(seg)) {
        failures.push(docName + ': segment "' + seg + '" of ' + match[0] + ' does not appear in server/api.js');
      }
    }
  }
  for (const f of failures) fail('endpoint documented', f);
  record('endpoint cross-reference (' + count + ' references in ' + docName + ')', failures.length === 0, '');
}

// --- 3. Schema version --------------------------------------------------------

function checkSchemaVersion(dbSource, docText, docName) {
  const versions = [...dbSource.matchAll(/version:\s*(\d+)/g)].map((m) => Number(m[1]));
  if (versions.length === 0) {
    fail('schema version', 'no migrations found in server/db.js');
    return;
  }
  const current = Math.max(...versions);
  const claimRe = /schema version[^0-9]{0,6}(\d+)/gi;
  let match;
  const failures = [];
  while ((match = claimRe.exec(docText)) !== null) {
    if (Number(match[1]) !== current) {
      failures.push(docName + ' says schema version ' + match[1] + ' but server/db.js defines up to v' + current);
    }
  }
  for (const f of failures) fail('schema version claim', f);
  record('schema version claim (' + docName + ' vs code v' + current + ')', failures.length === 0, '');
}

// --- 4. compose.yaml safe posture ---------------------------------------------

function checkCompose(composeText) {
  const portLines = composeText.split('\n').filter((line) => /^\s*-\s*"?\d/.test(line) && line.includes(':'));
  const published = portLines.filter((line) => /^\s*-\s*"127\.0\.0\.1:/.test(line));
  record('compose publishes localhost-only',
    portLines.length > 0 && published.length === portLines.length,
    portLines.length === published.length ? '' : 'a port publish is not bound to 127.0.0.1');

  record('compose read-only root filesystem', /read_only:\s*true/.test(composeText), '');
  record('compose drops capabilities', /cap_drop:\s*\n\s*-\s*ALL/.test(composeText), '');
  record('compose no-new-privileges', /no-new-privileges:true/.test(composeText), '');
  record('compose healthcheck hits /api/v1/health', /\/api\/v1\/health/.test(composeText), '');
  record('compose mounts service config read-only', /services\.json:[^\s"]*:ro/.test(composeText), '');
}

// --- 5. Dockerfile hardening --------------------------------------------------

function checkDockerfile(dockerfileText) {
  const fromMatch = /^FROM\s+(\S+)/m.exec(dockerfileText);
  // Issue #38: strongest pin wins. An @sha256 digest is exact by construction
  // (and survives upstream retags); otherwise the tag must still be an exact
  // version (major.minor[.patch]) — no :latest, no bare majors. Variant
  // suffixes like -alpine remain fine on the tag part.
  const ref = fromMatch ? fromMatch[1] : '';
  const digestPinned = /@sha256:[a-f0-9]{64}$/.test(ref);
  const tagPart = (ref.split('@')[0].split(':')[1]) || '';
  const tagPinned = /^\d+\.\d+(\.\d+)?[-\w.]*$/.test(tagPart);
  const pinned = Boolean(ref) && (digestPinned || tagPinned);
  record('Dockerfile base image pinned to an exact tag or digest', Boolean(pinned),
    pinned ? '' : 'FROM ' + (ref || '?') + ' is not an exact pinned tag or digest');
  record('Dockerfile runs as non-root USER', /^USER\s+(?!root)\S+/m.test(dockerfileText), '');
  record('Dockerfile HEALTHCHECK present', /HEALTHCHECK/.test(dockerfileText), '');
}

// --- 6. Security guidance kept ------------------------------------------------

function checkSecurityWarning(docText, docName) {
  record('security warning present (' + docName + ')',
    /untrusted network/i.test(docText),
    'the guide must warn against exposing an unauthenticated instance to an untrusted network');
}

// --- 7. Version carriers (issue #120) -----------------------------------------

function checkVersionCarriers(pkgText, lockText, readmeText, nvmrcText, dockerfileText) {
  let pkg; let lock;
  try { pkg = JSON.parse(pkgText); } catch (e) { fail('version carriers', 'package.json is not valid JSON: ' + e.message); return; }
  try { lock = JSON.parse(lockText); } catch (e) { fail('version carriers', 'package-lock.json is not valid JSON: ' + e.message); return; }

  const version = pkg.version;
  record('package.json declares a version', typeof version === 'string' && version.length > 0, '');
  const lockRoot = lock.packages && lock.packages[''] ? lock.packages[''].version : undefined;
  record('package-lock.json version matches package.json (' + version + ')',
    lock.version === version && lockRoot === version,
    'lockfile root version ' + lock.version + ' / packages[""] version ' + lockRoot +
      ' != package.json version ' + version + ' — run `npm install --package-lock-only`');

  const pinnedTags = [...readmeText.matchAll(/ghcr\.io\/mwbreur\/nodedeck:v([0-9][^\s`)]*)/g)].map((m) => m[1]);
  record('README pinned GHCR tag matches package.json (' + version + ')',
    pinnedTags.length > 0 && pinnedTags.every((t) => t === version),
    pinnedTags.length === 0 ? 'no pinned ghcr.io/mwbreur/nodedeck:v… example found in README.md'
      : 'README pins v' + pinnedTags.join(', v') + ' but package.json is ' + version);

  const enginesNode = pkg.engines && pkg.engines.node;
  const enginesMajor = typeof enginesNode === 'string' ? /^(?:>=|\^|~)?\s*(\d+)/.exec(enginesNode) : null;
  const nvmrcMajor = /^v?(\d+)\s*$/m.exec(nvmrcText.trim());
  const dockerMajor = /^FROM\s+node:(\d+)\./m.exec(dockerfileText);
  record('Node engine declared and consistent (engines/.nvmrc/Dockerfile)',
    Boolean(enginesMajor && nvmrcMajor && dockerMajor) &&
      enginesMajor[1] === nvmrcMajor[1] && nvmrcMajor[1] === dockerMajor[1],
    'engines.node=' + enginesNode + ', .nvmrc=' + nvmrcText.trim() +
      ', Dockerfile base node:' + (dockerMajor ? dockerMajor[1] : '?') +
      ' — keep all three on the same Node major');
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node scripts/check-docs.js   # static docs/compose consistency checks');
    return 0;
  }

  const dockerSetup = read('docs/DOCKER_SETUP.md');
  const readme = read('README.md');
  const apiSource = readRouteSources();
  const dbSource = read('server/db.js');
  const composeText = read('compose.yaml');
  const dockerfileText = read('Dockerfile');

  checkEnvVars(dockerSetup);
  checkEndpoints(apiSource, dockerSetup, 'docs/DOCKER_SETUP.md');
  checkEndpoints(apiSource, readme, 'README.md');
  checkSchemaVersion(dbSource, dockerSetup, 'docs/DOCKER_SETUP.md');
  checkSchemaVersion(dbSource, readme, 'README.md');
  checkCompose(composeText);
  checkDockerfile(dockerfileText);
  checkSecurityWarning(dockerSetup, 'docs/DOCKER_SETUP.md');
  checkVersionCarriers(read('package.json'), read('package-lock.json'), readme,
    read('.nvmrc'), dockerfileText);

  let failures = 0;
  for (const r of results) {
    console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.detail ? ' — ' + r.detail : ''));
    if (!r.ok) failures += 1;
  }
  console.log(failures === 0
    ? '\nAll documentation checks passed.'
    : '\n' + failures + ' documentation check(s) failed.');
  return failures === 0 ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));