/* Live public world map for the landing page. Polls the sanitized public endpoint. */
(function () {
  "use strict";

  const svg = document.getElementById("wmap-svg");
  if (!svg) return;

  const W = 1000;
  const H = 500;
  const NS = "http://www.w3.org/2000/svg";
  const POLL_MS = 4000;
  const state = {
    geo: null,
    geoPromise: null,
    nodes: [],
    summary: {},
    view: { k: 1, x: 0, y: 0 },
    previousKinds: new Map(),
    drag: null,
    suppressClick: false,
    loading: true,
    fetching: false,
    timer: null,
    measureCtx: null,
  };

  const el = {
    viewport: document.getElementById("wmap-viewport"),
    graticule: document.getElementById("wmap-graticule"),
    land: document.getElementById("wmap-land"),
    markers: document.getElementById("wmap-markers"),
    loading: document.getElementById("wmap-loading"),
    tooltip: document.getElementById("wmap-tooltip"),
    online: document.getElementById("wmap-online"),
    offline: document.getElementById("wmap-offline"),
    updated: document.getElementById("wmap-updated"),
    stage: document.getElementById("wmap-stage") || svg.parentElement,
  };

  function makeSvg(tag, attrs) {
    const node = document.createElementNS(NS, tag);
    Object.entries(attrs || {}).forEach(([key, value]) => node.setAttribute(key, String(value)));
    return node;
  }

  function project(lat, lon) {
    return {
      x: ((Number(lon) + 180) / 360) * W,
      y: ((90 - Number(lat)) / 180) * H,
    };
  }

  function measure() {
    if (!state.measureCtx) {
      const canvas = document.createElement("canvas");
      state.measureCtx = canvas.getContext("2d");
      state.measureCtx.font = '500 10px "IBM Plex Mono", ui-monospace, monospace';
    }
    return state.measureCtx;
  }

  function kindOf(node) {
    if (node.online) return "online";
    if (node.trust_state === "pending" && !node.connected_before) return "pending";
    return "offline";
  }

  function locationText(node) {
    if (!node.geo) return "Location unavailable";
    const place = node.geo.city || node.geo.region || "";
    const country = node.geo.country || "";
    const text = [place, country].filter(Boolean).join(", ");
    if (text) return text;
    return Number(node.geo.latitude).toFixed(2) + ", " + Number(node.geo.longitude).toFixed(2);
  }

  function statusText(node) {
    if (node.online) return "online";
    if (node.connected_before) return "offline · previously connected";
    return node.trust_state === "pending" ? "pending approval" : "offline";
  }

  function updateSummary(summary) {
    state.summary = summary || {};
    if (el.online) el.online.textContent = summary && summary.online != null ? summary.online : "—";
    if (el.offline) el.offline.textContent = summary && summary.offline != null ? summary.offline : "—";
  }

  function setLoading(show, message) {
    state.loading = Boolean(show);
    if (!el.loading) return;
    el.loading.hidden = !show;
    if (message) el.loading.textContent = message;
  }

  function ensureGeometry() {
    if (state.geo) return Promise.resolve(state.geo);
    if (state.geoPromise) return state.geoPromise;
    state.geoPromise = fetch("/admin/world-geo.json", { cache: "force-cache" })
      .then((response) => {
        if (!response.ok) throw new Error("geometry " + response.status);
        return response.json();
      })
      .then((geo) => {
        state.geo = geo;
        if (el.land) el.land.setAttribute("d", geo.land || "");
        const lines = [];
        for (let lat = -80; lat <= 80; lat += 20) {
          if (lat === 0) continue;
          const y = ((90 - lat) / 180) * H;
          lines.push("M0 " + y.toFixed(1) + "H" + W);
        }
        for (let lon = -160; lon <= 160; lon += 20) {
          if (lon === 0) continue;
          const x = ((lon + 180) / 360) * W;
          lines.push("M" + x.toFixed(1) + " 0V" + H);
        }
        lines.push("M0 250H" + W, "M500 0V" + H);
        if (el.graticule) el.graticule.setAttribute("d", lines.join(""));
        return geo;
      })
      .catch((error) => {
        state.geoPromise = null;
        throw error;
      });
    return state.geoPromise;
  }

  function clampView() {
    const view = state.view;
    view.k = Math.max(1, Math.min(8, view.k));
    view.x = Math.max(W - W * view.k, Math.min(0, view.x));
    view.y = Math.max(H - H * view.k, Math.min(0, view.y));
    if (view.k <= 1.0001) {
      view.k = 1;
      view.x = 0;
      view.y = 0;
    }
  }

  function applyTransform() {
    if (!el.viewport) return;
    const view = state.view;
    el.viewport.setAttribute(
      "transform",
      "translate(" + view.x.toFixed(2) + " " + view.y.toFixed(2) + ") scale(" + view.k.toFixed(3) + ")"
    );
  }

  function eventPoint(clientX, clientY) {
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(rect.width / W, rect.height / H) || 1;
    const offsetX = (rect.width - W * scale) / 2;
    const offsetY = (rect.height - H * scale) / 2;
    return {
      x: (clientX - rect.left - offsetX) / scale,
      y: (clientY - rect.top - offsetY) / scale,
    };
  }

  function zoomAt(clientX, clientY, factor) {
    const point = eventPoint(clientX, clientY);
    const view = state.view;
    const worldX = (point.x - view.x) / view.k;
    const worldY = (point.y - view.y) / view.k;
    view.k = Math.max(1, Math.min(8, view.k * factor));
    view.x = point.x - worldX * view.k;
    view.y = point.y - worldY * view.k;
    clampView();
    applyTransform();
  }

  function overlaps(a, b, pad) {
    return !(
      a.x + a.w + pad <= b.x ||
      b.x + b.w + pad <= a.x ||
      a.y + a.h + pad <= b.y ||
      b.y + b.h + pad <= a.y
    );
  }

  function placeLabel(ax, ay, w, h, occupied) {
    const candidates = [];
    const rows = [-9, -28, 10, 29, -47, -66, 48, -85, 67, -104, 86, -123, 105, 124];
    rows.forEach((dy) => {
      candidates.push([12, dy], [-w - 12, dy]);
    });
    candidates.push(
      [-w / 2, -40], [-w / 2, 22], [-w / 2, -59], [-w / 2, 41],
      [-w / 2, -78], [-w / 2, 60], [-w / 2, -97], [-w / 2, 79]
    );
    let best = null;
    let bestScore = Infinity;
    for (let index = 0; index < candidates.length; index++) {
      const offset = candidates[index];
      const x = Math.max(4, Math.min(W - w - 4, ax + offset[0]));
      const y = Math.max(4, Math.min(H - h - 4, ay + offset[1]));
      const rect = { x, y, w, h };
      let collisions = 0;
      for (const item of occupied) {
        if (overlaps(rect, item, 3)) collisions++;
      }
      const score = collisions * 10000 + index * 17 + Math.abs(x - ax) + Math.abs(y - ay);
      if (score < bestScore) {
        bestScore = score;
        best = { x, y };
      }
    }
    return best;
  }

  function renderMarkers() {
    if (!el.markers) return;
    el.markers.innerHTML = "";
    const located = state.nodes.filter((node) => {
      if (!node.geo) return false;
      const lat = Number(node.geo.latitude);
      const lon = Number(node.geo.longitude);
      return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
    });
    applyTransform();
    if (!located.length) {
      setLoading(true, state.nodes.length ? "No located nodes to display" : "No nodes to display");
      return;
    }
    setLoading(false);

    const groups = new Map();
    for (const node of located) {
      const point = project(node.geo.latitude, node.geo.longitude);
      const key = point.x.toFixed(3) + "," + point.y.toFixed(3);
      if (!groups.has(key)) groups.set(key, { x: point.x, y: point.y, nodes: [] });
      groups.get(key).nodes.push(node);
    }

    const pinLayer = makeSvg("g", {});
    const labelLayer = makeSvg("g", {});
    const occupied = [];
    const ordered = Array.from(groups.values()).sort((a, b) => a.x - b.x || a.y - b.y);

    for (const group of ordered) {
      const sorted = group.nodes.slice().sort((a, b) => {
        const rank = (node) => (kindOf(node) === "online" ? 2 : kindOf(node) === "pending" ? 1 : 0);
        return rank(a) - rank(b);
      });
      if (sorted.length > 1) {
        pinLayer.appendChild(
          makeSvg("circle", {
            cx: group.x.toFixed(2),
            cy: group.y.toFixed(2),
            r: "8.8",
            class: "wm-cluster-ring",
          })
        );
      }
      for (const node of sorted) {
        const kind = kindOf(node);
        const changed = state.previousKinds.has(node.worker_label) &&
          state.previousKinds.get(node.worker_label) !== kind;
        const pin = makeSvg("g", {
          class: "wm-pin-group kind-" + kind + (changed ? " changed" : ""),
          "data-label": node.worker_label,
        });
        if (kind === "online") {
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "4.5", class: "wm-pin-pulse" }));
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "4.8", class: "wm-pin wm-pin-online" }));
        } else if (kind === "pending") {
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "6.1", class: "wm-pin-outline" }));
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "4.4", class: "wm-pin wm-pin-pending" }));
        } else {
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "6.3", class: "wm-pin-outline" }));
          pin.appendChild(makeSvg("circle", { cx: group.x.toFixed(2), cy: group.y.toFixed(2), r: "4.4", class: "wm-pin wm-pin-offline" }));
        }
        pinLayer.appendChild(pin);
      }
      for (const node of sorted) {
        const kind = kindOf(node);
        const text = node.worker_label;
        const textWidth = Math.ceil(measure().measureText(text).width);
        const w = textWidth + 28;
        const h = 18;
        const pos = placeLabel(group.x, group.y, w, h, occupied);
        occupied.push({ x: pos.x, y: pos.y, w, h });
        const label = makeSvg("g", {
          class: "wm-label kind-" + kind,
          "data-label": node.worker_label,
        });
        const endX = Math.max(pos.x, Math.min(group.x, pos.x + w));
        const endY = Math.max(pos.y, Math.min(group.y, pos.y + h));
        label.appendChild(makeSvg("line", {
          x1: group.x.toFixed(2),
          y1: group.y.toFixed(2),
          x2: endX.toFixed(2),
          y2: endY.toFixed(2),
          class: "wm-leader",
        }));
        label.appendChild(makeSvg("rect", {
          x: pos.x.toFixed(2),
          y: pos.y.toFixed(2),
          width: w,
          height: h,
          rx: "4",
        }));
        label.appendChild(makeSvg("circle", {
          cx: (pos.x + 8.5).toFixed(2),
          cy: (pos.y + h / 2).toFixed(2),
          r: "3.1",
          class: "wm-label-dot " + kind,
        }));
        const value = makeSvg("text", {
          x: (pos.x + 16).toFixed(2),
          y: (pos.y + 12.4).toFixed(2),
        });
        value.textContent = text;
        label.appendChild(value);
        labelLayer.appendChild(label);
      }
    }
    el.markers.appendChild(labelLayer);
    el.markers.appendChild(pinLayer);

    const seen = new Set();
    state.nodes.forEach((node) => {
      seen.add(node.worker_label);
      state.previousKinds.set(node.worker_label, kindOf(node));
    });
    Array.from(state.previousKinds.keys()).forEach((label) => {
      if (!seen.has(label)) state.previousKinds.delete(label);
    });
  }

  function findNode(label) {
    return state.nodes.find((node) => node.worker_label === label) || null;
  }

  function hideTooltip() {
    if (el.tooltip) el.tooltip.hidden = true;
  }

  function positionTooltip(clientX, clientY) {
    if (!el.tooltip || !el.stage) return;
    const rect = el.stage.getBoundingClientRect();
    const x = Math.max(8, Math.min(rect.width - el.tooltip.offsetWidth - 8, clientX - rect.left + 14));
    const y = Math.max(8, Math.min(rect.height - el.tooltip.offsetHeight - 8, clientY - rect.top + 14));
    el.tooltip.style.left = x + "px";
    el.tooltip.style.top = y + "px";
  }

  function showTooltip(node, clientX, clientY) {
    if (!el.tooltip || !node) return;
    const kind = kindOf(node);
    el.tooltip.innerHTML =
      '<div class="wm-tip-label">' + escapeHtml(node.worker_label) + "</div>" +
      '<div class="wm-tip-row"><span>status</span><b>' +
        '<span class="wm-key wm-key-' + kind + '"></span>' +
        escapeHtml(statusText(node)) +
      "</b></div>" +
      '<div class="wm-tip-row"><span>location</span><b>' + escapeHtml(locationText(node)) + "</b></div>";
    el.tooltip.hidden = false;
    positionTooltip(clientX, clientY);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async function loadMap() {
    if (state.fetching) return;
    state.fetching = true;
    try {
      const geometry = ensureGeometry();
      const response = await fetch("/api/v1/public/world-map", { cache: "no-store" });
      if (!response.ok) throw new Error("map " + response.status);
      const data = await response.json();
      await geometry;
      state.nodes = Array.isArray(data.nodes) ? data.nodes : [];
      updateSummary(data.summary || {});
      if (el.updated) {
        el.updated.textContent = "updated " + new Date(data.generated_at || Date.now()).toLocaleTimeString();
      }
      renderMarkers();
      if (!state.loading) setLoading(false);
    } catch (error) {
      if (state.nodes.length) {
        if (el.updated) el.updated.textContent = "reconnecting…";
      } else {
        setLoading(true, "Live network map unavailable");
      }
    } finally {
      state.fetching = false;
    }
  }

  function startPolling() {
    loadMap();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (!document.hidden) loadMap();
    }, POLL_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) loadMap();
    });
  }

  // Pan / zoom
  svg.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? 1.18 : 1 / 1.18);
  }, { passive: false });

  svg.addEventListener("pointerdown", (event) => {
    if (event.button != null && event.button !== 0) return;
    state.drag = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      vx: state.view.x,
      vy: state.view.y,
      moved: false,
    };
    try { svg.setPointerCapture(event.pointerId); } catch (ignore) {}
  });

  svg.addEventListener("pointermove", (event) => {
    if (!state.drag || state.drag.id !== event.pointerId) return;
    const dx = event.clientX - state.drag.startX;
    const dy = event.clientY - state.drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      state.drag.moved = true;
      svg.classList.add("dragging");
      hideTooltip();
    }
    if (!state.drag.moved) return;
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(rect.width / W, rect.height / H) || 1;
    state.view.x = state.drag.vx + dx / scale;
    state.view.y = state.drag.vy + dy / scale;
    clampView();
    applyTransform();
  });

  function endDrag(event) {
    if (!state.drag || state.drag.id !== event.pointerId) return;
    const moved = state.drag.moved;
    state.drag = null;
    svg.classList.remove("dragging");
    if (moved) {
      state.suppressClick = true;
      setTimeout(() => { state.suppressClick = false; }, 80);
    }
  }
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);

  const zoomIn = document.getElementById("wmap-zoom-in");
  const zoomOut = document.getElementById("wmap-zoom-out");
  const reset = document.getElementById("wmap-reset");
  if (zoomIn) zoomIn.addEventListener("click", () => {
    const rect = svg.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.35);
  });
  if (zoomOut) zoomOut.addEventListener("click", () => {
    const rect = svg.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / 1.35);
  });
  if (reset) reset.addEventListener("click", () => {
    state.view = { k: 1, x: 0, y: 0 };
    applyTransform();
  });

  if (el.markers) {
    el.markers.addEventListener("pointermove", (event) => {
      if (svg.classList.contains("dragging")) return;
      const hit = event.target.closest ? event.target.closest("[data-label]") : null;
      if (!hit) { hideTooltip(); return; }
      const node = findNode(hit.getAttribute("data-label"));
      if (node) showTooltip(node, event.clientX, event.clientY);
    });
    el.markers.addEventListener("pointerleave", hideTooltip);
    el.markers.addEventListener("click", (event) => {
      if (state.suppressClick) return;
      const hit = event.target.closest ? event.target.closest("[data-label]") : null;
      if (!hit) return;
      const node = findNode(hit.getAttribute("data-label"));
      if (node) showTooltip(node, event.clientX, event.clientY);
    });
  }

  startPolling();
})();
