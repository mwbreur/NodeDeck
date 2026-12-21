/* ============================================================
   NodeDeck // issue #34 — interactive, editable network topology map
   Pan · wheel zoom · fit-to-screen · search · keyboard node navigation
   (arrows move between nodes, Enter opens details, Esc closes, +/- zoom,
   F fits, / jumps to search) · manual node positioning (drag, persisted
   per user/dashboard in localStorage) · groups, labels, tags, icons and
   custom links · filters (kind, source, group, status, subnet, VLAN) ·
   detail drawer on selection · JSON import/export · incremental graph
   updates with viewport culling + label virtualization for large maps.

   Discovery stays READ-ONLY: this module never calls /api/v1/discovery
   and never infers a physical link from shared subnet membership — the
   only way an edge is created here is an explicit user action (custom
   link), marked with the "manual:" evidence prefix.

   Annotation persistence needs no server changes: user annotations live
   inside the reserved labels key "annotation" on each node and are saved
   via PUT /api/v1/topology/nodes/<id>. Discovered labels/tags/kind/source
   are never rewritten, so discovered facts and user notes stay distinct.
   Layout positions live in localStorage keyed per user slug.
   ============================================================ */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var VIEW_W = 1200;
  var VIEW_H = 700;

  /* Reserved labels key holding user-owned annotations. */
  var ANNOTATION_KEY = 'annotation';
  /* Evidence prefix marking edges a user created manually. */
  var MANUAL_EVIDENCE_PREFIX = 'manual:';
  /* localStorage namespace for layout positions, one bucket per user. */
  var LAYOUT_PREFIX = 'nodedeck.topo.layout.v1:';
  var USER_SLUG_KEY = 'nodedeck.user';
  /* Beyond this many nodes, per-node name text is skipped (virtualization). */
  var LABEL_VIRT_THRESHOLD = 160;
  /* World-unit slack kept alive around the viewport during culling. */
  var CULL_MARGIN = 140;
  var AUTO_REFRESH_MS = 30000;
  /* Courtesy rate limit on read-only refresh clicks (discovery itself is
     never invoked from this panel). */
  var MIN_FETCH_GAP_MS = 4000;
  var RELATIONS = ['connects_to', 'depends_on', 'member_of', 'hosts'];
  var STATUSES = ['unknown', 'up', 'down', 'degraded'];
  var ICONS = {
    '': '', host: '\u{1F5A5}', container: '\u{1F4E6}', service: '\u2699',
    network: '\u{1F310}', device: '\u{1F4E1}', other: '\u25CF',
    star: '\u2605', shield: '\u{1F6E1}', flag: '\u2691'
  };
  var GROUP_COLORS = ['#a78bfa', '#22d3ee', '#ff8a3d', '#34d399', '#fbbf24', '#f87171'];

  /* ==================== pure helpers (exported for tests) ==================== */

  function annotationFromLabels(labels) {
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return {};
    var raw = labels[ANNOTATION_KEY];
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  /* Returns a NEW labels object: every discovered key is copied verbatim,
     only the reserved annotation key is replaced. Discovered facts survive. */
  function mergeAnnotationIntoLabels(labels, annotation) {
    var base = labels && typeof labels === 'object' && !Array.isArray(labels) ? labels : {};
    var next = {};
    Object.keys(base).forEach(function (key) {
      if (key !== ANNOTATION_KEY) next[key] = base[key];
    });
    next[ANNOTATION_KEY] = annotation && typeof annotation === 'object' ? annotation : {};
    return next;
  }

  function displayName(node, annotation) {
    var override = annotation && typeof annotation.label === 'string' ? annotation.label.trim() : '';
    if (override) return override;
    if (node && node.name) return String(node.name);
    if (node && node.id !== undefined && node.id !== null) return String(node.id);
    return 'node';
  }

  function effectiveStatus(node, annotation) {
    var ann = annotation && typeof annotation.status === 'string' ? annotation.status : '';
    if (ann) return ann;
    var labels = node && node.labels && typeof node.labels === 'object' ? node.labels : {};
    return typeof labels.status === 'string' && labels.status ? labels.status : 'unknown';
  }

  function layoutKey(userSlug) {
    return LAYOUT_PREFIX + (userSlug || 'local');
  }

  function userSlug() {
    try {
      var stored = window.localStorage.getItem(USER_SLUG_KEY);
      if (stored) return String(stored).slice(0, 64);
    } catch { /* storage unavailable — fall back to the local bucket */ }
    return 'local';
  }

  function byId(a, b) {
    return String(a.id).localeCompare(String(b.id));
  }

  /* Deterministic ring layout: same node set always yields the same slots,
     so refreshes without a saved layout stay stable. */
  function defaultPositions(nodes) {
    var sorted = (nodes || []).filter(function (n) {
      return n && n.id !== undefined && n.id !== null;
    }).slice().sort(byId);
    var cx = VIEW_W / 2, cy = VIEW_H / 2;
    var radius = Math.min(VIEW_W, VIEW_H) / 2 - 90;
    var pos = {};
    sorted.forEach(function (node, i) {
      var angle = sorted.length === 1 ? -Math.PI / 2 : (2 * Math.PI * i) / sorted.length - Math.PI / 2;
      pos[String(node.id)] = { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
    });
    return pos;
  }

  /* Saved (user-dragged) positions win over defaults; malformed entries are
     ignored. This is what makes a manual layout survive refresh AND later
     discovery updates: it lives outside the server data entirely. */
  function applyLayout(defaults, saved) {
    var out = {};
    Object.keys(defaults || {}).forEach(function (id) { out[id] = defaults[id]; });
    Object.keys(saved || {}).forEach(function (id) {
      var p = saved[id];
      if (p && typeof p.x === 'number' && typeof p.y === 'number' && isFinite(p.x) && isFinite(p.y)) {
        out[id] = { x: p.x, y: p.y };
      }
    });
    return out;
  }

  /* Fit-to-screen: scale + translate that frames every position inside the
     viewBox with padding. */
  function fitTransform(posById, viewW, viewH, padding) {
    var pad = typeof padding === 'number' ? padding : 60;
    var xs = [], ys = [];
    Object.keys(posById || {}).forEach(function (id) {
      var p = posById[id];
      if (p && typeof p.x === 'number' && typeof p.y === 'number') { xs.push(p.x); ys.push(p.y); }
    });
    if (!xs.length) return { scale: 1, tx: 0, ty: 0 };
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
    var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var w = Math.max(maxX - minX, 1) + pad * 2;
    var h = Math.max(maxY - minY, 1) + pad * 2;
    var scale = Math.min(viewW / w, viewH / h);
    scale = Math.max(0.2, Math.min(scale, 1.5));
    var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    return { scale: scale, tx: viewW / 2 - cx * scale, ty: viewH / 2 - cy * scale };
  }

  /* World-space rectangle currently visible through the view transform. */
  function computeViewRect(view, viewW, viewH) {
    var scale = view.scale > 0 ? view.scale : 1;
    return {
      x0: (0 - view.tx) / scale,
      x1: (viewW - view.tx) / scale,
      y0: (0 - view.ty) / scale,
      y1: (viewH - view.ty) / scale
    };
  }

  function isInsideView(x, y, rect, margin) {
    var m = typeof margin === 'number' ? margin : 0;
    return x >= rect.x0 - m && x <= rect.x1 + m && y >= rect.y0 - m && y <= rect.y1 + m;
  }

  /* One predicate covering search + every filter dropdown. Subnet/VLAN come
     from discovered label metadata; group/status/tag can come from either
     discovered labels or the user annotation. */
  function matchesFilters(entry, filters) {
    var f = filters || {};
    var node = entry && entry.node ? entry.node : {};
    var ann = entry && entry.annotation ? entry.annotation : {};
    var labels = node.labels && typeof node.labels === 'object' ? node.labels : {};
    var name = displayName(node, ann).toLowerCase();

    if (f.q) {
      var hay = [name].concat(Array.isArray(ann.tags) ? ann.tags : [],
        Array.isArray(node.tags) ? node.tags : [],
        typeof ann.note === 'string' ? [ann.note] : [],
        typeof ann.group === 'string' ? [ann.group] : []);
      var hit = hay.some(function (part) {
        return String(part).toLowerCase().indexOf(String(f.q).toLowerCase()) !== -1;
      });
      if (!hit) return false;
    }
    if (f.kind && node.kind !== f.kind) return false;
    if (f.source && node.source !== f.source) return false;
    if (f.group) {
      var group = typeof ann.group === 'string' ? ann.group : (typeof labels.group === 'string' ? labels.group : '');
      if (group !== f.group) return false;
    }
    if (f.status && effectiveStatus(node, ann) !== f.status) return false;
    if (f.subnet && String(labels.subnet || '') !== f.subnet) return false;
    if (f.vlan && String(labels.vlan || '') !== f.vlan) return false;
    if (f.tag) {
      var tagged = (Array.isArray(ann.tags) ? ann.tags : []).concat(Array.isArray(node.tags) ? node.tags : []);
      if (tagged.indexOf(f.tag) === -1) return false;
    }
    return true;
  }

  /* Keyboard navigation: nearest node whose centre lies in the requested
     half-plane, scored by distance along that axis then Euclidean tie-break. */
  function keyboardNeighbor(entries, fromId, dir) {
    var from = null;
    (entries || []).forEach(function (e) { if (String(e.id) === String(fromId)) from = e; });
    if (!from) return null;
    var best = null, bestScore = Infinity;
    (entries || []).forEach(function (e) {
      if (String(e.id) === String(fromId)) return;
      var dx = e.x - from.x, dy = e.y - from.y;
      var ok = false, primary = 0;
      if (dir === 'right' && dx > 0) { ok = true; primary = dx; }
      else if (dir === 'left' && dx < 0) { ok = true; primary = -dx; }
      else if (dir === 'down' && dy > 0) { ok = true; primary = dy; }
      else if (dir === 'up' && dy < 0) { ok = true; primary = -dy; }
      if (!ok) return;
      var score = primary + Math.sqrt(dx * dx + dy * dy) * 0.001;
      if (score < bestScore || (score === bestScore && String(e.id) < String(best ? best.id : ''))) {
        best = e; bestScore = score;
      }
    });
    return best ? String(best.id) : null;
  }

  function isManualEdge(edge) {
    return !!edge && typeof edge.evidence === 'string' &&
      edge.evidence.indexOf(MANUAL_EVIDENCE_PREFIX) === 0;
  }

  function serializeBundle(layout, annotations) {
    return {
      format: 'nodedeck-topology',
      version: 1,
      exportedAt: new Date().toISOString(),
      layout: layout && typeof layout === 'object' ? layout : {},
      annotations: annotations && typeof annotations === 'object' ? annotations : {}
    };
  }

  function parseBundle(text) {
    var parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || parsed.format !== 'nodedeck-topology') {
      throw new Error('Not a NodeDeck topology bundle.');
    }
    var layout = {}, annotations = {};
    Object.keys(parsed.layout || {}).forEach(function (id) {
      var p = parsed.layout[id];
      if (p && typeof p.x === 'number' && typeof p.y === 'number') layout[id] = { x: p.x, y: p.y };
    });
    Object.keys(parsed.annotations || {}).forEach(function (id) {
      var a = parsed.annotations[id];
      if (a && typeof a === 'object' && !Array.isArray(a)) annotations[id] = a;
    });
    return { layout: layout, annotations: annotations };
  }

  /* Incremental update diff: which nodes appeared, vanished or changed. */
  function diffNodes(prev, next) {
    var prevMap = Object.create(null), nextMap = Object.create(null);
    (prev || []).forEach(function (n) { if (n && n.id != null) prevMap[String(n.id)] = n; });
    (next || []).forEach(function (n) { if (n && n.id != null) nextMap[String(n.id)] = n; });
    var added = [], removed = [], changed = [];
    Object.keys(nextMap).forEach(function (id) {
      if (!prevMap[id]) added.push(nextMap[id]);
      else if (JSON.stringify(prevMap[id]) !== JSON.stringify(nextMap[id])) changed.push(nextMap[id]);
    });
    Object.keys(prevMap).forEach(function (id) {
      if (!nextMap[id]) removed.push(prevMap[id]);
    });
    return { added: added, removed: removed, changed: changed };
  }

  /* ==================== runtime state ==================== */

  var state = {
    built: false,
    nodes: [],
    edges: [],
    posById: {},
    savedLayout: {},
    annotations: {},      // nodeId -> annotation object (from reserved labels key)
    nodeEls: Object.create(null),
    edgeEls: Object.create(null),
    view: { scale: 1, tx: 0, ty: 0 },
    filters: { q: '', kind: '', source: '', group: '', status: '', subnet: '', vlan: '' },
    selectedId: null,
    showLabels: true,
    lastFetchAt: 0,
    autoTimer: null,
    cullQueued: false,
    els: null             // cached DOM references
  };

  function $id(id) { return document.getElementById(id); }

  function setStatus(text) {
    if (state.els.status) state.els.status.textContent = text || '';
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    return el;
  }

  function dom(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function findNode(id) {
    for (var i = 0; i < state.nodes.length; i += 1) {
      if (String(state.nodes[i].id) === String(id)) return state.nodes[i];
    }
    return null;
  }

  function findNodeByAny(idOrName) {
    var node = findNode(idOrName);
    if (node) return node;
    for (var i = 0; i < state.nodes.length; i += 1) {
      if (String(state.nodes[i].name) === String(idOrName)) return state.nodes[i];
    }
    return null;
  }

  /* ==================== storage ==================== */

  function readSavedLayout() {
    try {
      var raw = window.localStorage.getItem(layoutKey(userSlug()));
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }

  function writeSavedLayout(layout) {
    try { window.localStorage.setItem(layoutKey(userSlug()), JSON.stringify(layout)); } catch { /* quota/private mode */ }
  }

  function savePosition(nodeId, x, y) {
    var layout = readSavedLayout();
    layout[String(nodeId)] = { x: x, y: y };
    state.savedLayout = layout;
    writeSavedLayout(layout);
  }

  function clearSavedLayout() {
    try { window.localStorage.removeItem(layoutKey(userSlug())); } catch { /* ignore */ }
    state.savedLayout = {};
  }

  /* Defaults → in-memory session positions (when storage is unavailable) →
     saved user positions. Saved wins, so a dragged layout survives reloads
     and any number of discovery updates. */
  function computePositions(preserve) {
    var defaults = defaultPositions(state.nodes);
    var saved = readSavedLayout();
    var out = {};
    Object.keys(defaults).forEach(function (id) { out[id] = defaults[id]; });
    if (preserve) {
      Object.keys(preserve).forEach(function (id) {
        if (!saved[id] && preserve[id]) out[id] = preserve[id];
      });
    }
    Object.keys(saved).forEach(function (id) {
      var p = saved[id];
      if (p && typeof p.x === 'number' && typeof p.y === 'number') out[id] = { x: p.x, y: p.y };
    });
    state.savedLayout = saved;
    state.posById = out;
  }

  /* ==================== rendering ==================== */

  function deriveAnnotations() {
    state.annotations = Object.create(null);
    state.nodes.forEach(function (node) {
      state.annotations[String(node.id)] = annotationFromLabels(node.labels);
    });
  }

  function nodeClassFor(node, ann) {
    var cls = 'topo-node';
    if (node.source === 'discovered') cls += ' is-discovered';
    else if (node.source === 'adapter') cls += ' is-adapter';
    else cls += ' is-declared';
    if (Object.keys(ann || {}).length) cls += ' has-annotation';
    if (state.selectedId === String(node.id)) cls += ' is-selected';
    return cls;
  }

  function createNodeEl(node) {
    var ann = state.annotations[String(node.id)] || {};
    var p = state.posById[String(node.id)] || { x: 0, y: 0 };
    var g = svgEl('g', {
      'class': nodeClassFor(node, ann),
      transform: 'translate(' + p.x.toFixed(1) + ',' + p.y.toFixed(1) + ')',
      tabindex: '0',
      role: 'button',
      'data-id': String(node.id)
    });
    var glyph = ICONS[ann.icon] !== undefined && ICONS[ann.icon] !== '' ? ICONS[ann.icon] : (ICONS[node.kind] || '');
    g.appendChild(svgEl('circle', { r: '22' }));
    if (glyph) {
      var icon = svgEl('text', { 'class': 'topo-icon', y: '0', dy: '0.35em', 'text-anchor': 'middle' });
      icon.textContent = glyph;
      g.appendChild(icon);
    }
    var dot = svgEl('circle', {
      'class': 'topo-status-dot st-' + effectiveStatus(node, ann),
      cx: '15', cy: '-15', r: '5'
    });
    g.appendChild(dot);
    if (state.showLabels) {
      var name = svgEl('text', { 'class': 'topo-name', y: '38', 'text-anchor': 'middle' });
      name.textContent = displayName(node, ann).length > 26
        ? displayName(node, ann).slice(0, 25) + '…' : displayName(node, ann);
      g.appendChild(name);
      var kind = svgEl('text', { 'class': 'topo-kind', y: '50', 'text-anchor': 'middle' });
      kind.textContent = String(node.kind || 'node') + ' · ' + String(node.source || 'manual');
      g.appendChild(kind);
    }
    var tip = svgEl('title');
    tip.textContent = displayName(node, ann) + ' — ' + (node.kind || 'node') + ', ' +
      (node.source || 'manual') + ', status ' + effectiveStatus(node, ann);
    g.appendChild(tip);
    return g;
  }

  function updateNodeEl(node) {
    var id = String(node.id);
    var old = state.nodeEls[id];
    if (!old) return;
    var fresh = createNodeEl(node);
    state.nodesLayer.replaceChild(fresh, old);
    state.nodeEls[id] = fresh;
  }

  function removeNodeEl(id) {
    var el = state.nodeEls[String(id)];
    if (el && el.parentNode) el.parentNode.removeChild(el);
    delete state.nodeEls[String(id)];
    if (state.selectedId === String(id)) closeDrawer();
  }

  function createEdgeEl(edge) {
    var line = svgEl('line', { 'class': edgeClassFor(edge) });
    var tip = svgEl('title');
    tip.textContent = (edge.relation || 'link') + ' · ' +
      (isManualEdge(edge) ? 'manual link' : edge.verified ? 'verified' : 'inferred') +
      (edge.evidence ? ' · ' + edge.evidence : '');
    line.appendChild(tip);
    return line;
  }

  function edgeClassFor(edge) {
    if (isManualEdge(edge)) return 'topo-edge is-manual';
    return edge.verified ? 'topo-edge is-verified' : 'topo-edge is-inferred';
  }

  function updateEdgePositions() {
    state.edges.forEach(function (edge) {
      var el = state.edgeEls[String(edge.id)];
      if (!el) return;
      var a = state.posById[String(edge.sourceNodeId)];
      var b = state.posById[String(edge.targetNodeId)];
      if (!a || !b) { el.setAttribute('display', 'none'); return; }
      el.removeAttribute('display');
      el.setAttribute('x1', a.x.toFixed(1));
      el.setAttribute('y1', a.y.toFixed(1));
      el.setAttribute('x2', b.x.toFixed(1));
      el.setAttribute('y2', b.y.toFixed(1));
    });
  }

  function renderGroups() {
    while (state.groupsLayer.firstChild) state.groupsLayer.removeChild(state.groupsLayer.firstChild);
    var membersByGroup = Object.create(null);
    state.nodes.forEach(function (node) {
      var ann = state.annotations[String(node.id)] || {};
      var group = typeof ann.group === 'string' ? ann.group.trim() : '';
      if (!group) return;
      var p = state.posById[String(node.id)];
      if (!p) return;
      if (!membersByGroup[group]) membersByGroup[group] = [];
      membersByGroup[group].push(p);
    });
    var colorIdx = 0;
    Object.keys(membersByGroup).sort().forEach(function (group) {
      var pts = membersByGroup[group];
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      pts.forEach(function (p) {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      });
      var pad = 56;
      var rect = svgEl('rect', {
        'class': 'topo-group-hull',
        x: (minX - pad).toFixed(1), y: (minY - pad).toFixed(1),
        width: (maxX - minX + pad * 2).toFixed(1),
        height: (maxY - minY + pad * 2).toFixed(1),
        rx: '16',
        stroke: GROUP_COLORS[colorIdx % GROUP_COLORS.length],
        'data-group': group
      });
      state.groupsLayer.appendChild(rect);
      var label = svgEl('text', {
        'class': 'topo-group-label',
        x: (minX - pad + 8).toFixed(1),
        y: (minY - pad + 16).toFixed(1),
        fill: GROUP_COLORS[colorIdx % GROUP_COLORS.length]
      });
      label.textContent = group;
      state.groupsLayer.appendChild(label);
      colorIdx += 1;
    });
  }

  function renderAll() {
    state.showLabels = state.nodes.length <= LABEL_VIRT_THRESHOLD;
    while (state.edgesLayer.firstChild) state.edgesLayer.removeChild(state.edgesLayer.firstChild);
    while (state.nodesLayer.firstChild) state.nodesLayer.removeChild(state.nodesLayer.firstChild);
    state.nodeEls = Object.create(null);
    state.edgeEls = Object.create(null);
    state.edges.forEach(function (edge) {
      var el = createEdgeEl(edge);
      state.edgeEls[String(edge.id)] = el;
      state.edgesLayer.appendChild(el);
    });
    state.nodes.forEach(function (node) {
      var el = createNodeEl(node);
      state.nodeEls[String(node.id)] = el;
      state.nodesLayer.appendChild(el);
    });
    updateEdgePositions();
    renderGroups();
    applyFilters();
    applyView();
    updateStats();
  }

  /* ==================== view transform, pan, zoom, culling ==================== */

  function applyView() {
    state.world.setAttribute('transform',
      'translate(' + state.view.tx.toFixed(2) + ',' + state.view.ty.toFixed(2) + ') scale(' + state.view.scale.toFixed(4) + ')');
    scheduleCull();
  }

  function scheduleCull() {
    if (state.cullQueued) return;
    state.cullQueued = true;
    window.requestAnimationFrame(function () {
      state.cullQueued = false;
      cullNow();
    });
  }

  /* Viewport culling keeps large maps responsive: elements outside the
     visible world rect (+ margin) are hidden instead of being redrawn. */
  function cullNow() {
    var rect = computeViewRect(state.view, VIEW_W, VIEW_H);
    Object.keys(state.nodeEls).forEach(function (id) {
      var el = state.nodeEls[id];
      var p = state.posById[id];
      if (!p) return;
      var visible = isInsideView(p.x, p.y, rect, CULL_MARGIN) && nodePassesFilter(id);
      if (visible) el.removeAttribute('display');
      else el.setAttribute('display', 'none');
    });
    Object.keys(state.edgeEls).forEach(function (eid) {
      var el = state.edgeEls[eid];
      var edge = findEdge(eid);
      if (!edge) return;
      var a = state.posById[String(edge.sourceNodeId)];
      var b = state.posById[String(edge.targetNodeId)];
      if (!a || !b) { el.setAttribute('display', 'none'); return; }
      var visible = (isInsideView(a.x, a.y, rect, CULL_MARGIN) || isInsideView(b.x, b.y, rect, CULL_MARGIN)) &&
        nodePassesFilter(String(edge.sourceNodeId)) && nodePassesFilter(String(edge.targetNodeId));
      if (visible) el.removeAttribute('display');
      else el.setAttribute('display', 'none');
    });
  }

  function findEdge(id) {
    for (var i = 0; i < state.edges.length; i += 1) {
      if (String(state.edges[i].id) === String(id)) return state.edges[i];
    }
    return null;
  }

  function nodePassesFilter(id) {
    var node = findNode(id);
    if (!node) return false;
    return matchesFilters({ node: node, annotation: state.annotations[String(id)] || {} }, state.filters);
  }

  function svgPoint(clientX, clientY) {
    var rect = state.els.canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left) * (VIEW_W / rect.width),
      y: (clientY - rect.top) * (VIEW_H / rect.height)
    };
  }

  function toWorld(sx, sy) {
    return { x: (sx - state.view.tx) / state.view.scale, y: (sy - state.view.ty) / state.view.scale };
  }

  function zoomAt(sx, sy, factor) {
    var scale = Math.max(0.2, Math.min(state.view.scale * factor, 4));
    var w = toWorld(sx, sy);
    state.view.scale = scale;
    state.view.tx = sx - w.x * scale;
    state.view.ty = sy - w.y * scale;
    applyView();
  }

  function fitToScreen() {
    state.view = fitTransform(state.posById, VIEW_W, VIEW_H, 60);
    applyView();
  }

  function centerOn(p) {
    state.view.tx = VIEW_W / 2 - p.x * state.view.scale;
    state.view.ty = VIEW_H / 2 - p.y * state.view.scale;
    applyView();
  }

  /* ==================== filters & search ==================== */

  function applyFilters() {
    var shown = 0;
    state.nodes.forEach(function (node) {
      var id = String(node.id);
      var el = state.nodeEls[id];
      if (!el) return;
      var passes = matchesFilters({ node: node, annotation: state.annotations[id] || {} }, state.filters);
      if (passes) { el.classList.remove('is-filtered'); shown += 1; }
      else el.classList.add('is-filtered');
    });
    state.edges.forEach(function (edge) {
      var el = state.edgeEls[String(edge.id)];
      if (!el) return;
      var ok = nodePassesFilter(String(edge.sourceNodeId)) && nodePassesFilter(String(edge.targetNodeId));
      if (ok) el.classList.remove('is-filtered');
      else el.classList.add('is-filtered');
    });
    updateStats(shown);
    scheduleCull();
  }

  function updateStats(shownOverride) {
    if (!state.els.stats) return;
    var verified = 0, inferred = 0, manual = 0;
    state.edges.forEach(function (e) {
      if (isManualEdge(e)) manual += 1;
      else if (e.verified) verified += 1;
      else inferred += 1;
    });
    var annotated = Object.keys(state.annotations).filter(function (id) {
      return Object.keys(state.annotations[id] || {}).length > 0;
    }).length;
    var shown = typeof shownOverride === 'number' ? shownOverride : state.nodes.length;
    state.els.stats.textContent =
      shown + '/' + state.nodes.length + ' nodes shown · ' + state.edges.length + ' links · ' +
      verified + ' verified · ' + inferred + ' inferred · ' + manual + ' manual · ' +
      annotated + ' annotated';
  }

  function rebuildFilterOptions() {
    var groups = [], subnets = [], vlans = [], statuses = [];
    state.nodes.forEach(function (node) {
      var ann = state.annotations[String(node.id)] || {};
      var labels = node.labels && typeof node.labels === 'object' ? node.labels : {};
      var group = typeof ann.group === 'string' ? ann.group.trim() : '';
      if (group && groups.indexOf(group) === -1) groups.push(group);
      var subnet = String(labels.subnet || labels.network || '');
      if (subnet && subnets.indexOf(subnet) === -1) subnets.push(subnet);
      var vlan = String(labels.vlan || '');
      if (vlan && vlans.indexOf(vlan) === -1) vlans.push(vlan);
      var status = effectiveStatus(node, ann);
      if (statuses.indexOf(status) === -1) statuses.push(status);
    });
    fillSelect(state.els.filterGroup, groups, 'All groups');
    fillSelect(state.els.filterSubnet, subnets, 'All subnets');
    fillSelect(state.els.filterVlan, vlans, 'All VLANs');
    fillSelect(state.els.filterStatus, statuses, 'All statuses');
  }

  function fillSelect(select, values, placeholder) {
    if (!select) return;
    var current = select.value;
    while (select.firstChild) select.removeChild(select.firstChild);
    var opt = document.createElement('option');
    opt.value = '';
    opt.textContent = placeholder;
    select.appendChild(opt);
    values.forEach(function (value) {
      var o = document.createElement('option');
      o.value = value;
      o.textContent = value;
      select.appendChild(o);
    });
    if (values.indexOf(current) !== -1) select.value = current;
  }

  /* ==================== drawer ==================== */

  function openDrawer(id) {
    var node = findNode(id);
    if (!node) return;
    if (state.selectedId && state.selectedId !== String(id) && state.nodeEls[state.selectedId]) {
      state.nodeEls[state.selectedId].classList.remove('is-selected');
    }
    state.selectedId = String(id);
    if (state.nodeEls[String(id)]) state.nodeEls[String(id)].classList.add('is-selected');
    buildDrawer(node);
    state.els.drawer.hidden = false;
  }

  function closeDrawer() {
    if (state.selectedId && state.nodeEls[state.selectedId]) {
      state.nodeEls[state.selectedId].classList.remove('is-selected');
    }
    state.selectedId = null;
    if (state.els.drawer) state.els.drawer.hidden = true;
  }

  function factRow(label, value) {
    var row = dom('div', 'topo-fact-row');
    row.appendChild(dom('span', 'topo-fact-key', label));
    row.appendChild(dom('span', 'topo-fact-val', value === undefined || value === null || value === '' ? '—' : value));
    return row;
  }

  function buildDrawer(node) {
    var ann = state.annotations[String(node.id)] || {};
    var labels = node.labels && typeof node.labels === 'object' ? node.labels : {};
    var body = state.els.drawerBody;
    while (body.firstChild) body.removeChild(body.firstChild);
    state.els.drawerTitle.textContent = displayName(node, ann);

    /* --- discovered facts (read-only, never edited here) --- */
    var facts = dom('section', 'topo-drawer-section');
    facts.appendChild(dom('h4', null, 'Discovered facts'));
    facts.appendChild(factRow('Source', node.source || 'manual'));
    facts.appendChild(factRow('Kind', node.kind || 'other'));
    facts.appendChild(factRow('Address', labels.address || labels.ip));
    facts.appendChild(factRow('Vendor', labels.vendor));
    facts.appendChild(factRow('Subnet', labels.subnet || labels.network));
    facts.appendChild(factRow('VLAN', labels.vlan));
    facts.appendChild(factRow('Last seen', labels.lastSeen || labels.last_seen));
    facts.appendChild(factRow('Updated', node.updatedAt));
    if (Array.isArray(node.tags) && node.tags.length) facts.appendChild(factRow('Tags', node.tags.join(', ')));
    Object.keys(labels).forEach(function (key) {
      if (key === ANNOTATION_KEY) return;
      var value = typeof labels[key] === 'object' ? JSON.stringify(labels[key]) : labels[key];
      facts.appendChild(factRow('label.' + key, value));
    });
    body.appendChild(facts);

    /* --- user annotation (editable, stored under the reserved labels key) --- */
    var noteSection = dom('section', 'topo-drawer-section');
    noteSection.appendChild(dom('h4', null, 'Your annotation'));
    var fields = {};
    fields.label = addField(noteSection, 'Display label', 'text', ann.label);
    fields.group = addField(noteSection, 'Group', 'text', ann.group);
    fields.icon = addField(noteSection, 'Icon', 'select', ann.icon, Object.keys(ICONS));
    fields.tags = addField(noteSection, 'Tags (comma-separated)', 'text', (ann.tags || []).join(', '));
    fields.status = addField(noteSection, 'Status', 'select', ann.status, STATUSES);
    fields.lastSeen = addField(noteSection, 'Last seen (ISO date)', 'text', ann.lastSeen);
    fields.address = addField(noteSection, 'Address', 'text', ann.address);
    fields.vendor = addField(noteSection, 'Vendor', 'text', ann.vendor);
    var noteWrap = dom('div', 'topo-field');
    noteWrap.appendChild(dom('label', null, 'Note'));
    fields.note = document.createElement('textarea');
    fields.note.rows = 3;
    fields.note.value = ann.note || '';
    noteWrap.appendChild(fields.note);
    noteSection.appendChild(noteWrap);
    var actions = dom('div', 'topo-drawer-actions');
    var saveBtn = dom('button', 'admin-btn sm', 'Save annotation');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', function () { saveAnnotation(node, fields); });
    var clearBtn = dom('button', 'admin-btn sm ghost', 'Clear annotation');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', function () { saveAnnotation(node, fields, true); });
    actions.appendChild(saveBtn);
    actions.appendChild(clearBtn);
    noteSection.appendChild(actions);
    body.appendChild(noteSection);

    /* --- relationships with confidence --- */
    var relSection = dom('section', 'topo-drawer-section');
    relSection.appendChild(dom('h4', null, 'Relationships'));
    var related = state.edges.filter(function (e) {
      return String(e.sourceNodeId) === String(node.id) || String(e.targetNodeId) === String(node.id);
    });
    if (!related.length) relSection.appendChild(dom('p', 'topo-empty', 'No links yet.'));
    related.forEach(function (edge) {
      var otherId = String(edge.sourceNodeId) === String(node.id) ? edge.targetNodeId : edge.sourceNodeId;
      var other = findNode(otherId);
      var row = dom('div', 'topo-rel-row');
      var confidence = isManualEdge(edge) ? 'manual link' : edge.verified ? 'verified' : 'inferred';
      row.appendChild(dom('span', 'topo-rel-text',
        (edge.relation || 'link') + ' ↔ ' + (other ? displayName(other, state.annotations[String(otherId)] || {}) : otherId) +
        ' · ' + confidence + (edge.evidence ? ' · ' + edge.evidence : '')));
      if (isManualEdge(edge)) {
        var del = dom('button', 'admin-btn sm danger', 'Remove');
        del.type = 'button';
        del.addEventListener('click', function () { deleteManualEdge(edge); });
        row.appendChild(del);
      }
      relSection.appendChild(row);
    });
    /* Custom link creator — the ONLY way this UI creates an edge, and only
       on explicit user action. No automatic inference (never from subnet). */
    var linkForm = dom('div', 'topo-link-form');
    var targetSel = document.createElement('select');
    state.nodes.forEach(function (candidate) {
      if (String(candidate.id) === String(node.id)) return;
      var o = document.createElement('option');
      o.value = candidate.id;
      o.textContent = displayName(candidate, state.annotations[String(candidate.id)] || {});
      targetSel.appendChild(o);
    });
    var relSel = document.createElement('select');
    RELATIONS.forEach(function (rel) {
      var o = document.createElement('option');
      o.value = rel;
      o.textContent = rel;
      relSel.appendChild(o);
    });
    var addLink = dom('button', 'admin-btn sm', 'Add custom link');
    addLink.type = 'button';
    addLink.addEventListener('click', function () { addCustomLink(node, targetSel.value, relSel.value); });
    linkForm.appendChild(targetSel);
    linkForm.appendChild(relSel);
    linkForm.appendChild(addLink);
    relSection.appendChild(linkForm);
    body.appendChild(relSection);
  }

  function addField(section, labelText, type, value, options) {
    var wrap = dom('div', 'topo-field');
    wrap.appendChild(dom('label', null, labelText));
    var input;
    if (type === 'select') {
      input = document.createElement('select');
      var empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '—';
      input.appendChild(empty);
      (options || []).forEach(function (opt) {
        var o = document.createElement('option');
        o.value = opt;
        o.textContent = opt || '(none)';
        input.appendChild(o);
      });
    } else {
      input = document.createElement('input');
      input.type = type;
    }
    input.value = value == null ? '' : String(value);
    wrap.appendChild(input);
    section.appendChild(wrap);
    return input;
  }

  function readAnnotationFields(fields) {
    var ann = {};
    if (fields.label.value.trim()) ann.label = fields.label.value.trim();
    if (fields.group.value.trim()) ann.group = fields.group.value.trim();
    if (fields.icon.value) ann.icon = fields.icon.value;
    var tags = fields.tags.value.split(',').map(function (t) { return t.trim(); }).filter(Boolean);
    if (tags.length) ann.tags = tags;
    if (fields.status.value) ann.status = fields.status.value;
    if (fields.lastSeen.value.trim()) ann.lastSeen = fields.lastSeen.value.trim();
    if (fields.address.value.trim()) ann.address = fields.address.value.trim();
    if (fields.vendor.value.trim()) ann.vendor = fields.vendor.value.trim();
    if (fields.note.value.trim()) ann.note = fields.note.value.trim();
    ann.updatedAt = new Date().toISOString();
    return ann;
  }

  /* ==================== API writes ==================== */

  function apiWrite(method, path, body) {
    return fetch(path, {
      method: method,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
      if (res.status === 401) throw new Error('Sign in with an admin account to edit the topology.');
      if (res.status === 403) throw new Error('Operator sign-in required to edit the topology.');
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (payload) {
          throw new Error(payload.error || ('Request failed (' + res.status + ').'));
        });
      }
      return res.json();
    });
  }

  function saveAnnotation(node, fields, clearing) {
    var ann = clearing ? {} : readAnnotationFields(fields);
    var labels = mergeAnnotationIntoLabels(node.labels, ann);
    apiWrite('PUT', '/api/v1/topology/nodes/' + encodeURIComponent(node.id), { labels: labels })
      .then(function (updated) {
        replaceNode(updated);
        state.annotations[String(node.id)] = annotationFromLabels(updated.labels);
        updateNodeEl(updated);
        renderGroups();
        rebuildFilterOptions();
        applyFilters();
        setStatus(clearing ? 'Annotation cleared.' : 'Annotation saved.');
        if (state.selectedId === String(node.id)) buildDrawer(findNode(node.id) || updated);
      })
      .catch(function (err) { setStatus(err.message); });
  }

  function replaceNode(updated) {
    for (var i = 0; i < state.nodes.length; i += 1) {
      if (String(state.nodes[i].id) === String(updated.id)) { state.nodes[i] = updated; return; }
    }
    state.nodes.push(updated);
  }

  function addCustomLink(node, targetId, relation) {
    if (!targetId) { setStatus('Pick a target node for the custom link.'); return; }
    apiWrite('POST', '/api/v1/topology/edges', {
      sourceNodeId: node.id,
      targetNodeId: targetId,
      relation: relation || 'connects_to',
      verified: true,
      evidence: MANUAL_EVIDENCE_PREFIX + 'created from the topology map'
    }).then(function (edge) {
      state.edges.push(edge);
      var el = createEdgeEl(edge);
      state.edgeEls[String(edge.id)] = el;
      state.edgesLayer.appendChild(el);
      updateEdgePositions();
      applyFilters();
      setStatus('Custom link added.');
      if (state.selectedId) openDrawer(state.selectedId);
    }).catch(function (err) { setStatus(err.message); });
  }

  function deleteManualEdge(edge) {
    apiWrite('DELETE', '/api/v1/topology/edges/' + encodeURIComponent(edge.id))
      .then(function () {
        state.edges = state.edges.filter(function (e) { return String(e.id) !== String(edge.id); });
        var el = state.edgeEls[String(edge.id)];
        if (el && el.parentNode) el.parentNode.removeChild(el);
        delete state.edgeEls[String(edge.id)];
        applyFilters();
        setStatus('Custom link removed.');
        if (state.selectedId) openDrawer(state.selectedId);
      }).catch(function (err) { setStatus(err.message); });
  }

  /* ==================== load / incremental refresh ==================== */

  function loadGraph() {
    setStatus('Loading topology…');
    return Promise.all([
      fetch('/api/v1/topology/nodes', { credentials: 'include' }),
      fetch('/api/v1/topology/edges', { credentials: 'include' })
    ]).then(function (responses) {
      state.lastFetchAt = Date.now();
      if (responses[0].status === 401 || responses[1].status === 401) {
        setStatus('Sign in with an admin account to view the network topology.');
        return false;
      }
      if (!responses[0].ok || !responses[1].ok) throw new Error('Topology request failed');
      return Promise.all([responses[0].json(), responses[1].json()]).then(function (data) {
        state.nodes = Array.isArray(data[0].nodes) ? data[0].nodes : [];
        state.edges = Array.isArray(data[1].edges) ? data[1].edges : [];
        deriveAnnotations();
        computePositions(null);
        rebuildFilterOptions();
        renderAll();
        fitToScreen();
        setStatus('');
        return true;
      });
    }).catch(function (err) {
      setStatus('Could not load the topology — ' + err.message);
      return false;
    });
  }

  /* Incremental update: fetch read-only, diff, patch only what changed.
     Existing positions are preserved, so neither discovery updates nor
     refreshes disturb a manually arranged layout. */
  function refreshIncremental() {
    return Promise.all([
      fetch('/api/v1/topology/nodes', { credentials: 'include' }),
      fetch('/api/v1/topology/edges', { credentials: 'include' })
    ]).then(function (responses) {
      state.lastFetchAt = Date.now();
      /* Issue #80: mirror loadGraph's 401 branch — when the session expires,
         stop polling instead of failing every 30s until the panel is closed. */
      if (responses[0].status === 401 || responses[1].status === 401) {
        setStatus('Sign in with an admin account to view the network topology.');
        stop();
        return false;
      }
      if (!responses[0].ok || !responses[1].ok) throw new Error('Refresh failed');
      return Promise.all([responses[0].json(), responses[1].json()]);
    }).then(function (data) {
      var prevNodes = state.nodes;
      var prevEdges = state.edges;
      var nextNodes = Array.isArray(data[0].nodes) ? data[0].nodes : [];
      var nextEdges = Array.isArray(data[1].edges) ? data[1].edges : [];
      state.nodes = nextNodes;
      state.edges = nextEdges;
      deriveAnnotations();
      var previousPos = state.posById;
      computePositions(previousPos);
      var diff = diffNodes(prevNodes, nextNodes);
      diff.removed.forEach(function (node) { removeNodeEl(node.id); });
      diff.added.forEach(function (node) {
        var el = createNodeEl(node);
        state.nodeEls[String(node.id)] = el;
        state.nodesLayer.appendChild(el);
      });
      diff.changed.forEach(function (node) { updateNodeEl(node); });
      /* Reconcile edges incrementally too. */
      var prevEdgeIds = Object.create(null);
      prevEdges.forEach(function (e) { prevEdgeIds[String(e.id)] = e; });
      state.edges.forEach(function (edge) {
        if (!state.edgeEls[String(edge.id)]) {
          var el = createEdgeEl(edge);
          state.edgeEls[String(edge.id)] = el;
          state.edgesLayer.appendChild(el);
        }
      });
      Object.keys(prevEdgeIds).forEach(function (eid) {
        if (!findEdge(eid)) {
          var el = state.edgeEls[eid];
          if (el && el.parentNode) el.parentNode.removeChild(el);
          delete state.edgeEls[eid];
        }
      });
      updateEdgePositions();
      renderGroups();
      rebuildFilterOptions();
      applyFilters();
      scheduleCull();
      setStatus('Topology refreshed.');
      return true;
    }).catch(function (err) {
      setStatus('Refresh failed — ' + err.message);
      return false;
    });
  }

  /* ==================== import / export ==================== */

  function exportBundle() {
    var annotations = {};
    state.nodes.forEach(function (node) {
      var ann = state.annotations[String(node.id)] || {};
      if (Object.keys(ann).length) annotations[String(node.id)] = ann;
    });
    var bundle = serializeBundle(readSavedLayout(), annotations);
    var blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'nodedeck-topology.json';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('Exported layout + annotations as JSON.');
  }

  function importBundleText(text) {
    var bundle;
    try {
      bundle = parseBundle(text);
    } catch (err) {
      setStatus('Import failed: ' + err.message);
      return;
    }
    /* Layout merges into this browser's storage immediately. */
    var merged = readSavedLayout();
    Object.keys(bundle.layout).forEach(function (id) { merged[id] = bundle.layout[id]; });
    writeSavedLayout(merged);
    computePositions(state.posById);
    renderAll();
    /* Annotations are pushed to the server where the node still exists. */
    var applied = 0, skipped = 0;
    var tasks = Object.keys(bundle.annotations).map(function (key) {
      var node = findNodeByAny(key);
      if (!node) { skipped += 1; return Promise.resolve(); }
      return apiWrite('PUT', '/api/v1/topology/nodes/' + encodeURIComponent(node.id), {
        labels: mergeAnnotationIntoLabels(node.labels, bundle.annotations[key])
      }).then(function (updated) {
        applied += 1;
        replaceNode(updated);
        state.annotations[String(node.id)] = annotationFromLabels(updated.labels);
      }).catch(function () { skipped += 1; });
    });
    Promise.all(tasks).then(function () {
      deriveAnnotationsFromCache();
      renderAll();
      setStatus('Imported layout; ' + applied + ' annotation(s) applied, ' + skipped + ' skipped.');
    });
  }

  function deriveAnnotationsFromCache() {
    state.nodes.forEach(function (node) {
      state.annotations[String(node.id)] = annotationFromLabels(node.labels);
    });
  }

  function resetLayout() {
    clearSavedLayout();
    computePositions(null);
    renderAll();
    fitToScreen();
    setStatus('Layout reset to the automatic arrangement.');
  }

  /* ==================== interactions ==================== */

  function bindInteractions() {
    var canvas = state.els.canvas;

    /* Wheel zoom anchored at the cursor. */
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var pt = svgPoint(e.clientX, e.clientY);
      zoomAt(pt.x, pt.y, e.deltaY > 0 ? 0.9 : 1.1);
    }, { passive: false });

    /* Background drag pans; node drag repositions. */
    canvas.addEventListener('pointerdown', function (e) {
      var nodeG = e.target.closest ? e.target.closest('.topo-node') : null;
      if (nodeG) startNodeDrag(nodeG, e);
      else startPan(e);
    });

    /* Keyboard navigation on the graph surface. */
    canvas.addEventListener('keydown', function (e) {
      var nodeG = e.target.closest ? e.target.closest('.topo-node') : null;
      if (nodeG) {
        var id = nodeG.getAttribute('data-id');
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDrawer(id);
          return;
        }
        var dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
        if (dirs[e.key]) {
          e.preventDefault();
          var nextId = keyboardNeighbor(visibleEntries(), id, dirs[e.key]);
          if (nextId && state.nodeEls[nextId]) {
            centerOn(state.posById[nextId]);
            state.nodeEls[nextId].focus();
          }
          return;
        }
      }
      if (e.key === 'Escape') { closeDrawer(); return; }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(VIEW_W / 2, VIEW_H / 2, 1.2); return; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(VIEW_W / 2, VIEW_H / 2, 1 / 1.2); return; }
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); fitToScreen(); return; }
      if (e.key === '/') { e.preventDefault(); state.els.search.focus(); }
    });

    state.els.search.addEventListener('input', function () {
      state.filters.q = state.els.search.value.trim();
      applyFilters();
    });
    state.els.search.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        jumpToFirstMatch();
      }
    });

    [['filterKind', 'kind'], ['filterSource', 'source'], ['filterGroup', 'group'],
      ['filterStatus', 'status'], ['filterSubnet', 'subnet'], ['filterVlan', 'vlan']].forEach(function (pair) {
      var sel = state.els[pair[0]];
      if (!sel) return;
      sel.addEventListener('change', function () {
        state.filters[pair[1]] = sel.value;
        applyFilters();
      });
    });

    state.els.fit.addEventListener('click', fitToScreen);
    state.els.zoomIn.addEventListener('click', function () { zoomAt(VIEW_W / 2, VIEW_H / 2, 1.2); });
    state.els.zoomOut.addEventListener('click', function () { zoomAt(VIEW_W / 2, VIEW_H / 2, 1 / 1.2); });
    state.els.resetLayout.addEventListener('click', resetLayout);
    state.els.refresh.addEventListener('click', function () {
      if (Date.now() - state.lastFetchAt < MIN_FETCH_GAP_MS) {
        setStatus('Please wait a moment before refreshing again.');
        return;
      }
      refreshIncremental();
    });
    state.els.export.addEventListener('click', exportBundle);
    state.els.import.addEventListener('click', function () { state.els.importFile.click(); });
    state.els.importFile.addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { importBundleText(String(reader.result)); };
      reader.readAsText(file);
      e.target.value = '';
    });
    state.els.drawerClose.addEventListener('click', closeDrawer);
  }

  function visibleEntries() {
    var entries = [];
    state.nodes.forEach(function (node) {
      var id = String(node.id);
      if (!nodePassesFilter(id)) return;
      var p = state.posById[id];
      if (p) entries.push({ id: id, x: p.x, y: p.y });
    });
    return entries;
  }

  function jumpToFirstMatch() {
    var match = null;
    state.nodes.forEach(function (node) {
      if (!match && matchesFilters({ node: node, annotation: state.annotations[String(node.id)] || {} }, state.filters)) {
        match = node;
      }
    });
    if (!match) { setStatus('No nodes match the current search/filters.'); return; }
    centerOn(state.posById[String(match.id)]);
    openDrawer(match.id);
    if (state.nodeEls[String(match.id)]) state.nodeEls[String(match.id)].focus();
  }

  function startPan(e) {
    var start = svgPoint(e.clientX, e.clientY);
    var origin = { tx: state.view.tx, ty: state.view.ty };
    function onMove(ev) {
      var pt = svgPoint(ev.clientX, ev.clientY);
      state.view.tx = origin.tx + (pt.x - start.x);
      state.view.ty = origin.ty + (pt.y - start.y);
      applyView();
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function startNodeDrag(nodeG, e) {
    var id = nodeG.getAttribute('data-id');
    var node = findNode(id);
    if (!node) return;
    var startPos = state.posById[id] || { x: 0, y: 0 };
    var screenStart = svgPoint(e.clientX, e.clientY);
    var startPt = toWorld(screenStart.x, screenStart.y);
    var movedPx = 0;
    function onMove(ev) {
      var sp = svgPoint(ev.clientX, ev.clientY);
      movedPx = Math.max(movedPx, Math.hypot(sp.x - screenStart.x, sp.y - screenStart.y) * state.els.canvas.getBoundingClientRect().width / VIEW_W);
      var wp = toWorld(sp.x, sp.y);
      var nx = startPos.x + (wp.x - startPt.x);
      var ny = startPos.y + (wp.y - startPt.y);
      state.posById[id] = { x: nx, y: ny };
      nodeG.setAttribute('transform', 'translate(' + nx.toFixed(1) + ',' + ny.toFixed(1) + ')');
      updateEdgePositions();
      scheduleCull();
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (movedPx < 4) {
        openDrawer(id);           // treated as a click/select
        return;
      }
      savePosition(id, state.posById[id].x, state.posById[id].y);
      renderGroups();
      setStatus('Position saved for ' + displayName(node, state.annotations[id] || {}) + '.');
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  /* ==================== lifecycle ==================== */

  function open(panel) {
    if (!panel) return;
    if (state.built) {
      if (!panel.hidden) refreshIncremental();
      return;
    }
    var required = ['topo-canvas', 'topo-world', 'topo-groups', 'topo-edges', 'topo-nodes',
      'topo-status', 'topo-stats', 'topo-search', 'topo-fit', 'topo-reset-layout',
      'topo-refresh', 'topo-export', 'topo-import', 'topo-import-file',
      'topo-zoom-in', 'topo-zoom-out', 'topo-drawer', 'topo-drawer-title',
      'topo-drawer-close', 'topo-drawer-body'];
    var missing = required.filter(function (rid) { return !$id(rid); });
    if (missing.length) return;   // markup not present — stay inert
    state.built = true;
    state.els = {
      canvas: $id('topo-canvas'), world: $id('topo-world'),
      groupsLayer: $id('topo-groups'), edgesLayer: $id('topo-edges'), nodesLayer: $id('topo-nodes'),
      status: $id('topo-status'), stats: $id('topo-stats'), search: $id('topo-search'),
      fit: $id('topo-fit'), resetLayout: $id('topo-reset-layout'), refresh: $id('topo-refresh'),
      export: $id('topo-export'), import: $id('topo-import'), importFile: $id('topo-import-file'),
      zoomIn: $id('topo-zoom-in'), zoomOut: $id('topo-zoom-out'),
      drawer: $id('topo-drawer'), drawerTitle: $id('topo-drawer-title'),
      drawerClose: $id('topo-drawer-close'), drawerBody: $id('topo-drawer-body'),
      filterKind: $id('topo-filter-kind'), filterSource: $id('topo-filter-source'),
      filterGroup: $id('topo-filter-group'), filterStatus: $id('topo-filter-status'),
      filterSubnet: $id('topo-filter-subnet'), filterVlan: $id('topo-filter-vlan')
    };
    bindInteractions();
    loadGraph().then(function (ok) {
      if (ok && !state.autoTimer) {
        /* Gentle incremental polling while the panel is visible; purely
           read-only GETs — discovery endpoints are never touched. */
        state.autoTimer = window.setInterval(function () {
          if (document.hidden || panel.hidden) return;
          refreshIncremental();
        }, AUTO_REFRESH_MS);
      }
    });
  }

  function stop() {
    if (state.autoTimer) {
      window.clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
  }

  window.NodeDeckTopologyMap = {
    ANNOTATION_KEY: ANNOTATION_KEY,
    MANUAL_EVIDENCE_PREFIX: MANUAL_EVIDENCE_PREFIX,
    LAYOUT_PREFIX: LAYOUT_PREFIX,
    LABEL_VIRT_THRESHOLD: LABEL_VIRT_THRESHOLD,
    annotationFromLabels: annotationFromLabels,
    mergeAnnotationIntoLabels: mergeAnnotationIntoLabels,
    displayName: displayName,
    effectiveStatus: effectiveStatus,
    layoutKey: layoutKey,
    userSlug: userSlug,
    defaultPositions: defaultPositions,
    applyLayout: applyLayout,
    fitTransform: fitTransform,
    computeViewRect: computeViewRect,
    isInsideView: isInsideView,
    matchesFilters: matchesFilters,
    keyboardNeighbor: keyboardNeighbor,
    isManualEdge: isManualEdge,
    serializeBundle: serializeBundle,
    parseBundle: parseBundle,
    diffNodes: diffNodes,
    open: open,
    stop: stop
  };
})();