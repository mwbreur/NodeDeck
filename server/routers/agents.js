'use strict';

// Issue #95: controller-side administration of remote agents under
// /api/v1/agents — session-authenticated, admin-only mutations. The agent's
// own poll/report traffic lives in api.js (token-authenticated, before the
// session gate); this router is what operators use to enrol, approve, revoke,
// grant capabilities and queue jobs. Tokens are returned exactly once at
// enrollment and never listed again.

async function routeAgents(ctx) {
  const { req, res, deps, method, readOnly, sub, segments, allowAdmin, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.agentRegistry) {
    sendJson(res, 404, { error: 'Remote agent protocol is not wired' });
    return;
  }
  const registry = deps.agentRegistry;

  if (readOnly) {
    if (sub !== '') {
      sendJson(res, 404, { error: 'Unknown agents endpoint' });
      return;
    }
    sendJson(res, 200, { agents: registry.list(), protocolVersion: registry.AGENT_PROTOCOL_VERSION });
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, { error: 'Agents administration supports GET and POST only' });
    return;
  }
  if (!allowAdmin()) return;

  try {
    const body = await readJsonBody(req, maxBytes);

    if (sub === 'enroll') {
      const result = registry.enroll(body.name);
      audit('agent.enroll', result.name, {});
      sendJson(res, 200, result); // token shown once — never persisted
      return;
    }
    if (sub === 'jobs') {
      const result = registry.enqueue(body.agent, body.kind, body.payload, {
        ttlMs: Number.isFinite(Number(body.ttlMs)) ? Number(body.ttlMs) : undefined
      });
      audit('agent.enqueue', result.agent, { kind: result.kind });
      sendJson(res, 200, result);
      return;
    }
    // /api/v1/agents/<name>/<approve|revoke|capabilities>
    const name = segments[4];
    const op = segments[5];
    if (!name || !op) {
      sendJson(res, 404, { error: 'Unknown agents endpoint' });
      return;
    }
    if (op === 'approve') {
      sendJson(res, 200, registry.approve(name));
      return;
    }
    if (op === 'revoke') {
      sendJson(res, 200, registry.revoke(name));
      return;
    }
    if (op === 'capabilities') {
      const result = registry.grantCapabilities(name, body.capabilities);
      audit('agent.grant', result.name, { capabilities: result.capabilities });
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { error: 'Unknown agents endpoint' });
  } catch (error) {
    const status = error.code === 'UNKNOWN_AGENT' ? 404 : 400;
    sendJson(res, status, { error: error.code || 'AGENT_ERROR', message: error.message });
  }
}

module.exports = { routeAgents };