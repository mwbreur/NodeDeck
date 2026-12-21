/* ============================================================
   NodeDeck // metrics-panel.js — host metrics panel (issue #33)
   Dependency-free vanilla ES6, no build step. One namespace on
   globalThis (=== window in the browser): NodeDeckMetricsPanel.

   Reads the /api/v1/metrics namespace: latest values per service,
   tiered history (raw/hour/day) drawn as a sparkline, and cached
   negotiated capabilities. Operator+ buttons run a manual collect
   against the integration agent and the downsample/prune pass.

   WIRE CONTRACT NOTE: a sensor value of null means UNAVAILABLE —
   it must render as "n/a" and never be coerced to zero. The pure
   helpers (metricLabel, formatValue, summarizeLatest,
   numericSeries, formatCollectedAt) are unit-testable without a
   browser; DOM wiring is guarded so importing this file under
   vitest is safe.
   ============================================================ */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckMetricsPanel = root.NodeDeckMetricsPanel || {};

  var METRIC_LABELS = {
    cpu_load: 'CPU load',
    memory: 'Memory',
    filesystem: 'Filesystem',
    network: 'Network',
    uptime: 'Uptime',
    temperature: 'Temperature'
  };
  var TIERS = ['raw', 'hour', 'day'];
  var HISTORY_LIMIT = 120;

  /* ---- pure helpers ---------------------------------------------------- */

  function metricLabel(name) {
    return METRIC_LABELS[name] || name || '—';
  }

  /* value == null means unavailable per the wire contract: render
     "n/a", never 0. Numbers are trimmed to 2 decimals with unit. */
  function formatValue(value, unit) {
    if (value === null || value === undefined) return 'n/a';
    if (typeof value === 'number' && isFinite(value)) {
      var rounded = Math.round(value * 100) / 100;
      return unit ? rounded + ' ' + unit : String(rounded);
    }
    return String(value);
  }

  /* latest map {metric: {value, unit, collectedAt}} -> rows sorted by
     metric name, defensively handling junk entries. */
  function summarizeLatest(latest) {
    if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return [];
    var rows = [];
    Object.keys(latest).forEach(function (name) {
      var entry = latest[name];
      if (!entry || typeof entry !== 'object') return;
      rows.push({
        name: name,
        label: metricLabel(name),
        value: entry.value === undefined ? null : entry.value,
        unit: typeof entry.unit === 'string' ? entry.unit : '',
        collectedAt: typeof entry.collectedAt === 'string' ? entry.collectedAt : ''
      });
    });
    rows.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
    return rows;
  }

  /* history points (ascending) -> numeric series for the sparkline;
     unavailable (null) points are skipped, not zero-filled. */
  function numericSeries(points) {
    if (!Array.isArray(points)) return [];
    var out = [];
    for (var i = 0; i < points.length; i++) {
      var v = points[i] && points[i].value;
      if (typeof v === 'number' && isFinite(v)) out.push(v);
    }
    return out;
  }

  /* ISO timestamp -> local HH:MM ('' when missing/unparseable). */
  function formatCollectedAt(iso) {
    if (!iso || typeof iso !== 'string') return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var h = String(d.getHours()).padStart(2, '0');
    var m = String(d.getMinutes()).padStart(2, '0');
    return h + ':' + m;
  }

  NS.METRIC_LABELS = METRIC_LABELS;
  NS.metricLabel = metricLabel;
  NS.formatValue = formatValue;
  NS.summarizeLatest = summarizeLatest;
  NS.numericSeries = numericSeries;
  NS.formatCollectedAt = formatCollectedAt;

  /* ---- browser wiring (guarded; no-op without a DOM) ------------------- */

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

  var state = { built: false };

  function el(panel, id) {
    return panel.querySelector('#' + id);
  }

  function setStatus(panel, text) {
    var node = el(panel, 'metrics-status');
    if (node) node.textContent = text;
  }

  function make(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    }
    if (text != null) node.textContent = text;
    return node;
  }

  function field(labelText, control) {
    var wrap = make('div', { 'class': 'admin-field' });
    var label = make('label', { for: control.id });
    label.textContent = labelText;
    wrap.appendChild(label);
    wrap.appendChild(control);
    return wrap;
  }

  function renderLatest(panel, rows) {
    var grid = el(panel, 'metrics-latest');
    if (!grid) return;
    grid.innerHTML = '';
    if (rows.length === 0) {
      grid.appendChild(make('p', { 'class': 'admin-note' }, 'No metrics stored yet for this service.'));
      return;
    }
    rows.forEach(function (row) {
      var card = make('div', { 'class': 'metric-card' + (row.value === null ? ' is-unavailable' : '') });
      card.appendChild(make('span', { 'class': 'metric-label' }, row.label));
      card.appendChild(make('span', { 'class': 'metric-value' }, formatValue(row.value, row.unit)));
      var at = formatCollectedAt(row.collectedAt);
      if (at) card.appendChild(make('span', { 'class': 'metric-at' }, at));
      grid.appendChild(card);
    });
  }

  function renderChart(panel, data) {
    var box = el(panel, 'metrics-chart');
    var caption = el(panel, 'metrics-chart-caption');
    if (!box) return;
    var points = Array.isArray(data && data.points) ? data.points : [];
    var values = numericSeries(points);
    var spark = root.NodeDeckSparkline;
    if (spark && typeof spark.render === 'function') {
      spark.render(box, values, { w: 480, h: 90 });
    } else {
      box.innerHTML = '';
    }
    if (caption) {
      var metric = data && data.metric ? metricLabel(data.metric) : '';
      var tier = data && data.tier ? data.tier : '';
      caption.textContent = points.length === 0
        ? 'No history for ' + metric + ' (' + tier + ' tier).'
        : metric + ' · ' + tier + ' tier · ' + points.length + ' point' + (points.length === 1 ? '' : 's') +
          ' · newest ' + formatCollectedAt(points[points.length - 1] && points[points.length - 1].collectedAt);
    }
  }

  function renderCapabilities(panel, capabilities) {
    var node = el(panel, 'metrics-capabilities');
    if (!node) return;
    if (!Array.isArray(capabilities) || capabilities.length === 0) {
      node.textContent = '';
      node.hidden = true;
      return;
    }
    var names = capabilities.map(function (cap) {
      return cap && cap.name ? cap.name + (cap.enabled === false ? ' (off)' : '') : '?';
    });
    node.textContent = 'Agent capabilities: ' + names.join(', ');
    node.hidden = false;
  }

  function refresh(panel) {
    var svcInput = el(panel, 'metrics-service');
    var svc = svcInput ? svcInput.value.trim() : '';
    if (!svc) {
      setStatus(panel, 'Enter a service id first.');
      return;
    }
    setStatus(panel, 'Loading metrics…');
    var qs = 'service=' + encodeURIComponent(svc);
    request('/api/v1/metrics/latest?' + qs, 'GET').then(function (data) {
      renderLatest(panel, summarizeLatest(data && data.metrics));
      var metricSel = el(panel, 'metrics-metric');
      var tierSel = el(panel, 'metrics-tier');
      var metric = metricSel ? metricSel.value : 'cpu_load';
      var tier = tierSel ? tierSel.value : 'raw';
      return request('/api/v1/metrics/history?' + qs + '&metric=' + encodeURIComponent(metric) +
        '&tier=' + encodeURIComponent(tier) + '&limit=' + HISTORY_LIMIT, 'GET');
    }).then(function (history) {
      renderChart(panel, history);
      return request('/api/v1/metrics/capabilities?' + qs, 'GET');
    }).then(function (caps) {
      renderCapabilities(panel, caps && caps.capabilities);
      setStatus(panel, 'Updated.');
    }).catch(function (err) {
      setStatus(panel, 'Error: ' + err.message);
    });
  }

  function collectNow(panel) {
    var svcInput = el(panel, 'metrics-service');
    var baseInput = el(panel, 'metrics-baseurl');
    var svc = svcInput ? svcInput.value.trim() : '';
    var baseUrl = baseInput ? baseInput.value.trim() : '';
    if (!svc || !baseUrl) {
      setStatus(panel, 'Service id and agent base URL are both required to collect.');
      return;
    }
    setStatus(panel, 'Collecting from agent…');
    request('/api/v1/metrics/collect', 'POST', { serviceId: svc, baseUrl: baseUrl }).then(function (result) {
      var unavailable = Array.isArray(result && result.unavailable) ? result.unavailable : [];
      setStatus(panel, 'Stored ' + ((result && result.stored) || 0) + ' sample' +
        (((result && result.stored) || 0) === 1 ? '' : 's') +
        (unavailable.length ? ' · unavailable: ' + unavailable.join(', ') : ' · all sensors available.'));
      refresh(panel);
    }).catch(function (err) {
      setStatus(panel, 'Error: ' + err.message);
    });
  }

  function downsampleNow(panel) {
    setStatus(panel, 'Downsampling…');
    request('/api/v1/metrics/downsample', 'POST', {}).then(function (result) {
      setStatus(panel, 'Aggregated ' + ((result && result.aggregated) || 0) + ' buckets, pruned ' +
        ((result && result.pruned) || 0) + ' raw row' + (((result && result.pruned) || 0) === 1 ? '' : 's') + '.');
      refresh(panel);
    }).catch(function (err) {
      setStatus(panel, 'Error: ' + err.message);
    });
  }

  function buildSettings(panel) {
    if (!panel || typeof document === 'undefined' || state.built) return;
    state.built = true;

    panel.appendChild(make('p', { 'class': 'admin-hint' },
      'Host metrics collected from the integration agent (opt-in, issue #33). Values stay n/a when a sensor is unavailable — they are never reported as zero. History tiers: raw samples, hourly and daily aggregates.'));

    var controls = make('div', { 'class': 'rule-form' });
    var svc = make('input', { id: 'metrics-service', type: 'text', placeholder: 'service id', maxlength: 128 });
    var base = make('input', { id: 'metrics-baseurl', type: 'url', placeholder: 'http://host:8792 (agent base URL)', maxlength: 256 });
    var metric = make('select', { id: 'metrics-metric' });
    Object.keys(METRIC_LABELS).forEach(function (name) {
      metric.appendChild(make('option', { value: name }, METRIC_LABELS[name]));
    });
    var tier = make('select', { id: 'metrics-tier' });
    TIERS.forEach(function (t) { tier.appendChild(make('option', { value: t }, t)); });
    controls.appendChild(field('Service', svc));
    controls.appendChild(field('Agent base URL (for collect)', base));
    controls.appendChild(field('Metric', metric));
    controls.appendChild(field('History tier', tier));

    var actions = make('div', { 'class': 'rule-form-actions' });
    var refreshBtn = make('button', { id: 'metrics-refresh', type: 'button', 'class': 'admin-btn' }, 'Refresh');
    var collectBtn = make('button', { id: 'metrics-collect', type: 'button', 'class': 'admin-btn' }, 'Collect now');
    var downBtn = make('button', { id: 'metrics-downsample', type: 'button', 'class': 'admin-btn ghost' }, 'Downsample / prune');
    actions.appendChild(refreshBtn);
    actions.appendChild(collectBtn);
    actions.appendChild(downBtn);
    controls.appendChild(actions);
    panel.appendChild(controls);

    panel.appendChild(make('p', { 'class': 'admin-note', id: 'metrics-status', role: 'status' }, 'Enter a service id, then Refresh.'));
    panel.appendChild(make('div', { id: 'metrics-latest', 'class': 'metrics-grid' }));
    panel.appendChild(make('div', { id: 'metrics-chart', 'class': 'metrics-chart' }));
    panel.appendChild(make('p', { class: 'admin-note', id: 'metrics-chart-caption' }));
    panel.appendChild(make('p', { class: 'admin-note', id: 'metrics-capabilities', hidden: true }));

    refreshBtn.addEventListener('click', function () { refresh(panel); });
    collectBtn.addEventListener('click', function () { collectNow(panel); });
    downBtn.addEventListener('click', function () { downsampleNow(panel); });
    metric.addEventListener('change', function () { refresh(panel); });
    tier.addEventListener('change', function () { refresh(panel); });
  }

  NS.buildSettings = buildSettings;
  NS.open = function (panel) {
    buildSettings(panel);
    refresh(panel);
  };
})();