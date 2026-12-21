'use strict';

// Issue #82: discovery namespace extracted from server/api.js routeIssue19.
// Allowlist read, preview (operator+) and run (admin-only).

async function routeDiscovery(ctx) {
  const { res, deps, method, readOnly, sub, allowOperator, allowAdmin, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.discovery) {
    sendJson(res, 404, { error: 'Discovery endpoints are not wired' });
    return;
  }
  if (sub === 'allowlist' && readOnly) {
    sendJson(res, 200, {
      enabled: deps.discovery.isEnabled(),
      allowlist: deps.discovery.allowlist(),
      ports: deps.discovery.DEFAULT_PORTS,
      maxTargets: deps.discovery.MAX_TARGETS
    });
    return;
  }
  if (sub === 'preview' && method === 'POST') {
    if (!allowOperator()) return;
    const body = await readJsonBody(ctx.req, maxBytes);
    const result = deps.discovery.preview(String(body.cidr || ''));
    audit('discovery.preview', String(body.cidr || '') || null);
    sendJson(res, 200, result);
    return;
  }
  if (sub === 'run' && method === 'POST') {
    if (!allowAdmin()) return;
    const body = await readJsonBody(ctx.req, maxBytes);
    const result = await deps.discovery.run(String(body.cidr || ''));
    audit('discovery.run', String(body.cidr || '') || null);
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, 404, { error: 'Unknown discovery endpoint' });
  return;
}

module.exports = { routeDiscovery };