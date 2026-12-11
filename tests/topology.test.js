import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #19 acceptance: topology node/edge CRUD, JSON labels/tags round-trip,
// manual edge cascade on delete, verified vs inferred distinction, and
// NOT_FOUND/CONFLICT errors following the AuthError pattern.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createTopologyStore, TopologyError } = require('../server/topology.js');

const cleanup = [];

afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-topology-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  cleanup.push({ db, dir });
  return { db, topology: createTopologyStore(db) };
}

function expectTopologyError(fn, code, status) {
  try {
    fn();
    expect.unreachable('expected a TopologyError');
  } catch (error) {
    expect(error).toBeInstanceOf(TopologyError);
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
  }
}

describe('topology nodes', () => {
  it('addNode generates a UUID, applies defaults and round-trips labels/tags through JSON', () => {
    const { topology } = openTemp();
    const node = topology.addNode({
      name: 'router',
      kind: 'network',
      source: 'manual',
      labels: { site: 'homelab', role: 'gateway' },
      tags: ['core', 'edge']
    });
    expect(node.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(node.name).toBe('router');
    expect(node.kind).toBe('network');
    expect(node.source).toBe('manual');
    expect(node.labels).toEqual({ site: 'homelab', role: 'gateway' });
    expect(node.tags).toEqual(['core', 'edge']);
    expect(typeof node.createdAt).toBe('string');
    expect(node.updatedAt).toBe(node.createdAt);

    // Defaults: kind 'other', source 'manual', empty labels/tags.
    const bare = topology.addNode({ name: 'sensor' });
    expect(bare.kind).toBe('other');
    expect(bare.source).toBe('manual');
    expect(bare.labels).toEqual({});
    expect(bare.tags).toEqual([]);
  });

  it('rejects invalid kinds, sources, labels and tags with INVALID_INPUT (400)', () => {
    const { topology } = openTemp();
    expectTopologyError(() => topology.addNode({ name: 'x', kind: 'planet' }), 'INVALID_INPUT', 400);
    expectTopologyError(() => topology.addNode({ name: 'x', source: 'magic' }), 'INVALID_INPUT', 400);
    expectTopologyError(() => topology.addNode({ name: '' }), 'INVALID_INPUT', 400);
    expectTopologyError(() => topology.addNode({ name: 'x', labels: ['nope'] }), 'INVALID_INPUT', 400);
    expectTopologyError(() => topology.addNode({ name: 'x', tags: [1, 2] }), 'INVALID_INPUT', 400);
    expect(topology.listNodes()).toHaveLength(0);
  });

  it('refuses duplicate node names with CONFLICT (409)', () => {
    const { topology } = openTemp();
    topology.addNode({ name: 'dup' });
    expectTopologyError(() => topology.addNode({ name: 'dup' }), 'CONFLICT', 409);
    expectTopologyError(() => topology.addNode({ name: ' dup ' }), 'CONFLICT', 409); // trimmed clash
    expect(topology.listNodes()).toHaveLength(1);
  });

  it('listNodes filters by kind, source, tag and case-insensitive q', () => {
    const { topology } = openTemp();
    topology.addNode({ name: 'Alpha', kind: 'host', source: 'manual', tags: ['vm'] });
    topology.addNode({ name: 'beta', kind: 'container', source: 'discovery', tags: ['docker', 'vm'] });
    topology.addNode({ name: 'Gamma', kind: 'service', source: 'adapter' });

    expect(topology.listNodes({ kind: 'host' }).map((n) => n.name)).toEqual(['Alpha']);
    expect(topology.listNodes({ source: 'discovery' }).map((n) => n.name)).toEqual(['beta']);
    expect(topology.listNodes({ tag: 'vm' }).map((n) => n.name)).toEqual(['Alpha', 'beta']);
    expect(topology.listNodes({ q: 'alp' }).map((n) => n.name)).toEqual(['Alpha']);
    expect(topology.listNodes({ q: '%' })).toHaveLength(0); // LIKE metacharacters escaped
    // ORDER BY name uses SQLite BINARY collation: uppercase before lowercase.
    expect(topology.listNodes().map((n) => n.name)).toEqual(['Alpha', 'Gamma', 'beta']);
  });

  it('getNode resolves by id or name and throws NOT_FOUND (404) otherwise', () => {
    const { topology } = openTemp();
    const node = topology.addNode({ name: 'nas' });
    expect(topology.getNode(node.id).id).toBe(node.id);
    expect(topology.getNode('nas').id).toBe(node.id);
    expectTopologyError(() => topology.getNode('ghost'), 'NOT_FOUND', 404);
    expectTopologyError(() => topology.getNode(node.id.slice(0, 4)), 'NOT_FOUND', 404);
  });

  it('updateNode patches fields, bumps updated_at and conflicts on renamed duplicates', () => {
    const { topology } = openTemp();
    const node = topology.addNode({ name: 'old-name', tags: ['a'] });
    const updated = topology.updateNode(node.id, {
      name: 'new-name',
      kind: 'device',
      labels: { rack: 'B2' },
      tags: ['b']
    });
    expect(updated.name).toBe('new-name');
    expect(updated.kind).toBe('device');
    expect(updated.labels).toEqual({ rack: 'B2' });
    expect(updated.tags).toEqual(['b']);
    expect(updated.updatedAt >= node.createdAt).toBe(true);
    expectTopologyError(() => topology.getNode('old-name'), 'NOT_FOUND', 404); // renamed away

    // Renaming onto an existing name conflicts.
    topology.addNode({ name: 'taken' });
    expectTopologyError(() => topology.updateNode(updated.id, { name: 'taken' }), 'CONFLICT', 409);
    expectTopologyError(() => topology.updateNode(node.id, { bogus: 1 }), 'INVALID_INPUT', 400);
    expectTopologyError(() => topology.updateNode('missing-id', { name: 'x' }), 'NOT_FOUND', 404);
  });
});

describe('topology edges', () => {
  function twoNodes(topology) {
    const a = topology.addNode({ name: 'web' });
    const b = topology.addNode({ name: 'db' });
    return { a, b };
  }

  it('addEdge validates endpoints and relation, defaulting verified to false (inferred)', () => {
    const { topology } = openTemp();
    const { a, b } = twoNodes(topology);
    const inferred = topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on' });
    expect(inferred.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(inferred.verified).toBe(false); // INFERRED stays distinguishable
    expect(inferred.evidence).toBeNull();

    const confirmed = topology.addEdge({
      sourceNodeId: b.id, targetNodeId: a.id, relation: 'connects_to',
      verified: true, evidence: 'probe 2024-01-01'
    });
    expect(confirmed.verified).toBe(true);
    expect(confirmed.evidence).toBe('probe 2024-01-01');

    expectTopologyError(
      () => topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'smells_like' }),
      'INVALID_INPUT', 400);
    expectTopologyError(
      () => topology.addEdge({ sourceNodeId: 'ghost', targetNodeId: b.id, relation: 'hosts' }),
      'NOT_FOUND', 404);
    expectTopologyError(
      () => topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on', verified: 'yes' }),
      'INVALID_INPUT', 400);
  });

  it('duplicate edges conflict (409) thanks to the UNIQUE constraint', () => {
    const { topology } = openTemp();
    const { a, b } = twoNodes(topology);
    topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on' });
    expectTopologyError(
      () => topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on', verified: true }),
      'CONFLICT', 409);
    // A different relation between the same pair is allowed.
    topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'connects_to' });
    expect(topology.listEdges()).toHaveLength(2);
  });

  it('listEdges filters by nodeId (either end), verified and relation', () => {
    const { topology } = openTemp();
    const { a, b } = twoNodes(topology);
    const c = topology.addNode({ name: 'app' });
    topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on' }); // inferred
    topology.addEdge({ sourceNodeId: c.id, targetNodeId: a.id, relation: 'depends_on', verified: true });
    topology.addEdge({ sourceNodeId: b.id, targetNodeId: c.id, relation: 'connects_to' });

    expect(topology.listEdges({ nodeId: a.id })).toHaveLength(2); // both directions count
    expect(topology.listEdges({ nodeId: c.id })).toHaveLength(2);
    expect(topology.listEdges({ verified: true })).toHaveLength(1);
    expect(topology.listEdges({ verified: false })).toHaveLength(2);
    expect(topology.listEdges({ relation: 'connects_to' })).toHaveLength(1);
    expectTopologyError(() => topology.listEdges({ relation: 'bogus' }), 'INVALID_INPUT', 400);
  });

  it('deleteEdge removes one edge and 404s on unknown ids', () => {
    const { topology } = openTemp();
    const { a, b } = twoNodes(topology);
    const edge = topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'hosts' });
    topology.deleteEdge(edge.id);
    expect(topology.listEdges()).toHaveLength(0);
    expectTopologyError(() => topology.deleteEdge(edge.id), 'NOT_FOUND', 404);
  });
});

