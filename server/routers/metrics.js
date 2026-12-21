'use strict';

// Issue #82: metrics namespace extracted from server/api.js routeIssue19.
// Issue #33 host metrics: reads expose latest values, tiered history and
// cached negotiated capabilities for any authenticated session; mutations
// (operator+) run a manual collection against an agent endpoint and the
// aggregate/prune maintenance pass. Sensor values stay NULL when unavailable
// — never coerced to zero.

async function routeMetrics(ctx) {
  const { res, parsed, deps, method, readOnly, sub, segments, allowOperator, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.metrics) {
    sendJson(res, 503, { error: 'Metrics endpoints are not wired' });
    return;
  }
  const query = parsed.searchParams;
  if (readOnly) {
    if (sub === 'latest') {
      const serviceId = query.get('service');
      sendJson(res, 200, { service: serviceId, metrics: deps.metrics.latest(serviceId) });
      return;
    }
    if (sub === 'history') {
      const tier = query.get('tier') || 'raw';
      const points = deps.metrics.history(query.get('service'), query.get('metric'), { tier, limit: query.get('limit'), sinceIso: query.get('since') });
      sendJson(res, 200, { service: query.get('service'), metric: query.get('metric'), tier, points });
      return;
    }
    if (sub === 'capabilities') {
      sendJson(res, 200, { service: query.get('service'), capabilities: deps.metrics.capabilities(query.get('service')) });
      return;
    }
    sendJson(res, 404, { error: 'Unknown metrics endpoint' });
    return;
  }
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'Metrics endpoints support GET reads and POST collect/downsample only' });
    return;
  }
  if (!allowOperator()) return;
  if (sub === 'collect' && !segments[5]) {
    const body = await readJsonBody(ctx.req, maxBytes);
    const result = await deps.metrics.collect(body.serviceId, body.baseUrl);
    audit('metrics.collect', String(body.serviceId || ''), result);
    sendJson(res, 200, result);
    return;
  }
  if (sub === 'downsample' && !segments[5]) {
    const body = await readJsonBody(ctx.req, maxBytes);
    const result = deps.metrics.downsample(body.nowIso || new Date().toISOString());
    audit('metrics.downsample', null, result);
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, 404, { error: 'Unknown metrics endpoint' });
  return;
}

module.exports = { routeMetrics };