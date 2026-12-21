'use strict';

// Issue #82: rules namespace extracted from server/api.js routeIssue19.
// Event rules CRUD + evaluate + test-fire (#30) + outbox dead-letter
// visibility/requeue (#30, placed before the generic rule-list shortcut so
// /api/rules/outbox is not swallowed by it). Mutations need operator+.

async function routeRules(ctx) {
  const { res, deps, method, readOnly, sub, segments, allowOperator, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.rules) {
    sendJson(res, 404, { error: 'Rule endpoints are not wired' });
    return;
  }
  if (sub === 'evaluate' && method === 'POST') {
    if (!allowOperator()) return;
    const body = await readJsonBody(ctx.req, maxBytes);
    const dryRun = Boolean(body.dryRun);
    const serviceIdRaw = body.serviceId;
    const serviceId = serviceIdRaw != null && Number.isFinite(Number(serviceIdRaw)) ? Number(serviceIdRaw) : null;
    const result = deps.rules.evaluate({ dryRun, serviceId });
    audit('rule.evaluate', null, { dryRun });
    sendJson(res, 200, result);
    return;
  }
  // Issue #30: test-fire a single rule — would-fire results including
  // suppression reasons, computed WITHOUT firings or deliveries.
  if (sub === 'test-fire' && method === 'POST' && segments[5]) {
    if (!allowOperator()) return;
    const known = deps.rules.listRules().some((r) => r.id === segments[5]);
    if (!known) {
      sendJson(res, 404, { error: 'Unknown rule' });
      return;
    }
    const results = deps.rules.evaluate({ dryRun: true })
      .filter((entry) => entry.ruleId === segments[5]);
    audit('rule.test_fire', segments[5], {});
    sendJson(res, 200, { ruleId: segments[5], results });
    return;
  }
  // Issue #30: outbox dead-letter visibility + manual requeue. Placed
  // before the generic rule-list shortcut so /api/rules/outbox is not
  // swallowed by it.
  if (sub === 'outbox') {
    if (!deps.outbox) {
      sendJson(res, 404, { error: 'Outbox endpoints are not wired' });
      return;
    }
    if (method === 'GET') {
      if (!allowOperator()) return;
      sendJson(res, 200, { stats: deps.outbox.stats(), recent: deps.outbox.listRecent(50) });
      return;
    }
    if (method === 'POST' && segments[5] && segments[6] === 'requeue') {
      if (!allowOperator()) return;
      const result = deps.outbox.requeue(Number(segments[5]));
      if (!result) {
        sendJson(res, 404, { error: 'Unknown outbox row' });
        return;
      }
      audit('outbox.requeue', segments[5], result);
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { error: 'Unknown outbox endpoint' });
    return;
  }
  if (readOnly && !segments[5]) {
    sendJson(res, 200, { rules: deps.rules.listRules() });
    return;
  }
  if (method === 'POST' && !segments[5]) {
    if (!allowOperator()) return;
    const body = await readJsonBody(ctx.req, maxBytes);
    const rule = deps.rules.createRule(body);
    audit('rule.create', rule.id, { name: rule.name });
    sendJson(res, 201, rule);
    return;
  }
  if ((method === 'PATCH' || method === 'PUT') && segments[5]) {
    if (!allowOperator()) return;
    const body = await readJsonBody(ctx.req, maxBytes);
    const rule = deps.rules.updateRule(segments[5], body);
    audit('rule.update', segments[5]);
    sendJson(res, 200, rule);
    return;
  }
  if (method === 'DELETE' && segments[5]) {
    if (!allowOperator()) return;
    deps.rules.deleteRule(segments[5]);
    audit('rule.delete', segments[5]);
    sendJson(res, 200, { deleted: segments[5] });
    return;
  }
  sendJson(res, 404, { error: 'Unknown rule endpoint' });
  return;
}

module.exports = { routeRules };