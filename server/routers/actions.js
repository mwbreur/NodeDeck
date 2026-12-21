'use strict';

// Issue #82: actions namespace extracted from server/api.js routeIssue19.
// Declared-actions list / get / prepare / execute. Role enforcement lives in
// the registry itself (per-action roles, confirm tokens). Issue #28: the
// registry writes every event class to the shared audit service injected into
// it at startup; audit-persistence failures surface as typed 503 errors
// (AUDIT_UNAVAILABLE / AUDIT_WRITE_FAILED) which moduleStatus maps in api.js,
// so this layer only requires a session.

async function routeActions(ctx) {
  const { res, deps, account, method, readOnly, segments, ip, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.actions) {
    sendJson(res, 404, { error: 'Action endpoints are not wired' });
    return;
  }
  if (readOnly && !segments[5]) {
    sendJson(res, 200, { actions: deps.actions.list() });
    return;
  }
  if (readOnly && segments[5]) {
    sendJson(res, 200, deps.actions.get(segments[4]));
    return;
  }
  if (method === 'POST' && segments[5] === 'prepare') {
    const body = await readJsonBody(ctx.req, maxBytes);
    const prepared = deps.actions.prepare(account, segments[4], body.params || {}, { ip });
    sendJson(res, 200, prepared);
    return;
  }
  if (method === 'POST' && segments[5] === 'execute') {
    const body = await readJsonBody(ctx.req, maxBytes);
    const result = await deps.actions.execute(account, segments[4], body.params || {}, body.confirmToken, { ip });
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, 404, { error: 'Unknown action endpoint' });
  return;
}

module.exports = { routeActions };