describe('topology cascade and stats', () => {
  it('deleteNode cascades its edges in both directions inside a transaction', () => {
    const { db, topology } = openTemp();
    const a = topology.addNode({ name: 'a' });
    const b = topology.addNode({ name: 'b' });
    const c = topology.addNode({ name: 'c' });
    topology.addEdge({ sourceNodeId: a.id, targetNodeId: b.id, relation: 'depends_on' });
    topology.addEdge({ sourceNodeId: c.id, targetNodeId: a.id, relation: 'connects_to', verified: true });
    topology.addEdge({ sourceNodeId: b.id, targetNodeId: c.id, relation: 'member_of' });

    topology.deleteNode(a.id);
    expect(topology.listNodes().map((n) => n.name)).toEqual(['b', 'c']);
    expect(topology.listEdges()).toHaveLength(1); // only b->c survives
    expect(topology.listEdges({ nodeId: b.id })).toHaveLength(1);
    expectTopologyError(() => topology.deleteNode(a.id), 'NOT_FOUND', 404);
    // Raw table check: no orphan edge rows remain.
    expect(db.prepare('SELECT COUNT(*) AS count FROM topology_edges').get().count).toBe(1);
  });

  it('stats reports node/edge totals and the verified vs inferred split', () => {
    const { topology } = openTemp();
    topology.addNode({ name: 'h1', kind: 'host', source: 'manual' });
    topology.addNode({ name: 'h2', kind: 'host', source: 'discovery' });
    topology.addNode({ name: 'svc', kind: 'service', source: 'adapter' });
    const nodes = topology.listNodes();
    const byName = Object.fromEntries(nodes.map((n) => [n.name, n]));
    topology.addEdge({ sourceNodeId: byName.h1.id, targetNodeId: byName.svc.id, relation: 'depends_on' });
    topology.addEdge({ sourceNodeId: byName.h2.id, targetNodeId: byName.svc.id, relation: 'depends_on', verified: true });
    topology.addEdge({ sourceNodeId: byName.h1.id, targetNodeId: byName.h2.id, relation: 'connects_to' });

    const stats = topology.stats();
    expect(stats.nodes).toBe(3);
    expect(stats.edges).toBe(3);
    expect(stats.verifiedEdges).toBe(1);
    expect(stats.inferredEdges).toBe(2);
    expect(stats.byKind).toMatchObject({ host: 2, service: 1, container: 0 });
    expect(stats.bySource).toMatchObject({ manual: 1, discovery: 1, adapter: 1 });
  });
});