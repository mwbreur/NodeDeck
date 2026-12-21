'use strict';

// Issue #82: assistant namespace extracted from the server/api.js routeIssue19
// if-chain. Status / settings / ask / capacity / proposals / selftest approvals
// / feedback. The issue #78 per-username sliding-window limiter covers every
// surface that does real work or fans out requests.

async function routeAssistant(ctx) {
  const { req, res, parsed, deps, account, readOnly, sub, segments, allowOperator, allowAdmin, audit, sendJson, readJsonBody } = ctx;
  if (!deps.assistant) {
    sendJson(res, 404, { error: 'Assistant endpoints are not wired' });
    return;
  }
  const { providers, tools, proposals, capacity, approvals, rateLimit, feedback } = deps.assistant;

  // Issue #78: the per-username sliding-window limiter must cover every
  // assistant surface that does real work or fans out requests — ask,
  // capacity (fans out HTTP per invocation) and proposals/* (apply writes
  // service config). One shared key per username across all of them.
  const rateGate = () => {
    if (!rateLimit) return true;
    const rl = rateLimit.consume(account.username);
    if (!rl.allowed) {
      sendJson(res, 429, { error: 'RATE_LIMITED', retryAfterMs: rl.retryAfterMs });
      return false;
    }
    return true;
  };

  if (sub === 'status' && readOnly) {
    const status = providers.status();
    sendJson(res, 200, {
      enabled: status.enabled,
      mode: status.mode,
      model: status.model,
      baseUrl: status.baseUrl,
      apiKeyConfigured: status.apiKeyConfigured,
      provider: status.mode === 'ollama' ? 'ollama' : status.mode === 'openai' ? 'openai-compatible' : null,
      scope: status.scope,
      remoteDisclosureAccepted: status.remoteDisclosureAccepted,
      disclosure: providers.remoteDisclosure(),
      diagnosticsEnabled: true
    });
    return;
  }

  if (sub === 'settings') {
    if (readOnly) {
      sendJson(res, 200, providers.getSettings());
      return;
    }
    if (!allowAdmin()) return;
    const body = await readJsonBody(req, 8192);
    // Issue #66: revocable remote-disclosure consent. revokeRemoteDisclosure
    // deletes the persisted acceptance outright; acceptRemoteDisclosure=false
    // inside setSettings clears it the same way. Remote requests then fail
    // closed until the disclosure is accepted again. Consent changes are
    // audited separately from generic settings updates.
    const settings = providers.setSettings(body);
    if (body.revokeRemoteDisclosure === true) {
      const disclosure = providers.revokeRemoteDisclosure();
      audit('assistant.disclosure.revoked', null, { mode: settings.mode });
      sendJson(res, 200, { settings, revoked: true, disclosure });
      return;
    }
    audit('assistant.settings.updated', null, { mode: settings.mode });
    if (body.acceptRemoteDisclosure === true) {
      audit('assistant.disclosure.accepted', null, { mode: settings.mode });
    } else if (body.acceptRemoteDisclosure === false) {
      audit('assistant.disclosure.revoked', null, { mode: settings.mode });
    }
    const reply = Object.assign({}, settings);
    if (body.acceptRemoteDisclosure !== undefined || body.revokeRemoteDisclosure !== undefined) {
      reply.disclosure = providers.remoteDisclosure();
    }
    sendJson(res, 200, reply);
    return;
  }

  if (sub === 'ask' && !readOnly) {
    if (!allowOperator()) return;
    if (!rateGate()) return;
    const body = await readJsonBody(req, 4096);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      sendJson(res, 400, { error: 'INVALID_INPUT', message: 'message must be a non-empty string.' });
      return;
    }
    try {
      const agent = providers.buildAgent(tools, { approvals });
      if (!agent) {
        sendJson(res, 409, { error: 'ASSISTANT_DISABLED', message: 'The assistant is disabled; configure a provider first.' });
        return;
      }
      const answer = await agent.ask({ message, userRole: account.role, actor: account.username });
      audit('assistant.ask', null, { mode: providers.getSettings().mode, toolCallsUsed: answer.toolCallsUsed });
      sendJson(res, 200, answer);
    } catch (error) {
      sendJson(res, error && error.status ? error.status : 500, {
        error: error && error.code ? error.code : 'ASSISTANT_ERROR',
        message: error && error.message ? error.message : 'Assistant request failed.'
      });
    }
    return;
  }

  if (sub === 'capacity' && readOnly) {
    if (!allowOperator()) return;
    if (!rateGate()) return; // Issue #78: capacity fans out HTTP per invocation.
    const settings = providers.getSettings();
    let apiKey = null;
    if (settings.apiKeyConfigured && deps.vault) {
      try { apiKey = deps.vault.decrypt(providers.API_KEY_VAULT_NAME); } catch { apiKey = null; }
    }
    // Issue #81: one shared flow (profile -> assign -> provider check ->
    // installed-model probes -> report) so API and CLI reports agree.
    const result = await capacity.buildCapacityReport({
      mode: settings.mode === 'openai' ? 'openai' : 'ollama',
      baseUrl: settings.baseUrl,
      apiKey
    });
    sendJson(res, 200, result.report);
    return;
  }

  if (sub === 'proposals') {
    const action = segments[5];
    if (action === 'preview' && !readOnly) {
      if (!allowOperator()) return;
      if (!rateGate()) return;
      const body = await readJsonBody(req, 16384);
      const cidr = typeof body.cidr === 'string' ? body.cidr : '';
      const found = Array.isArray(body.found) ? body.found : [];
      try {
        const result = proposals.preview({ cidr, found });
        audit('assistant.proposal.previewed', result.proposalHash, { cidr, proposed: result.diff.length });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'PROPOSAL_ERROR',
          message: error && error.message ? error.message : 'Proposal preview failed.'
        });
      }
      return;
    }
    if (action === 'approve' && !readOnly) {
      // Issue #78: minting a confirmation token authorizes a service-config
      // write, so approve AND apply both require admin (the safer split:
      // operators may preview but never authorize or perform the write).
      // This also keeps the token's actor binding coherent end to end.
      if (!allowAdmin()) return;
      if (!rateGate()) return;
      const body = await readJsonBody(req, 4096);
      try {
        const result = proposals.approve({ proposalHash: body.proposalHash, actor: account.username });
        audit('assistant.proposal.approved', body.proposalHash, { actor: account.username });
        sendJson(res, 200, { token: result.token, expiresAt: result.expiresAt });
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'PROPOSAL_ERROR',
          message: error && error.message ? error.message : 'Proposal approve failed.'
        });
      }
      return;
    }
    if (action === 'apply' && !readOnly) {
      // Issue #78: applying writes service configuration — admin-only,
      // rate-limited like every other mutating assistant surface.
      if (!allowAdmin()) return;
      if (!rateGate()) return;
      const body = await readJsonBody(req, 4096);
      try {
        const result = await proposals.apply({
          proposalHash: body.proposalHash,
          confirmToken: body.confirmToken,
          actor: account.username,
          role: account.role // defense in depth: assistantProposals re-checks
        });
        audit('assistant.proposal.applied', result.proposalHash, { added: result.applied });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'PROPOSAL_ERROR',
          message: error && error.message ? error.message : 'Proposal apply failed.'
        });
      }
      return;
    }
    sendJson(res, 404, { error: 'Unknown assistant proposals action' });
    return;
  }

  // --- Issue #64: server-verified approval flow for privileged tools ---
  // Approvals are minted server-side and stored in `meta`; the agent never
  // takes an approval flag from model arguments. Admin approves, operator
  // reads status, admin can revoke (kill switch).
  if (sub === 'selftest') {
    if (!approvals) {
      sendJson(res, 503, { error: 'Approvals are not wired' });
      return;
    }
    const action = segments[5];
    if (action === 'approve' && !readOnly) {
      if (!allowAdmin()) return;
      const body = await readJsonBody(req, 4096);
      const target = typeof body.action === 'string' && body.action.trim() !== ''
        ? body.action.trim() : 'run_selftest';
      try {
        const result = approvals.approve({ action: target, actor: account.username, role: account.role });
        audit('assistant.selftest.approved', target, { actor: account.username, role: account.role });
        sendJson(res, 200, { action: result.action, expiresAt: result.expiresAt });
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'APPROVAL_ERROR',
          message: error && error.message ? error.message : 'Approval failed.'
        });
      }
      return;
    }
    if (action === 'revoke' && !readOnly) {
      if (!allowAdmin()) return;
      const body = await readJsonBody(req, 4096);
      const target = typeof body.action === 'string' && body.action.trim() !== ''
        ? body.action.trim() : 'run_selftest';
      try {
        const result = approvals.revoke({ action: target });
        audit('assistant.selftest.revoked', target, { actor: account.username });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'APPROVAL_ERROR',
          message: error && error.message ? error.message : 'Revocation failed.'
        });
      }
      return;
    }
    if ((action === 'status' || action === null) && readOnly) {
      if (!allowOperator()) return;
      const queryAction = parsed.searchParams.get('action');
      const target = typeof queryAction === 'string' && queryAction.trim() !== ''
        ? queryAction.trim() : 'run_selftest';
      sendJson(res, 200, approvals.status(target));
      return;
    }
    sendJson(res, 404, { error: 'Unknown assistant selftest approval action' });
    return;
  }

  // --- Issue #52: report incorrect/misleading assistant suggestions ---
  if (sub === 'feedback') {
    if (!feedback) {
      sendJson(res, 503, { error: 'Feedback is not wired' });
      return;
    }
    if (req.method === 'POST' && !readOnly) {
      if (!allowOperator()) return;
      const body = await readJsonBody(req, 4096);
      try {
        const result = feedback.record({
          actor: account.username,
          verdict: body.verdict,
          message: body.message,
          context: body.context
        });
        audit('assistant.feedback.recorded', result.id, { verdict: result.verdict });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          error: error && error.code ? error.code : 'FEEDBACK_ERROR',
          message: error && error.message ? error.message : 'Feedback failed.'
        });
      }
      return;
    }
    if (req.method === 'GET' && readOnly) {
      if (!allowAdmin()) return;
      const limitRaw = parsed.searchParams.get('limit');
      const limit = limitRaw !== null && limitRaw !== '' ? Number(limitRaw) : undefined;
      sendJson(res, 200, { entries: feedback.list({ limit }) });
      return;
    }
    sendJson(res, 405, { error: 'Feedback supports GET and POST only' });
    return;
  }

  sendJson(res, 404, { error: 'Unknown assistant endpoint' });
  return;
}

module.exports = { routeAssistant };