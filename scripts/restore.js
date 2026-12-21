'use strict';

// Restore CLI (issue #17, hardened by issue #79). Usage:
//   node scripts/restore.js <backup.db> [--data-dir DIR] [--allow-no-secrets]
// Issue #79 guards, all fail closed: refuse while the monitor port answers
// (writers would be orphaned), require a sha256 in the manifest (checksum-less
// backups are refused, never silently trusted), and snapshot the current DB
// before the overwrite so a bad restore stays undoable.
// Finds the sibling manifest (<same-stem>.json next to the snapshot), validates
// checksum + integrity + schema compatibility, refuses loudly when the backup
// bundles encrypted integration secrets but NODEDECK_SECRET_KEY is unset
// (unless --allow-no-secrets acknowledges the loss explicitly), then performs
// the atomic swap into the data dir. Exit codes: 0 ok, 1 validation/refusal.
// Exit codes: 0 ok, 1 validation/refusal.

const fs = require('node:fs');
const path = require('node:path');
const { MIGRATIONS } = require('../server/db.js');
const { validateBackup, assertSecretsAvailable, restoreBackup, probeMonitor } = require('../server/backup.js');

const REPO_ROOT = path.resolve(__dirname, '..');

// What this app can support: the highest migration version it knows about.
const CURRENT_SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);

function usage() {
  console.error('usage: node scripts/restore.js <backup.db> [--data-dir DIR] [--allow-no-secrets]');
}

function parseArgs(argv) {
  const options = { backupDb: null, dataDir: null, allowNoSecrets: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      options.dataDir = argv[i + 1];
      i += 1;
    } else if (arg === '--allow-no-secrets') {
      options.allowNoSecrets = true;
    } else if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg.startsWith('--')) {
      console.error('unknown argument: ' + arg);
      usage();
      process.exit(1);
    } else if (!options.backupDb) {
      options.backupDb = arg;
    } else {
      console.error('unexpected argument: ' + arg);
      usage();
      process.exit(1);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.backupDb) {
    usage();
    process.exit(1);
  }

  // Issue #79 live-instance guard: refuse while the monitor is running. A TCP
  // probe on the monitor port detects active writers; renaming over their open
  // SQLite handle orphans it. Fail closed on anything ambiguous.
  const monitor = await probeMonitor();
  if (monitor.live) {
    console.error('restore refused: a NodeDeck instance appears to be listening on ' + monitor.port +
      ' (' + monitor.detail + '). Stop the monitor before restoring — renaming over a live SQLite database orphans the writer handle.');
    process.exit(1);
  }

  const backupDb = path.resolve(options.backupDb);
  const dataDir = options.dataDir || process.env.NODEDECK_DATA_DIR || path.join(REPO_ROOT, 'data');
  const ext = path.extname(backupDb);
  const manifestPath = backupDb.slice(0, backupDb.length - ext.length) + '.json';
  if (!fs.existsSync(manifestPath)) {
    console.error('no manifest next to ' + backupDb + ' (expected ' + manifestPath + ')');
    process.exit(1);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    console.error('manifest unreadable: ' + error.message);
    process.exit(1);
  }

  // Secrets guard: refuse loudly unless the key is present or the operator
  // explicitly accepts restoring without secret availability. Secrets are
  // never silently lost.
  try {
    assertSecretsAvailable(manifest, { allowNoSecrets: options.allowNoSecrets });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  try {
    const validated = validateBackup(backupDb, manifest, { currentSchemaVersion: CURRENT_SCHEMA_VERSION });
    const summary = restoreBackup({ dbPath: backupDb, manifest: validated, dataDir });
    console.log(JSON.stringify(summary, null, 2));
    console.log('restored into ' + dataDir + ' — restart the instance to load the restored file.');
  } catch (error) {
    console.error('restore refused: ' + error.message);
    process.exit(1);
  }
}

try {
  main().catch((error) => {
    console.error('restore failed:', error.message);
    process.exit(1);
  });
} catch (error) {
  console.error('restore failed:', error.message);
  process.exit(1);
}