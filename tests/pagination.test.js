import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #39 acceptance: topology list endpoints are bounded (limit/offset,
// hard cap 500), the migration-v8 indexes exist, and EXPLAIN QUERY PLAN
// proves the edge OR-filter resolves over idx_edges_source/idx_edges_target
// (MULTI-INDEX OR) and the discovery last-run query uses the covering
// composite index — no full table scans. Plan strings below were captured
// from the real planner (Node 22 / node:sqlite), not guessed.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createTopologyStore } = require('../server/topology.js');

const cleanupDirs = [];
const cleanupDbs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function seededGraph(nodeCount, edgeCount) {
  const dir = tempDir('nodedeck-pagination-');
  const db = openDatabase(dir);
  cleanupDbs.push(db);
  runMigrations(db, MIGRATIONS);
  const now = new Date().toISOString();
  db.exec('BEGIN');
  for (let i = 0; i < nodeCount; i += 1) {
    db.prepare('INSERT INTO topology_nodes (id, name, kind, source, labels, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`n${i}`, `N${i}`, 'service', 'manual', '{}', '[]', now, now);
  }
  for (let i = 0; i < edgeCount; i += 1) {
    db.prepare('INSERT INTO topology_edges (id, source_node_id, target_node_id, relation, verified, evidence, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .run(`e${i}`, `n${i}`, `n${(i + 1) % nodeCount}`, 'depends_on', 0, now);
  }
  db.exec('COMMIT');
  return { db, topology: createTopologyStore(db) };
}

afterEach(() => {
  while (cleanupDbs.length) {
    try { cleanupDbs.pop().close(); } catch { /* already closed */ }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop(), { recursive: true, force: true });
  }
});

describe('migration v8 scale indexes', () => {
  it('schema upgrades to v8 and carries the three new indexes', () => {
    const { db } = seededGraph(5, 5);
    expect(getSchemaVersion(db)).toBe(13);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    expect(names).toContain('idx_edges_source');
    expect(names).toContain('idx_edges_target');
    expect(names).toContain('idx_discovery_run');
  });
});

describe('topology list bounding', () => {
  it('listNodes caps at 500 by default on a 600-node graph', () => {
    const { topology } = seededGraph(600, 600);
    expect(topology.listNodes()).toHaveLength(500);
  });

  it('explicit limit wins, oversized limits clamp to the cap', () => {
    const { topology } = seededGraph(600, 600);
    expect(topology.listNodes({ limit: '10' })).toHaveLength(10);
    expect(topology.listNodes({ limit: '99999' })).toHaveLength(500);
    expect(topology.listNodes({ limit: 'abc' })).toHaveLength(500);
  });

  it('offset pages through the graph and past-the-end yields empty', () => {
    const { topology } = seededGraph(600, 600);
    expect(topology.listNodes({ limit: '10', offset: '595' })).toHaveLength(5);
    expect(topology.listNodes({ limit: '10', offset: '700' })).toHaveLength(0);
  });

  it('tag filter narrows inside SQL and stays bounded together with limit', () => {
    const { db, topology } = seededGraph(600, 600);
    db.exec('BEGIN');
    for (let i = 0; i < 20; i += 1) {
      db.prepare('UPDATE topology_nodes SET tags = ? WHERE id = ?').run('["edge"]', `n${i * 3}`);
    }
    db.exec('COMMIT');
    const tagged = topology.listNodes({ tag: 'edge' });
    expect(tagged).toHaveLength(20);
    expect(tagged.every((n) => n.tags.includes('edge'))).toBe(true);
    expect(topology.listNodes({ tag: 'edge', limit: '5' })).toHaveLength(5);
  });

  it('listEdges caps at 500 and the nodeId filter touches only that node', () => {
    const { topology } = seededGraph(600, 600);
    expect(topology.listEdges()).toHaveLength(500);
    expect(topology.listEdges({ limit: '1' })).toHaveLength(1);
    const touching = topology.listEdges({ nodeId: 'n5' });
    // Chain graph: n5 appears in e4 (n4->n5) and e5 (n5->n6).
    expect(touching).toHaveLength(2);
    expect(touching.every((e) => e.sourceNodeId === 'n5' || e.targetNodeId === 'n5')).toBe(true);
  });
});

describe('query plans use the new indexes', () => {
  const edgeSql = "SELECT id, source_node_id AS sourceNodeId, target_node_id AS targetNodeId, relation, verified, evidence, created_at AS createdAt FROM topology_edges WHERE (source_node_id = ? OR target_node_id = ?) ORDER BY created_at, id LIMIT ? OFFSET ?";
  const discoverySql = "SELECT started_at FROM discovery_runs WHERE mode = 'run' AND status = 'ok' ORDER BY started_at DESC LIMIT 1";

  it('edge OR-filter resolves as MULTI-INDEX OR over both endpoint indexes', () => {
    const { db } = seededGraph(600, 600);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + edgeSql).all('n5', 'n5', 500, 0).map((r) => r.detail).join(' | ');
    expect(plan).toContain('MULTI-INDEX OR');
    expect(plan).toContain('idx_edges_source');
    expect(plan).toContain('idx_edges_target');
    expect(plan).not.toContain('SCAN topology_edges');
  });

  it('discovery last-run query uses the covering composite index, no scan', () => {
    const { db } = seededGraph(5, 5);
    db.exec('BEGIN');
    for (let i = 0; i < 50; i += 1) {
      db.prepare('INSERT INTO discovery_runs (id, mode, cidr, started_at, targets_scanned, found_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(`d${i}`, 'run', '10.0.0.0/24', new Date(Date.now() - i * 3600000).toISOString(), 256, '[]', 'ok');
    }
    db.exec('COMMIT');
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + discoverySql).all().map((r) => r.detail).join(' | ');
    expect(plan).toContain('COVERING INDEX idx_discovery_run');
    expect(plan).not.toContain('SCAN discovery_runs');
  });
});