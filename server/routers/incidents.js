'use strict';

// Issue #82: incidents namespace extracted from server/api.js routeIssue19.
// Issue #35 lifecycle: lists incidents, exposes one with events/links, runs
// acknowledge/assign/annotate/resolve/reopen (operator+), reports uptime over
// a window, exports CSV/JSON and prunes by retention (admin). Derivation runs
// from the scheduler hook, not this surface.

async function routeIncidents(ctx) {
  const { res, parsed, deps, account, method, readOnly, sub, segments, allowOperator, allowAdmin, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.incidents) {
    sendJson(res, 404, { error: 'Incident endpoints are not wired' });
    return;
  }
  const query = parsed.searchParams;
  if (readOnly) {
    if (sub === 'report' && segments[5] === 'uptime') {
      sendJson(res, 200, deps.incidents.uptimeReport(query.get('from'), query.get('to')));
      return;
    }
    if (sub === 'export') {
      const format = query.get('format') || 'json';
      const serviceIdRaw = query.get('serviceId');
      const filters = serviceIdRaw != null && /^\d+$/.test(serviceIdRaw) ? { serviceId: Number(serviceIdRaw) } : {};
      const out = deps.incidents.exportIncidents(format, filters);
      res.writeHead(200, {
        'Content-Type': out.contentType + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(out.body);
      return;
    }
    if (!sub) {
      const filters = {};
      const serviceIdRaw = query.get('serviceId');
      if (serviceIdRaw != null && /^\d+$/.test(serviceIdRaw)) filters.serviceId = Number(serviceIdRaw);
      if (query.get('status')) filters.status = query.get('status');
      if (query.get('from')) filters.from = query.get('from');
      if (query.get('to')) filters.to = query.get('to');
      if (query.get('limit')) filters.limit = query.get('limit');
      sendJson(res, 200, { incidents: deps.incidents.listIncidents(filters) });
      return;
    }
    const found = deps.incidents.getIncident(sub);
    if (!found) {
      sendJson(res, 404, { error: 'Incident not found' });
      return;
    }
    sendJson(res, 200, found);
    return;
  }
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'Incident endpoints support GET reads and POST lifecycle operations only' });
    return;
  }
  if (!allowOperator()) return;
  if (sub === 'prune' && !segments[5]) {
    if (!allowAdmin()) return;
    const result = deps.incidents.pruneIncidents();
    audit('incident.prune', null, result);
    sendJson(res, 200, result);
    return;
  }
  if (segments[5] && segments[6]) {
    const id = segments[5];
    const action = segments[6];
    if (action === 'acknowledge' || action === 'resolve' || action === 'reopen') {
      const row = action === 'acknowledge'
        ? deps.incidents.acknowledge(id, account.username)
        : action === 'resolve'
          ? deps.incidents.resolve(id, account.username)
          : deps.incidents.reopen(id, account.username);
      sendJson(res, 200, row);
      return;
    }
    const body = await readJsonBody(ctx.req, maxBytes);
    if (action === 'assign') {
      sendJson(res, 200, deps.incidents.assign(id, account.username, body.assignee));
      return;
    }
    if (action === 'annotate') {
      sendJson(res, 200, deps.incidents.annotate(id, account.username, body.note));
      return;
    }
  }
  sendJson(res, 404, { error: 'Unknown incident endpoint' });
  return;
}

module.exports = { routeIncidents };