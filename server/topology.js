'use strict';

// Topology graph repository for NodeDeck (issue #19) over the
// topology_nodes / topology_edges tables defined by migration v3. IDs are
// crypto.randomUUID(); labels and tags live in JSON TEXT columns and
// round-trip through stringify/parse. SQLite declares foreign keys but does
// not enforce them by default, so deleting a node cascades its edges
// manually inside a transaction. Errors follow the AuthError pattern from
// issue #16: an Error subclass carrying a machine-readable .code and an
// HTTP .status (NOT_FOUND 404, CONFLICT 409, INVALID_INPUT 400).

const crypto = require('node:crypto');

const KINDS = ['host', 'container', 'service', 'network', 'device', 'other'];
const SOURCES = ['manual', 'discovery', 'adapter'];
const RELATIONS = ['depends_on', 'connects_to', 'member_of', 'hosts'];
const NAME_MAX_LENGTH = 128;

// Issue #39: list endpoints are bounded so a large graph cannot produce an
// unbounded response. Default and hard cap are both 500 rows per page;
// offset pages through the remainder.
const LIST_DEFAULT_LIMIT = 500;
const LIST_MAX_LIMIT = 500;

function clampLimit(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT;
}

function clampOffset(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const NODE_COLUMNS =
  'id, name, kind, source, labels, tags, created_at AS createdAt, updated_at AS updatedAt';
const EDGE_COLUMNS =
  'id, source_node_id AS sourceNodeId, target_node_id AS targetNodeId, relation, ' +
  'verified, evidence, created_at AS createdAt';

class TopologyError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'TopologyError';
    this.code = code;
    this.status = status;
  }
}

function invalidInput(message) {
  return new TopologyError('INVALID_INPUT', message, 400);
}

function notFound(entity) {
  return new TopologyError('NOT_FOUND', entity + ' not found.', 404);
}

function conflict(message) {
  return new TopologyError('CONFLICT', message, 409);
}

function isoNow() {
  return new Date().toISOString();
}

function requireName(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > NAME_MAX_LENGTH) {
    throw invalidInput('Node name must be a non-empty string of at most ' + NAME_MAX_LENGTH + ' characters.');
  }
  return value.trim();
}

function requireEnum(value, allowed, field, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) {
    throw invalidInput(field + ' must be one of: ' + allowed.join(', ') + '.');
  }
  return value;
}

function requireLabels(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalidInput('labels must be a plain object.');
  }
  return value;
}

function requireTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string')) {
    throw invalidInput('tags must be an array of strings.');
  }
  return value;
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function toNode(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    source: row.source,
    labels: parseJson(row.labels, {}),
    tags: parseJson(row.tags, []),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toEdge(row) {
  return {
    id: row.id,
    sourceNodeId: row.sourceNodeId,
    targetNodeId: row.targetNodeId,
    relation: row.relation,
    verified: row.verified === 1, // stored 0/1, surfaced as boolean
    evidence: row.evidence,
    createdAt: row.createdAt
  };
}

function createTopologyStore(db) {
  function getNodeById(id) {
    if (typeof id !== 'string' || id.length === 0) throw notFound('Node');
    const row = db.prepare('SELECT ' + NODE_COLUMNS + ' FROM topology_nodes WHERE id = ?').get(id);
    if (!row) throw notFound('Node');
    return toNode(row);
  }

  function addNode(input) {
    const node = input || {};
    const name = requireName(node.name);
    const kind = requireEnum(node.kind, KINDS, 'kind', 'other');
    const source = requireEnum(node.source, SOURCES, 'source', 'manual');
    const labels = requireLabels(node.labels);
    const tags = requireTags(node.tags);

    if (db.prepare('SELECT 1 FROM topology_nodes WHERE name = ?').get(name)) {
      throw conflict('A node named "' + name + '" already exists.');
    }
    const id = crypto.randomUUID();
    const now = isoNow();
    try {
      db.prepare(
        'INSERT INTO topology_nodes (id, name, kind, source, labels, tags, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(id, name, kind, source, JSON.stringify(labels), JSON.stringify(tags), now, now);
    } catch (error) {
      // Race guard: the UNIQUE name constraint is the ultimate arbiter.
      if (String(error.message).includes('UNIQUE')) {
        throw conflict('A node named "' + name + '" already exists.');
      }
      throw error;
    }
    return getNodeById(id);
  }

  function listNodes(filters) {
    const options = filters || {};
    const clauses = [];
    const params = [];
    if (options.kind !== undefined && options.kind !== null) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }
    if (options.source !== undefined && options.source !== null) {
      clauses.push('source = ?');
      params.push(options.source);
    }
    if (typeof options.q === 'string' && options.q.length > 0) {
      // Escape LIKE metacharacters so user input cannot widen the match.
      clauses.push("name LIKE ? ESCAPE '\\'");
      params.push('%' + options.q.replace(/[%_]/g, (char) => '\\' + char) + '%');
    }
    if (typeof options.tag === 'string' && options.tag.length > 0) {
      // Issue #39: tag narrowing lives in SQL (json_each over the tags array
      // column) so LIMIT/OFFSET bound the page correctly instead of
      // filtering an unbounded result set after the fact.
      clauses.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)');
      params.push(options.tag);
    }
    const limit = clampLimit(options.limit);
    const offset = clampOffset(options.offset);
    const sql = 'SELECT ' + NODE_COLUMNS + ' FROM topology_nodes' +
      (clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '') +
      ' ORDER BY name, id LIMIT ? OFFSET ?';
    return db.prepare(sql).all(...params, limit, offset).map(toNode);
  }

  function getNode(idOrName) {
    const key = String(idOrName);
    const row = db.prepare('SELECT ' + NODE_COLUMNS + ' FROM topology_nodes WHERE id = ? OR name = ?').get(key, key);
    if (!row) throw notFound('Node');
    return toNode(row);
  }

  function updateNode(id, patch) {
    const current = getNodeById(id);
    const changes = patch || {};
    const assignments = [];
    const params = [];
    for (const field of Object.keys(changes)) {
      if (field === 'name') {
        const name = requireName(changes.name);
        const clash = db.prepare('SELECT id FROM topology_nodes WHERE name = ? AND id <> ?').get(name, id);
        if (clash) throw conflict('A node named "' + name + '" already exists.');
        assignments.push('name = ?');
        params.push(name);
      } else if (field === 'kind') {
        assignments.push('kind = ?');
        params.push(requireEnum(changes.kind, KINDS, 'kind', current.kind));
      } else if (field === 'source') {
        assignments.push('source = ?');
        params.push(requireEnum(changes.source, SOURCES, 'source', current.source));
      } else if (field === 'labels') {
        assignments.push('labels = ?');
        params.push(JSON.stringify(requireLabels(changes.labels)));
      } else if (field === 'tags') {
        assignments.push('tags = ?');
        params.push(JSON.stringify(requireTags(changes.tags)));
      } else {
        throw invalidInput('Unsupported node field: ' + field);
      }
    }
    if (assignments.length === 0) return current;
    assignments.push('updated_at = ?');
    params.push(isoNow());
    db.prepare('UPDATE topology_nodes SET ' + assignments.join(', ') + ' WHERE id = ?').run(...params, id);
    return getNodeById(id);
  }

  function deleteNode(id) {
    getNodeById(id); // 404 when the node is missing
    db.exec('BEGIN');
    try {
      // FKs are not enforced by default — cascade edges manually.
      db.prepare('DELETE FROM topology_edges WHERE source_node_id = ? OR target_node_id = ?').run(id, id);
      db.prepare('DELETE FROM topology_nodes WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return undefined;
  }

  function addEdge(input) {
    const edge = input || {};
    getNodeById(edge.sourceNodeId); // NOT_FOUND when either endpoint is missing
    getNodeById(edge.targetNodeId);
    if (!RELATIONS.includes(edge.relation)) {
      throw invalidInput('relation must be one of: ' + RELATIONS.join(', ') + '.');
    }
    let verified = false; // INFERRED relationships default to verified:false
    if (edge.verified !== undefined && edge.verified !== null) {
      if (typeof edge.verified !== 'boolean') {
        throw invalidInput('verified must be a boolean.');
      }
      verified = edge.verified;
    }
    if (edge.evidence !== undefined && edge.evidence !== null && typeof edge.evidence !== 'string') {
      throw invalidInput('evidence must be a string.');
    }

    const duplicate = db.prepare(
      'SELECT id FROM topology_edges WHERE source_node_id = ? AND target_node_id = ? AND relation = ?'
    ).get(edge.sourceNodeId, edge.targetNodeId, edge.relation);
    if (duplicate) throw conflict('That edge already exists.');

    const id = crypto.randomUUID();
    const now = isoNow();
    try {
      db.prepare(
        'INSERT INTO topology_edges (id, source_node_id, target_node_id, relation, verified, evidence, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, edge.sourceNodeId, edge.targetNodeId, edge.relation, verified ? 1 : 0,
        edge.evidence === undefined || edge.evidence === null ? null : edge.evidence, now);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) {
        throw conflict('That edge already exists.');
      }
      throw error;
    }
    const row = db.prepare('SELECT ' + EDGE_COLUMNS + ' FROM topology_edges WHERE id = ?').get(id);
    return toEdge(row);
  }

  function listEdges(filters) {
    const options = filters || {};
    const clauses = [];
    const params = [];
    if (typeof options.nodeId === 'string' && options.nodeId.length > 0) {
      clauses.push('(source_node_id = ? OR target_node_id = ?)');
      params.push(options.nodeId, options.nodeId);
    }
    if (options.relation !== undefined && options.relation !== null) {
      if (!RELATIONS.includes(options.relation)) {
        throw invalidInput('relation must be one of: ' + RELATIONS.join(', ') + '.');
      }
      clauses.push('relation = ?');
      params.push(options.relation);
    }
    if (options.verified !== undefined && options.verified !== null) {
      if (typeof options.verified !== 'boolean') {
        throw invalidInput('verified filter must be a boolean.');
      }
      clauses.push('verified = ?');
      params.push(options.verified ? 1 : 0);
    }
    const sql = 'SELECT ' + EDGE_COLUMNS + ' FROM topology_edges' +
      (clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '') +
      ' ORDER BY created_at, id LIMIT ? OFFSET ?';
    // Issue #39: bounded paging; the nodeId OR-filter resolves over
    // idx_edges_source / idx_edges_target (migration v8).
    const limit = clampLimit(options.limit);
    const offset = clampOffset(options.offset);
    return db.prepare(sql).all(...params, limit, offset).map(toEdge);
  }

  function deleteEdge(id) {
    const row = db.prepare('SELECT id FROM topology_edges WHERE id = ?').get(id);
    if (!row) throw notFound('Edge');
    db.prepare('DELETE FROM topology_edges WHERE id = ?').run(id);
    return undefined;
  }

  function stats() {
    const nodes = db.prepare('SELECT COUNT(*) AS count FROM topology_nodes').get().count;
    const edges = db.prepare('SELECT COUNT(*) AS count FROM topology_edges').get().count;
    const verifiedEdges = db.prepare('SELECT COUNT(*) AS count FROM topology_edges WHERE verified = 1').get().count;
    const byKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
    for (const row of db.prepare('SELECT kind, COUNT(*) AS count FROM topology_nodes GROUP BY kind').all()) {
      byKind[row.kind] = row.count;
    }
    const bySource = Object.fromEntries(SOURCES.map((source) => [source, 0]));
    for (const row of db.prepare('SELECT source, COUNT(*) AS count FROM topology_nodes GROUP BY source').all()) {
      bySource[row.source] = row.count;
    }
    return { nodes, edges, verifiedEdges, inferredEdges: edges - verifiedEdges, byKind, bySource };
  }

  return { addNode, listNodes, getNode, updateNode, deleteNode, addEdge, listEdges, deleteEdge, stats };
}

module.exports = { createTopologyStore, TopologyError, KINDS, SOURCES, RELATIONS };