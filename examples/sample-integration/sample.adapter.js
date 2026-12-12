'use strict';

// examples/sample-integration/sample.adapter.js — reference adapter for the
// NodeDeck SDK (issue #37). It demonstrates the whole adapter contract:
//   * reads only its granted, operator-supplied config (ctx.config.baseUrl),
//   * fetches through the capability-gated ctx.httpGet (timeout + size limits
//     and structured logging are enforced by the SDK, not by this file),
//   * returns the dashboard state taxonomy — never inventing states, and
//     degrading to 'unsupported' instead of throwing on odd payloads.
// Install it with sdk.installIntegration(); no core file changes are needed.

module.exports = {
  probe: async function (ctx) {
    const base = String(ctx.config.baseUrl).replace(/\/+$/, '');
    const res = await ctx.httpGet(base + '/status', { timeoutMs: 4000 });
    if (!res.ok) {
      return { state: 'down', summary: 'endpoint returned HTTP ' + res.status, details: [] };
    }
    const body = res.json;
    if (!body || typeof body !== 'object' || typeof body.status !== 'string') {
      return { state: 'unsupported', summary: 'payload shape not recognised', details: [] };
    }
    const details = [];
    if (typeof body.message === 'string') details.push({ label: 'message', value: body.message });
    return { state: body.status === 'ok' ? 'up' : 'degraded', summary: 'service reported ' + body.status, details };
  },
};