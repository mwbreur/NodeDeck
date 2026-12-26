'use strict';

// Issue #96: boards namespace — per-user saved layouts under /api/v1/boards.
// Reads need any authenticated session (own config, falling back to the shared
// default); saves/deletes need operator+. Marking a layout `shared` is
// admin-only. Kiosk mutations never reach here: api.js's global kiosk gate
// rejects them first, and the Origin guard covers every state-changing
// request — so read-only kiosk boards keep working via GET.

async function routeBoard(ctx) {
  const { req, res, deps, method, readOnly, sub, account, allowOperator, allowAdmin, audit, sendJson, readJsonBody, maxBytes } = ctx;
  if (!deps.boards) {
    sendJson(res, 404, { error: 'Boards endpoints are not wired' });
    return;
  }
  if (sub !== '') {
    sendJson(res, 404, { error: 'Unknown boards endpoint' });
    return;
  }
  if (readOnly) {
    let config = null;
    try {
      const own = deps.boards.get(account.username);
      config = own;
    } catch { /* unreadable config degrades to null */ }
    sendJson(res, 200, { config });
    return;
  }
  if (method === 'POST') {
    if (!allowOperator()) return;
    const body = await readJsonBody(req, maxBytes);
    // Only admins may mark a layout shared for everyone; a non-admin asking
    // for shared is rejected outright rather than silently downgraded.
    if (body.shared && !allowAdmin()) return;
    try {
      const config = deps.boards.save(account.username, body.config, { shared: Boolean(body.shared) });
      audit('board.save', account.username, { boards: config.boards.length, shared: Boolean(body.shared) });
      sendJson(res, 200, { ok: true, config });
    } catch (error) {
      sendJson(res, error.code === 'TOO_LARGE' ? 413 : 400, {
        error: error.code || 'INVALID_CONFIG',
        message: error.message
      });
    }
    return;
  }
  if (method === 'DELETE') {
    if (!allowOperator()) return;
    deps.boards.remove(account.username);
    audit('board.delete', account.username, {});
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = { routeBoard };