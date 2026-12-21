'use strict';

// Backup CLI (issue #17). Usage:
//   node scripts/backup.js [--out DIR] [--keep N]   create snapshot + manifest, prune to keep
//   node scripts/backup.js list                     table of existing backups
// Reads NODEDECK_DATA_DIR (default <repo>/data — same default as the server),
// NODEDECK_BACKUP_DIR (default <dataDir>/backups) and --keep (default 7).
// Run against a STOPPED instance or a copied database for a fully quiescent
// snapshot; VACUUM INTO is transactionally consistent even against a live WAL.

const path = require('node:path');
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createBackup, listBackups, pruneBackups } = require('../server/backup.js');

const REPO_ROOT = path.resolve(__dirname, '..');

function usage() {
  console.error('usage: node scripts/backup.js [--out DIR] [--keep N]');
  console.error('       node scripts/backup.js list');
}

function parseArgs(argv) {
  const options = { out: null, keep: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      options.out = argv[i + 1];
      i += 1;
    } else if (arg === '--keep') {
      options.keep = argv[i + 1]; // raw string — validated below (issue #79)
      i += 1;
    } else if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else {
      console.error('unknown argument: ' + arg);
      usage();
      process.exit(1);
    }
  }
  return options;
}

function printList(destDir) {
  const backups = listBackups(destDir);
  if (!backups.length) {
    console.log('no backups in ' + destDir);
    return;
  }
  console.log('CREATED AT            SCHEMA  SIZE(B)  SECRETS  APP       FILE');
  for (const backup of backups) {
    console.log(
      String(backup.createdAt).padEnd(20) + ' ' +
      String(backup.schemaVersion).padEnd(7) + ' ' +
      String(backup.sizeBytes).padEnd(8) + ' ' +
      String(backup.secretsIncluded ? 'yes' : 'no').padEnd(8) + ' ' +
      String(backup.appVersion || '-').padEnd(9) + ' ' +
      backup.dbFile
    );
  }
}

function main() {
  const argv = process.argv.slice(2);
  const dataDir = process.env.NODEDECK_DATA_DIR || path.join(REPO_ROOT, 'data');
  const destDir = process.env.NODEDECK_BACKUP_DIR || path.join(dataDir, 'backups');
  if (argv[0] === 'list') {
    printList(destDir);
    return;
  }
  const options = parseArgs(argv);
  const outDir = options.out || destDir;
  // Issue #79 fail closed: --keep must be an integer >= 1. The old fallback
  // (Number(keep)||0 style coercion) let 0/NaN through and pruned EVERYTHING,
  // including the snapshot about to be created. Reject before any work.
  let keep = 7;
  if (options.keep != null) {
    const parsed = Number(options.keep);
    if (!Number.isInteger(parsed) || parsed < 1) {
      console.error('--keep must be an integer >= 1 (got "' + options.keep + '") — refusing to run: pruning with keep < 1 would delete every backup');
      process.exit(1);
    }
    keep = parsed;
  }

  const db = openDatabase(dataDir);
  try {
    // Ensure the schema exists so snapshots of a fresh directory are valid.
    runMigrations(db, MIGRATIONS);
    const manifest = createBackup(db, { destDir: outDir, appVersion: require('../package.json').version });
    const deleted = pruneBackups(outDir, keep);
    console.log(JSON.stringify(manifest, null, 2));
    if (deleted.length) console.log('pruned: ' + deleted.join(', '));
    console.error('note: for a fully quiescent snapshot, run against a stopped instance or a copied database.');
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error('backup failed:', error.message);
  process.exit(1);
}