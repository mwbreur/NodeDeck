/* Issue #52 — AI assistant admin panel (UI layer).
 *
 * Pure helpers at the top are unit-tested under vitest (tests/assistant-panel.test.js);
 * the DOM wiring below only runs in a real browser (document guard), mirroring the
 * metrics-panel.js / rules-panel.js conventions: buildSettings(panel) renders once,
 * open(panel) builds + refreshes. Every value that came from the server or a model
 * is inserted with textContent — never innerHTML — so replies and proposal diffs
 * cannot inject markup. Secrets never round-trip: the API returns masked settings
 * and this panel keeps the key field empty unless the operator types a new one.
 */
(function () {
  'use strict';

  var NS = {};

  /* ---------- pure helpers ---------- */

  // One-line human summary of GET /api/v1/assistant/status.
  function statusLine(status) {
    if (!status || typeof status !== 'object') return 'Assistant status unavailable.';
    var mode = status.mode || 'unknown';
    var parts = ['mode=' + mode];
    if (status.model) parts.push('model=' + status.model);
    if (status.enabled) parts.push('enabled');
    else parts.push('disabled');
    if (status.scope) parts.push('scope=' + status.scope);
    // Server status() shape: { enabled, mode, model, baseUrl, apiKeyConfigured,
    // scope, remoteDisclosureAccepted } — no provider/diagnosticsEnabled/disclosure.
    if (status.scope === 'remote') {
      parts.push(status.remoteDisclosureAccepted ? 'remote disclosure accepted' : 'remote disclosure REQUIRED');
    }
    return parts.join(' · ');
  }

  // Issue #66 — consent-state wording for the remote-data disclosure. Pure so
  // it stays unit-testable; the DOM wiring below mirrors the server state.
  function consentLine(status) {
    if (!status || typeof status !== 'object') return '';
    if (status.scope !== 'remote') return 'Local scope — no remote data disclosure required.';
    return status.remoteDisclosureAccepted
      ? 'Remote disclosure ACCEPTED — observations leave this installation until revoked.'
      : 'Remote disclosure REQUIRED — no remote request may be sent until it is accepted.';
  }

  // Issue #66 — the revoke control is only meaningful while a stale acceptance
  // exists on a remote-scope provider.
  function canRevokeDisclosure(status) {
    return Boolean(status && status.scope === 'remote' && status.remoteDisclosureAccepted);
  }

  // Render an ask() result as plain text for the reply box.
  function formatReply(result) {
    if (!result || typeof result !== 'object') return '';
    if (result.error) return 'Error: ' + result.message;
    var text = String(result.reply || '');
    if (result.truncated) text += '\n[answer truncated by the safety cap]';
    return text;
  }

  // Meta line under a reply: confidence (string from the agent, or number),
  // tool budget, citations.
  function replyMeta(result) {
    if (!result || typeof result !== 'object' || result.error) return '';
    var bits = [];
    if (typeof result.confidence === 'string') bits.push('confidence ' + result.confidence);
    else if (typeof result.confidence === 'number') bits.push('confidence ' + result.confidence.toFixed(2));
    if (Number.isInteger(result.toolCallsUsed)) bits.push(result.toolCallsUsed + ' tool call(s)');
    if (Array.isArray(result.citations)) bits.push(result.citations.length + ' citation(s)');
    return bits.join(' · ');
  }

  // Count proposed / rejected / warned rows of a proposals.preview result.
  // preview() returns { proposalHash, diff, warnings, rejected }; diff rows
  // are { op: 'add', service: {...} }.
  function summarizeProposal(preview) {
    var diff = (preview && Array.isArray(preview.diff)) ? preview.diff : [];
    var rejected = (preview && Array.isArray(preview.rejected)) ? preview.rejected : [];
    var warnings = (preview && Array.isArray(preview.warnings)) ? preview.warnings : [];
    return { proposed: diff.length, rejected: rejected.length, warnings: warnings.length };
  }

  // Typed-error friendly text for status notes.
  function errorText(error) {
    if (!error) return 'Unknown error';
    if (error.message) return String(error.message);
    return String(error);
  }

  // Render a capacity buildReport as plain text (hosted-mode aware).
  function formatCapacity(report) {
    if (!report || typeof report !== 'object') return 'Capacity report unavailable.';
    var lines = [];
    var tier = report.tier || 'unknown';
    lines.push('Tier: ' + tier + (report.mode === 'openai' ? ' [hosted provider — local sizing is informational]' : ''));
    if (report.recommendation && typeof report.recommendation.name === 'string') {
      lines.push('Recommendation: ' + report.recommendation.name + ' @ ' + report.recommendation.context
        + ' ctx on ' + report.recommendation.device);
    }
    (report.findings || []).forEach(function (f) {
      if (f && typeof f.summary === 'string') lines.push(f.status + ': ' + f.summary);
    });
    (report.notes || []).forEach(function (n) { lines.push('note: ' + n); });
    (report.missing || []).forEach(function (m) { lines.push('missing: ' + m); });
    (report.improvements || []).forEach(function (i) { lines.push('improvement: ' + i); });
    return lines.join('\n');
  }

  NS.statusLine = statusLine;
  NS.consentLine = consentLine;
  NS.canRevokeDisclosure = canRevokeDisclosure;
  NS.formatReply = formatReply;
  NS.replyMeta = replyMeta;
  NS.summarizeProposal = summarizeProposal;
  NS.errorText = errorText;
  NS.formatCapacity = formatCapacity;
  var root = (typeof window !== 'undefined') ? window : globalThis;
  root.NodeDeckAssistantPanel = NS;

  /* ---------- DOM wiring (browser only) ---------- */

  if (typeof document === 'undefined') return;

  function make(tag, attrs, text) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    if (text != null) el.textContent = text;
    return el;
  }

  function field(labelText, control) {
    var wrap = make('label', { 'class': 'rule-field' });
    wrap.appendChild(make('span', { 'class': 'rule-field-label' }, labelText));
    wrap.appendChild(control);
    return wrap;
  }

  async function api(method, path, body) {
    var init = { method: method, headers: {} };
    if (body != null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    var res = await fetch(path, init);
    var json = null;
    try {
      json = await res.json();
    } catch {
      // Non-JSON body (e.g. empty 204): stays null.
    }
    if (!res.ok) {
      throw new Error((json && (json.message || json.error)) || ('HTTP ' + res.status));
    }
    return json;
  }

  function setStatus(el, text, isError) {
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-error', Boolean(isError));
  }

  function buildSettings(panel) {
    if (!panel || panel.getAttribute('data-assistant-built') === '1') return;
    panel.setAttribute('data-assistant-built', '1');

    panel.appendChild(make('p', { 'class': 'admin-note' },
      'Local AI assistant (issue #52). Disabled by default. The model may READ diagnostics and topology ' +
      'and may PREPARE monitoring proposals — it can never change services, run actions or touch secrets. ' +
      'Every answer cites its sources.'));

    function section(titleText) {
      var sec = make('section', { 'class': 'assistant-section' });
      sec.appendChild(make('h3', { 'class': 'assistant-section-title' }, titleText));
      return sec;
    }

    /* --- ask (the primary action comes first) --- */
    var ask = section('Ask');
    var chat = make('div', { 'class': 'assistant-chat' });
    var question = make('textarea', { id: 'assistant-message', 'class': 'assistant-question', rows: 6, maxlength: 2000, placeholder: 'Ask about node health, probes, backups…' });
    var askBtn = make('button', { id: 'assistant-ask', type: 'button', 'class': 'admin-btn' }, 'Ask');
    chat.appendChild(question);
    chat.appendChild(askBtn);
    ask.appendChild(chat);
    ask.appendChild(make('div', { id: 'assistant-reply', 'class': 'assistant-reply', hidden: true }));
    ask.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-meta', hidden: true }));
    panel.appendChild(ask);

    /* --- settings --- */
    var settings = section('Provider');
    var settingsForm = make('div', { 'class': 'rule-form' });
    var mode = make('select', { id: 'assistant-mode' });
    [['disabled', 'Disabled'], ['ollama', 'Built-in Ollama (local)'],
      ['integrated', 'Integrated LLM (NodeDeck-managed llama-server)'],
      ['openai', 'OpenAI-compatible (external / online LLM)']].forEach(function (pair) {
      mode.appendChild(make('option', { value: pair[0] }, pair[1]));
    });
    var baseUrl = make('input', { id: 'assistant-baseurl', type: 'text', placeholder: 'http://127.0.0.1:11434', maxlength: 256 });
    var model = make('input', { id: 'assistant-model', type: 'text', placeholder: 'llama3.2', maxlength: 128 });
    var apiKey = make('input', { id: 'assistant-apikey', type: 'password', placeholder: 'leave empty to keep the stored key', maxlength: 256 });
    settingsForm.appendChild(field('Mode', mode));
    settingsForm.appendChild(field('Base URL', baseUrl));
    settingsForm.appendChild(field('Model', model));
    settingsForm.appendChild(field('API key (external provider — stored encrypted in the vault)', apiKey));
    var saveBtn = make('button', { id: 'assistant-save', type: 'button', 'class': 'admin-btn' }, 'Save settings');
    var saveRow = make('div', { 'class': 'rule-form-actions' });
    saveRow.appendChild(saveBtn);
    settingsForm.appendChild(saveRow);
    settings.appendChild(settingsForm);
    settings.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-settings-status', role: 'status' }, ''));
    settings.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-status', role: 'status' }, 'Loading status…'));
    panel.appendChild(settings);

    /* --- Remote data disclosure consent (issue #66) --- */
    var consentSec = section('Remote data disclosure');
    consentSec.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-consent', role: 'status' }, ''));
    var consentActions = make('div', { 'class': 'rule-form-actions' });
    var acceptBtn = make('button', { id: 'assistant-disclosure-accept', type: 'button', 'class': 'admin-btn ghost', disabled: 'disabled' }, 'Accept disclosure');
    var revokeBtn = make('button', { id: 'assistant-disclosure-revoke', type: 'button', 'class': 'admin-btn ghost', disabled: 'disabled' }, 'Revoke disclosure');
    consentActions.appendChild(acceptBtn);
    consentActions.appendChild(revokeBtn);
    consentSec.appendChild(consentActions);
    panel.appendChild(consentSec);

    // Integrated mode: the managed llama-server listens on loopback with an
    // OpenAI-compatible /v1 surface; auto-fill the defaults and warn that CPU
    // inference on this hardware class is slow (bench-verified numbers).
    var INTEGRATED_BASE_URL = 'http://127.0.0.1:8081/v1';
    var INTEGRATED_MODEL = 'qwen3-4b';
    mode.addEventListener('change', function () {
      if (mode.value !== 'integrated') return;
      if (!baseUrl.value.trim()) baseUrl.value = INTEGRATED_BASE_URL;
      if (!model.value.trim()) model.value = INTEGRATED_MODEL;
      setStatus(document.getElementById('assistant-settings-status'),
        'Integrated LLM: local llama-server on loopback (no API key). CPU inference — '
        + 'expect roughly 10-60 s per answer on this hardware class; keep tool calls low.');
    });

    /* --- proposals --- */
    var propsSec = section('Monitoring proposals');
    var props = make('div', { 'class': 'rule-form' });
    var cidr = make('input', { id: 'assistant-cidr', type: 'text', placeholder: '192.168.1.0/24 (must sit in the discovery allowlist)', maxlength: 64 });
    var previewBtn = make('button', { id: 'assistant-preview', type: 'button', 'class': 'admin-btn' }, 'Scan + preview proposals');
    var approveBtn = make('button', { id: 'assistant-approve', type: 'button', 'class': 'admin-btn ghost', disabled: 'disabled' }, 'Approve');
    var applyBtn = make('button', { id: 'assistant-apply', type: 'button', 'class': 'admin-btn ghost', disabled: 'disabled' }, 'Apply');
    props.appendChild(field('CIDR to scan', cidr));
    var propActions = make('div', { 'class': 'rule-form-actions' });
    propActions.appendChild(previewBtn);
    propActions.appendChild(approveBtn);
    propActions.appendChild(applyBtn);
    props.appendChild(propActions);
    propsSec.appendChild(props);
    propsSec.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-proposal-status', role: 'status' }, ''));
    propsSec.appendChild(make('div', { id: 'assistant-diff', 'class': 'assistant-diff' }));
    panel.appendChild(propsSec);

    /* --- capacity --- */
    var capSec = section('Capacity');
    var capBtn = make('button', { id: 'assistant-capacity-run', type: 'button', 'class': 'admin-btn ghost' }, 'Run capacity report');
    capSec.appendChild(capBtn);
    capSec.appendChild(make('p', { 'class': 'admin-note', id: 'assistant-capacity-status', role: 'status' }, ''));
    capSec.appendChild(make('pre', { id: 'assistant-capacity', 'class': 'assistant-diff' }));
    panel.appendChild(capSec);

    var lastPreview = null;
    var confirmToken = null;

    saveBtn.addEventListener('click', async function () {
      var body = {
        mode: mode.value,
        baseUrl: baseUrl.value.trim(),
        model: model.value.trim()
      };
      if (apiKey.value) body.apiKey = apiKey.value;
      try {
        await api('PUT', '/api/v1/assistant/settings', body);
        apiKey.value = '';
        setStatus(document.getElementById('assistant-settings-status'), 'Saved.');
        refreshStatus();
      } catch (err) {
        setStatus(document.getElementById('assistant-settings-status'), errorText(err), true);
      }
    });

    // Issue #66: explicit consent controls. Accept records the disclosure;
    // revoke deletes it so remote requests fail closed until accepted again.
    acceptBtn.addEventListener('click', async function () {
      acceptBtn.disabled = true;
      try {
        await api('PUT', '/api/v1/assistant/settings', { acceptRemoteDisclosure: true });
        setStatus(document.getElementById('assistant-settings-status'),
          'Disclosure accepted — remote providers may now send redacted observations.');
        refreshStatus();
      } catch (err) {
        setStatus(document.getElementById('assistant-settings-status'), errorText(err), true);
        acceptBtn.disabled = false;
      }
    });

    revokeBtn.addEventListener('click', async function () {
      revokeBtn.disabled = true;
      try {
        await api('PUT', '/api/v1/assistant/settings', { revokeRemoteDisclosure: true });
        setStatus(document.getElementById('assistant-settings-status'),
          'Disclosure revoked — remote requests fail closed until it is accepted again.');
        refreshStatus();
      } catch (err) {
        setStatus(document.getElementById('assistant-settings-status'), errorText(err), true);
        revokeBtn.disabled = false;
      }
    });

    askBtn.addEventListener('click', async function () {
      var message = question.value.trim();
      if (!message) return;
      askBtn.disabled = true;
      try {
        var result = await api('POST', '/api/v1/assistant/ask', { message: message });
        var replyBox = document.getElementById('assistant-reply');
        var metaBox = document.getElementById('assistant-meta');
        replyBox.hidden = false;
        replyBox.textContent = formatReply(result);
        var meta = replyMeta(result);
        metaBox.hidden = !meta;
        metaBox.textContent = meta;
        question.value = '';
      } catch (err) {
        setStatus(document.getElementById('assistant-settings-status'), errorText(err), true);
      } finally {
        askBtn.disabled = false;
      }
    });

    previewBtn.addEventListener('click', async function () {
      var target = cidr.value.trim();
      if (!target) return;
      previewBtn.disabled = true;
      lastPreview = null;
      confirmToken = null;
      approveBtn.disabled = true;
      applyBtn.disabled = true;
      try {
        var scan = await api('POST', '/api/v1/discovery/run', { cidr: target });
        if (scan.status !== 'ok') {
          setStatus(document.getElementById('assistant-proposal-status'),
            'Discovery returned status "' + scan.status + '" — nothing scanned.', true);
          return;
        }
        // proposals.preview consumes discovery-format found ({ip, ports}) directly.
        var preview = await api('POST', '/api/v1/assistant/proposals/preview', { cidr: target, found: scan.found });
        lastPreview = preview;
        var summary = summarizeProposal(preview);
        setStatus(document.getElementById('assistant-proposal-status'),
          summary.proposed + ' proposed · ' + summary.rejected + ' rejected · ' + summary.warnings + ' warning(s)');
        renderDiff(preview);
        approveBtn.removeAttribute('disabled');
      } catch (err) {
        setStatus(document.getElementById('assistant-proposal-status'), errorText(err), true);
      } finally {
        previewBtn.disabled = false;
      }
    });

    approveBtn.addEventListener('click', async function () {
      if (!lastPreview) return;
      approveBtn.disabled = true;
      try {
        var minted = await api('POST', '/api/v1/assistant/proposals/approve', { proposalHash: lastPreview.proposalHash });
        confirmToken = minted.token;
        setStatus(document.getElementById('assistant-proposal-status'),
          'Approved — apply before ' + (minted.expiresAt || 'expiry') + '.');
        applyBtn.removeAttribute('disabled');
      } catch (err) {
        setStatus(document.getElementById('assistant-proposal-status'), errorText(err), true);
        approveBtn.disabled = false;
      }
    });

    applyBtn.addEventListener('click', async function () {
      if (!lastPreview || !confirmToken) return;
      applyBtn.disabled = true;
      try {
        var result = await api('POST', '/api/v1/assistant/proposals/apply', {
          proposalHash: lastPreview.proposalHash,
          confirmToken: confirmToken
        });
        setStatus(document.getElementById('assistant-proposal-status'),
          'Applied ' + (result.applied || 0) + ' service(s), rejected ' + ((result.rejected || []).length) + '.');
        confirmToken = null;
        applyBtn.disabled = true;
      } catch (err) {
        setStatus(document.getElementById('assistant-proposal-status'), errorText(err), true);
      }
    });

    capBtn.addEventListener('click', async function () {
      capBtn.disabled = true;
      setStatus(document.getElementById('assistant-capacity-status'), 'Running capacity report…');
      try {
        var report = await api('GET', '/api/v1/assistant/capacity');
        document.getElementById('assistant-capacity').textContent = formatCapacity(report);
        setStatus(document.getElementById('assistant-capacity-status'), '');
      } catch (err) {
        setStatus(document.getElementById('assistant-capacity-status'), errorText(err), true);
      } finally {
        capBtn.disabled = false;
      }
    });

    function renderDiff(preview) {
      var diff = document.getElementById('assistant-diff');
      diff.textContent = '';
      (preview.diff || []).forEach(function (row) {
        var svc = (row && row.service) ? row.service : {};
        diff.appendChild(make('div', { 'class': 'assistant-diff-row is-add' },
          ((row && row.op === 'add') ? '+ ' : '? ') + svc.id + ' → ' + svc.url + ' every ' + svc.intervalMs + 'ms'));
      });
      (preview.rejected || []).forEach(function (row) {
        var label = (row && row.source && row.source.ip) || (row && row.entry && row.entry.id) || '?';
        diff.appendChild(make('div', { 'class': 'assistant-diff-row is-reject' },
          '− ' + label + ': ' + ((row && row.reason) ? row.reason : 'rejected')));
      });
      (preview.warnings || []).forEach(function (warning) {
        diff.appendChild(make('div', { 'class': 'assistant-diff-row is-warn' }, '! ' + warning));
      });
    }
  }

  async function refreshStatus() {
    try {
      var status = await api('GET', '/api/v1/assistant/status');
      setStatus(document.getElementById('assistant-status'), statusLine(status));
      // Issue #66: keep the consent state and its controls in sync with the
      // server so a revoked acceptance is visible immediately.
      var consentEl = document.getElementById('assistant-consent');
      if (consentEl) consentEl.textContent = consentLine(status);
      var acceptEl = document.getElementById('assistant-disclosure-accept');
      if (acceptEl) {
        if (status.scope === 'remote' && !status.remoteDisclosureAccepted) acceptEl.removeAttribute('disabled');
        else acceptEl.setAttribute('disabled', 'disabled');
      }
      var revokeEl = document.getElementById('assistant-disclosure-revoke');
      if (revokeEl) {
        if (canRevokeDisclosure(status)) revokeEl.removeAttribute('disabled');
        else revokeEl.setAttribute('disabled', 'disabled');
      }
      // status() is already masked ({enabled, mode, model, baseUrl, apiKeyConfigured}).
      var modeEl = document.getElementById('assistant-mode');
      if (modeEl && status.mode) modeEl.value = status.mode;
      var baseEl = document.getElementById('assistant-baseurl');
      if (baseEl && status.baseUrl) baseEl.value = status.baseUrl;
      var modelEl = document.getElementById('assistant-model');
      if (modelEl && status.model) modelEl.value = status.model;
    } catch (err) {
      setStatus(document.getElementById('assistant-status'), errorText(err), true);
    }
  }

  NS.buildSettings = buildSettings;
  NS.open = function (panel) {
    buildSettings(panel);
    refreshStatus();
  };
})();