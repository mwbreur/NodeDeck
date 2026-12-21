/**
 * Admin UI for the visual IF/THEN rule editor (issue #36).
 * Browser IIFE exposing `window.NodeDeckRulePanel`; the pure logic lives in
 * rule-editor.js (window.NodeDeckRuleEditor). This module wires the admin
 * panel: lists stored rules with readable summaries, edits them through a
 * form validated client-side with the server's exact INVALID_RULE wordings
 * BEFORE save, deletes rules, and test-fires individual rules (dry run)
 * explaining would-fire / suppressed / would-not-fire outcomes.
 *
 * Endpoints used (server/api.js, namespace 'rules'):
 *   GET    /api/v1/rules              -> { rules: [...] }
 *   POST   /api/v1/rules              -> 201 rule          (operator session)
 *   PATCH  /api/v1/rules/:id          -> 200 rule          (operator session)
 *   DELETE /api/v1/rules/:id          -> { deleted }       (operator session)
 *   POST   /api/v1/rules/test-fire/:id-> { ruleId, results: [dryRunEntry] }
 */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;

  function editor() {
    return root.NodeDeckRuleEditor || null;
  }

  /** Plain form values -> editable draft (camelCase). */
  function extractDraft(v) {
    var quietOn = v.quietEnabled === true || String(v.quietEnabled) === '1';
    var serviceId = v.serviceId != null ? String(v.serviceId).trim() : '';
    return {
      name: typeof v.name === 'string' ? v.name : '',
      metric: v.metric || 'state',
      serviceId: serviceId !== '' ? serviceId : null,
      operator: v.operator || 'eq',
      threshold: v.operator === 'changed' ? null : (v.threshold != null ? v.threshold : ''),
      action: v.action || 'notify',
      enabled: v.enabled === true || String(v.enabled) === '1',
      channel: v.channel || 'log',
      url: typeof v.url === 'string' ? v.url : '',
      cooldownMs: Number(v.cooldownMs || 0),
      rateLimitPerMin: Number(v.rateLimitPerMin || 0),
      quietHours: quietOn
        ? { enabled: true, startHour: Number(v.quietStart), endHour: Number(v.quietEnd) }
        : null
    };
  }

  /** Error list -> newline-separated bullet text for the alert region. */
  function formatErrors(errors) {
    if (!Array.isArray(errors) || errors.length === 0) return '';
    return errors.map(function (e) { return '• ' + e; }).join('\n');
  }

  /** Dry-run entries -> human outcome descriptions (via rule-editor). */
  function renderDryRuns(results) {
    var ed = editor();
    if (!ed || !Array.isArray(results)) return [];
    return results.map(function (entry) { return ed.describeDryRun(entry); });
  }

  /** Stored rules -> { id, text, enabled } rows for the list renderer. */
  function summarizeRows(rules) {
    var ed = editor();
    if (!ed || !Array.isArray(rules)) return [];
    return rules.map(function (rule) {
      return { id: rule.id, text: ed.summarizeRule(rule), enabled: !!rule.enabled };
    });
  }

  function request(path, method, body) {
    var init = { method: method, credentials: 'same-origin' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var parsed = null;
        try { parsed = JSON.parse(text); } catch { /* non-JSON body */ }
        if (!res.ok) {
          throw new Error((parsed && parsed.error) || ('HTTP ' + res.status));
        }
        return parsed;
      });
    });
  }

  var state = { rules: [], editingId: null, built: false };

  function el(panel, id) {
    return panel.querySelector('#' + id);
  }

  function setStatus(panel, text) {
    var node = el(panel, 'rule-status');
    if (node) node.textContent = text;
  }

  function setErrors(panel, errors) {
    var node = el(panel, 'rule-errors');
    if (!node) return;
    var text = formatErrors(errors);
    node.textContent = text;
    node.hidden = text === '';
  }

  function fillForm(panel, draft) {
    el(panel, 'rule-name').value = draft.name;
    el(panel, 'rule-metric').value = draft.metric;
    el(panel, 'rule-service').value = draft.serviceId == null ? '' : draft.serviceId;
    el(panel, 'rule-operator').value = draft.operator;
    el(panel, 'rule-threshold').value = draft.threshold == null ? '' : String(draft.threshold);
    el(panel, 'rule-action').value = draft.action;
    el(panel, 'rule-channel').value = draft.channel;
    el(panel, 'rule-url').value = draft.url || '';
    el(panel, 'rule-cooldown').value = String(draft.cooldownMs || 0);
    el(panel, 'rule-rate').value = String(draft.rateLimitPerMin || 0);
    el(panel, 'rule-enabled').value = draft.enabled ? '1' : '0';
    var quiet = draft.quietHours && draft.quietHours.enabled ? draft.quietHours : null;
    el(panel, 'rule-quiet-enabled').value = quiet ? '1' : '0';
    el(panel, 'rule-quiet-start').value = quiet ? String(quiet.startHour) : '';
    el(panel, 'rule-quiet-end').value = quiet ? String(quiet.endHour) : '';
    syncVisibility(panel);
  }

  function syncVisibility(panel) {
    var operator = el(panel, 'rule-operator').value;
    el(panel, 'rule-threshold-field').hidden = operator === 'changed';
    el(panel, 'rule-url-field').hidden = el(panel, 'rule-channel').value !== 'webhook';
    var quietOn = el(panel, 'rule-quiet-enabled').value === '1';
    el(panel, 'rule-quiet-start-field').hidden = !quietOn;
    el(panel, 'rule-quiet-end-field').hidden = !quietOn;
  }

  function currentDraft(panel) {
    return extractDraft({
      name: el(panel, 'rule-name').value,
      metric: el(panel, 'rule-metric').value,
      serviceId: el(panel, 'rule-service').value,
      operator: el(panel, 'rule-operator').value,
      threshold: el(panel, 'rule-threshold').value,
      action: el(panel, 'rule-action').value,
      enabled: el(panel, 'rule-enabled').value,
      channel: el(panel, 'rule-channel').value,
      url: el(panel, 'rule-url').value,
      cooldownMs: el(panel, 'rule-cooldown').value,
      rateLimitPerMin: el(panel, 'rule-rate').value,
      quietEnabled: el(panel, 'rule-quiet-enabled').value,
      quietStart: el(panel, 'rule-quiet-start').value,
      quietEnd: el(panel, 'rule-quiet-end').value
    });
  }

  function renderList(panel) {
    var list = el(panel, 'rule-list');
    if (!list) return;
    list.textContent = '';
    var rows = summarizeRows(state.rules);
    if (rows.length === 0) {
      var empty = document.createElement('p');
      empty.className = 'admin-note';
      empty.textContent = 'No rules yet — build one below.';
      list.appendChild(empty);
      return;
    }
    rows.forEach(function (row) {
      var item = document.createElement('div');
      item.className = 'rule-row' + (row.enabled ? '' : ' is-disabled');
      var label = document.createElement('span');
      label.className = 'rule-summary';
      label.textContent = row.text;
      var actions = document.createElement('span');
      actions.className = 'rule-actions';
      var editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'admin-btn sm ghost';
      editBtn.textContent = 'Edit';
      editBtn.setAttribute('data-rule-edit', String(row.id));
      var fireBtn = document.createElement('button');
      fireBtn.type = 'button';
      fireBtn.className = 'admin-btn sm ghost';
      fireBtn.textContent = 'Test fire';
      fireBtn.setAttribute('data-rule-fire', String(row.id));
      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'admin-btn sm danger';
      delBtn.textContent = 'Delete';
      delBtn.setAttribute('data-rule-delete', String(row.id));
      actions.appendChild(editBtn);
      actions.appendChild(fireBtn);
      actions.appendChild(delBtn);
      item.appendChild(label);
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function refresh(panel) {
    setStatus(panel, 'Loading rules…');
    return request('/api/v1/rules', 'GET').then(function (data) {
      state.rules = Array.isArray(data && data.rules) ? data.rules : [];
      renderList(panel);
      setStatus(panel, state.rules.length + ' rule(s) loaded.');
    }).catch(function (err) {
      setStatus(panel, 'Could not load rules: ' + err.message);
    });
  }

  function editRule(panel, id) {
    var rule = state.rules.find(function (r) { return String(r.id) === String(id); });
    if (!rule) return;
    state.editingId = rule.id;
    var ed = editor();
    fillForm(panel, ed.ruleToDraft(rule));
    setStatus(panel, 'Editing rule #' + rule.id + '.');
    setErrors(panel, []);
  }

  function resetForm(panel) {
    state.editingId = null;
    var ed = editor();
    fillForm(panel, ed.ruleToDraft(null));
    setStatus(panel, 'New rule.');
    setErrors(panel, []);
  }

  function saveRule(panel) {
    var ed = editor();
    var draft = currentDraft(panel);
    var errors = ed.validateDraft(draft);
    if (errors.length > 0) {
      setErrors(panel, errors);
      setStatus(panel, 'Not saved — fix the errors above (same reasons the API would reject).');
      return Promise.resolve();
    }
    setErrors(panel, []);
    var payload = ed.draftToPayload(draft);
    var path = state.editingId == null ? '/api/v1/rules' : '/api/v1/rules/' + state.editingId;
    var method = state.editingId == null ? 'POST' : 'PATCH';
    return request(path, method, payload).then(function (rule) {
      setStatus(panel, state.editingId == null
        ? 'Created rule "' + rule.name + '".'
        : 'Saved rule "' + rule.name + '".');
      state.editingId = null;
      return refresh(panel);
    }).catch(function (err) {
      setErrors(panel, [err.message]);
      setStatus(panel, 'Save failed.');
    });
  }

  function deleteRule(panel, id) {
    return request('/api/v1/rules/' + id, 'DELETE').then(function () {
      setStatus(panel, 'Deleted rule #' + id + '.');
      if (String(state.editingId) === String(id)) resetForm(panel);
      return refresh(panel);
    }).catch(function (err) {
      setStatus(panel, 'Delete failed: ' + err.message);
    });
  }

  function testFire(panel, id) {
    setStatus(panel, 'Test-firing rule #' + id + ' (dry run)…');
    return request('/api/v1/rules/test-fire/' + id, 'POST', {}).then(function (data) {
      var lines = renderDryRuns(data && data.results);
      var out = el(panel, 'rule-dryrun');
      if (out) {
        out.textContent = lines.length ? lines.join('\n') : 'No evaluation results returned.';
        out.hidden = false;
      }
      setStatus(panel, 'Dry run complete for rule #' + id + '.');
    }).catch(function (err) {
      setStatus(panel, 'Test fire failed: ' + err.message);
    });
  }

  function buildSettings(panel) {
    if (!panel || state.built) return;
    state.built = true;
    var ed = editor();
    if (!ed) {
      setStatus(panel, 'Rule editor logic unavailable.');
      return;
    }
    ['rule-operator', 'rule-channel', 'rule-quiet-enabled'].forEach(function (id) {
      var node = el(panel, id);
      if (node) node.addEventListener('change', function () { syncVisibility(panel); });
    });
    var form = el(panel, 'rule-form');
    if (form) form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      saveRule(panel);
    });
    var newBtn = el(panel, 'rule-new');
    if (newBtn) newBtn.addEventListener('click', function () { resetForm(panel); });
    var list = el(panel, 'rule-list');
    if (list) list.addEventListener('click', function (ev) {
      var target = ev.target;
      if (target.hasAttribute('data-rule-edit')) editRule(panel, target.getAttribute('data-rule-edit'));
      else if (target.hasAttribute('data-rule-fire')) testFire(panel, target.getAttribute('data-rule-fire'));
      else if (target.hasAttribute('data-rule-delete')) deleteRule(panel, target.getAttribute('data-rule-delete'));
    });
    resetForm(panel);
    refresh(panel);
  }

  function open(panel) {
    if (!panel) return;
    if (!state.built) buildSettings(panel);
    refresh(panel);
  }

  root.NodeDeckRulePanel = {
    extractDraft: extractDraft,
    formatErrors: formatErrors,
    renderDryRuns: renderDryRuns,
    summarizeRows: summarizeRows,
    buildSettings: buildSettings,
    open: open
  };
})();