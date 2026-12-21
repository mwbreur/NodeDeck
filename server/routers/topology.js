'use strict';

// Issue #82: topology namespace extracted from server/api.js routeIssue19.
// Nodes / edges / stats CRUD; mutations need operator+. Paging (limit/offset)
// is clamped inside the topology module itself.

async function routeTopology(ctx) {
  const { res, parsed, deps, method, readOnly, sub, segments, allowOperator, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.topology) {
    sendJson(res, 404, { error: 'Topology endpoints are not wired' });
    return;
  }
  if (sub === 'stats' && readOnly) {
    sendJson(res, 200, deps.topology.stats());
    return;
  }
  if (sub === 'nodes') {
    if (readOnly && !segments[5]) {
      const filters = {};
      for (const key of ['kind', 'source', 'q', 'tag']) {
        const value = parsed.searchParams.get(key);
        if (value !== null) filters[key] = value;
      }
      // Issue #39: bounded paging — limit/offset clamp inside the module.
      filters.limit = parsed.searchParams.get('limit');
      filters.offset = parsed.searchParams.get('offset');
      sendJson(res, 200, { nodes: deps.topology.listNodes(filters) });
      return;
    }
    if (readOnly && segments[5]) {
      sendJson(res, 200, deps.topology.getNode(segments[5]));
      return;
    }
    if (method === 'POST' && !segments[5]) {
      if (!allowOperator()) return;
      const body = await readJsonBody(ctx.req, maxBytes);
      const node = deps.topology.addNode(body);
      audit('topology.node.create', node.id, { name: node.name, kind: node.kind, source: node.source });
      sendJson(res, 201, node);
      return;
    }
    if ((method === 'PATCH' || method === 'PUT') && segments[5]) {
      if (!allowOperator()) return;
      const body = await readJsonBody(ctx.req, maxBytes);
      const node = deps.topology.updateNode(segments[5], body);
      audit('topology.node.update', segments[5]);
      sendJson(res, 200, node);
      return;
    }
    if (method === 'DELETE' && segments[5]) {
      if (!allowOperator()) return;
      deps.topology.deleteNode(segments[5]);
      audit('topology.node.delete', segments[5]);
      sendJson(res, 200, { deleted: segments[5] });
      return;
    }
    sendJson(res, 405, { error: 'Unsupported topology node operation' });
    return;
  }
  if (sub === 'edges') {
    if (readOnly && !segments[5]) {
      const filters = {};
      const nodeId = parsed.searchParams.get('nodeId');
      const relation = parsed.searchParams.get('relation');
      const verified = parsed.searchParams.get('verified');
      if (nodeId !== null) filters.nodeId = nodeId;
      if (relation !== null) filters.relation = relation;
      if (verified !== null) filters.verified = verified === 'true' || verified === '1';
      // Issue #39: bounded paging — limit/offset clamp inside the module.
      filters.limit = parsed.searchParams.get('limit');
      filters.offset = parsed.searchParams.get('offset');
      sendJson(res, 200, { edges: deps.topology.listEdges(filters) });
      return;
    }
    if (method === 'POST' && !segments[5]) {
      if (!allowOperator()) return;
      const body = await readJsonBody(ctx.req, maxBytes);
      const edge = deps.topology.addEdge(body);
      audit('topology.edge.create', edge.id, { relation: edge.relation, verified: edge.verified });
      sendJson(res, 201, edge);
      return;
    }
    if (method === 'DELETE' && segments[5]) {
      if (!allowOperator()) return;
      deps.topology.deleteEdge(segments[5]);
      audit('topology.edge.delete', segments[5]);
      sendJson(res, 200, { deleted: segments[5] });
      return;
    }
    sendJson(res, 405, { error: 'Unsupported topology edge operation' });
    return;
  }
  sendJson(res, 404, { error: 'Unknown topology endpoint' });
  return;
}

module.exports = { routeTopology };