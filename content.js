// content.js — Gemini Usage Pie (ISOLATED world)
// Renders two SVG pie charts (left: current 5h usage, right: weekly limit)
// right next to the "Gemini" logo in the sidebar, with rich hover tooltips.
(() => {
  "use strict";
  if (window.self !== window.top) return;
  if (window.__geminiUsagePieContent) return;
  window.__geminiUsagePieContent = true;

  const SRC_IN = "gup-injector";
  const SRC_OUT = "gup-cs";
  const COMPUTE_ACTION = 2;
  const SHORT_WINDOW_MAX_MS = 6 * 60 * 60 * 1000;
  const POLL_INTERVAL_MS = 2 * 60 * 1000;
  const GEN_REFRESH_DELAY_MS = 1800;
  const PIE_RADIUS = 5.5;
  const PIE_CIRCUMFERENCE = 2 * Math.PI * PIE_RADIUS;

  const SCOPE_META = {
    short: {
      title: "現在の使用量（5時間枠）",
      shortLabel: "現在",
      ariaPrefix: "現在の使用量（5時間枠）"
    },
    weekly: {
      title: "週制限（週間上限）",
      shortLabel: "週制限",
      ariaPrefix: "週制限（週間上限）"
    }
  };

  const state = {
    authuser: authIndex(),
    loading: true,
    error: null,
    source: null,
    fetchedAt: null,
    compute: null, // { short: Bucket | null, weekly: Bucket | null }
    counters: {},
    activeScope: null,
    activeAnchor: null
  };

  let rootEl = null;
  let tooltipEl = null;
  let hideTimer = null;
  let countdownTimer = null;
  let pollTimer = null;
  let genRefreshTimer = null;
  let reqSeq = 0;
  let fetchInFlight = false;
  let lastPath = location.pathname;
  const pending = new Map();

  // ---- Helpers ------------------------------------------------------------
  function authIndex() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? Number(m[1]) : 0;
  }

  function authPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function storageKey(idx) {
    return `gup_cache_u${idx}`;
  }

  function num(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function clampPct(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(100, v));
  }

  function tsToMs(t) {
    if (!Array.isArray(t) || typeof t[0] !== "number") return null;
    return t[0] * 1000 + Math.round((t[1] || 0) / 1e6);
  }

  function formatPct(pct) {
    const rounded = Math.round(clampPct(pct) * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
  }

  function formatRemainingPct(pct) {
    const rem = Math.round((100 - clampPct(pct)) * 10) / 10;
    return Number.isInteger(rem) ? `${rem}%` : `${rem.toFixed(1)}%`;
  }

  function formatExactReset(ms, now) {
    if (!ms) return null;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;

    const nowDate = new Date(now);
    const sameDay =
      d.getFullYear() === nowDate.getFullYear() &&
      d.getMonth() === nowDate.getMonth() &&
      d.getDate() === nowDate.getDate();

    const tomorrow = new Date(nowDate);
    tomorrow.setDate(nowDate.getDate() + 1);
    const isTomorrow =
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate();

    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");

    if (sameDay) return `今日 ${hh}:${mm}`;
    if (isTomorrow) return `明日 ${hh}:${mm}`;

    const weekdays = ["日", "月", "火", "水", "木", "金", "土"];
    const month = d.getMonth() + 1;
    const day = d.getDate();
    const w = weekdays[d.getDay()];
    return `${month}月${day}日(${w}) ${hh}:${mm}`;
  }

  function formatCountdown(ms, now) {
    if (!ms) return null;
    const diff = ms - now;
    if (diff <= 0) return "まもなくリセット";
    const totalSec = Math.ceil(diff / 1000);
    if (totalSec < 60) return `あと ${totalSec}秒`;
    const totalMin = Math.ceil(diff / 60000);
    if (totalMin < 60) return `あと ${totalMin}分`;
    const totalHours = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (totalHours < 24) {
      return remMin > 0 ? `あと ${totalHours}時間${remMin}分` : `あと ${totalHours}時間`;
    }
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? `あと ${days}日 ${remHours}時間` : `あと ${days}日`;
  }

  function formatUpdatedAt(ms) {
    if (!ms) return "--:--";
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  function isLightTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum > 140;
      }
    } catch (_) {
      // ignore
    }
    return false;
  }

  function colorFor(scope, pct, light) {
    if (pct >= 85) return light ? "#dc2626" : "#f87171";
    if (pct >= 60) return light ? "#d97706" : "#f59e0b";
    if (scope === "weekly") return light ? "#7c3aed" : "#b68cff";
    return light ? "#1a73e8" : "#4ea8ff";
  }

  function statusBadgeFor(pct) {
    if (pct >= 100) return { text: "上限到達", bg: "rgba(248, 113, 113, 0.2)", fg: "#fca5a5", fgLight: "#b91c1c" };
    if (pct >= 85) return { text: "上限間近", bg: "rgba(248, 113, 113, 0.18)", fg: "#fca5a5", fgLight: "#b91c1c" };
    if (pct >= 60) return { text: "注意", bg: "rgba(245, 158, 11, 0.18)", fg: "#fcd34d", fgLight: "#b45309" };
    return { text: "余裕あり", bg: null, fg: null, fgLight: null };
  }

  // ---- Quota row parsing --------------------------------------------------
  function parseRow(r) {
    if (!Array.isArray(r)) return null;
    const ctx = Array.isArray(r[0]) ? r[0] : [];
    const action = num(ctx[1]);
    if (action === null) return null;
    return {
      mode: num(ctx[0]),
      action,
      unit: num(r[1]),
      pct: clampPct(num(r[2]) ?? 0),
      resetsAt: tsToMs(r[3]),
      remaining: num(r[4]),
      limit: num(r[5])
    };
  }

  function toBucket(r) {
    if (!r) return null;
    return {
      pct: r.pct,
      resetsAt: r.resetsAt,
      unit: r.unit,
      remaining: r.remaining,
      limit: r.limit
    };
  }

  function classifyCompute(rows, now) {
    const comp = rows.filter((r) => r.action === COMPUTE_ACTION);
    if (!comp.length) return null;

    const byUnit = new Map();
    for (const r of comp) {
      byUnit.set(r.unit, r);
    }
    const list = [...byUnit.values()];
    let shortRow = null;
    let weeklyRow = null;

    if (list.length >= 2) {
      const withReset = list.filter((r) => r.resetsAt !== null);
      if (withReset.length >= 2) {
        list.sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity));
        shortRow = list[0];
        weeklyRow = list[list.length - 1];
      } else if (withReset.length === 1) {
        const known = withReset[0];
        const other = list.find((r) => r !== known);
        const dist = known.resetsAt - now;
        if (dist > SHORT_WINDOW_MAX_MS) {
          weeklyRow = known;
          shortRow = other;
        } else {
          shortRow = known;
          weeklyRow = other;
        }
      } else {
        list.sort((a, b) => (a.unit ?? 0) - (b.unit ?? 0));
        shortRow = list[0];
        weeklyRow = list[list.length - 1];
      }
    } else {
      const only = list[0];
      if (only.resetsAt !== null) {
        if (only.resetsAt - now > SHORT_WINDOW_MAX_MS) weeklyRow = only;
        else shortRow = only;
      } else if (only.unit === 2) {
        weeklyRow = only;
      } else {
        shortRow = only;
      }
    }

    return { short: toBucket(shortRow), weekly: toBucket(weeklyRow) };
  }

  function parseGraphqlPools(pools) {
    if (!Array.isArray(pools) || !pools.length) return null;
    let shortBucket = null;
    let weeklyBucket = null;

    for (const p of pools) {
      if (!p || typeof p !== "object") continue;
      if (typeof p.percentageUsed !== "number" || !Number.isFinite(p.percentageUsed)) {
        continue;
      }
      // GraphQL returns a 0..1 fraction (Google's UsagePageSurface multiplies by 100)
      const rawPct = p.percentageUsed > 1 ? p.percentageUsed : p.percentageUsed * 100;
      const pct = clampPct(Math.round(rawPct * 10) / 10);
      const parsedReset = p.windowRefreshesAt ? Date.parse(p.windowRefreshesAt) : NaN;
      const bucket = {
        pct,
        resetsAt: Number.isFinite(parsedReset) ? parsedReset : null,
        unit: p.poolType === "GXU_WEEKLY" ? 2 : 1,
        remaining: null,
        limit: null
      };

      if (p.poolType === "GXU_FIVE_HOURLY") {
        shortBucket = bucket;
      } else if (p.poolType === "GXU_WEEKLY") {
        weeklyBucket = bucket;
      }
    }

    if (!shortBucket && !weeklyBucket) return null;
    return { short: shortBucket, weekly: weeklyBucket };
  }

  function applyQuotaData(payload, meta) {
    const now = Date.now();
    const rawPools = (payload && payload.pools) || [];
    const rawRows = (payload && payload.rows) || [];
    const rows = rawRows.map(parseRow).filter(Boolean);
    const sameAccount = state.authuser === meta.authuser;
    const keepPartial = sameAccount && !meta.full;

    const prevCompute = keepPartial && state.compute ? { ...state.compute } : null;
    const gqlComp = parseGraphqlPools(rawPools);
    const rpcComp = classifyCompute(rows, now);

    let mergedCompute = prevCompute;
    if (gqlComp || rpcComp) {
      mergedCompute = {
        short:
          (gqlComp && gqlComp.short) ||
          (rpcComp && rpcComp.short) ||
          (prevCompute && prevCompute.short) ||
          null,
        weekly:
          (gqlComp && gqlComp.weekly) ||
          (rpcComp && rpcComp.weekly) ||
          (prevCompute && prevCompute.weekly) ||
          null
      };
    }

    if (mergedCompute) {
      for (const scope of ["short", "weekly"]) {
        const b = mergedCompute[scope];
        if (b && b.resetsAt && b.resetsAt <= now) {
          mergedCompute[scope] = { ...b, pct: 0, stale: true };
        }
      }
    }

    const nextCounters = keepPartial ? { ...state.counters } : {};
    for (const r of rows) {
      if (r.action === COMPUTE_ACTION) continue;
      nextCounters[`${r.mode}:${r.action}:${r.unit}`] = r;
    }

    state.authuser = meta.authuser != null ? meta.authuser : authIndex();
    state.fetchedAt = now;
    state.loading = false;
    state.source = meta.source || state.source;
    state.compute = mergedCompute;
    state.counters = nextCounters;
    state.error = mergedCompute
      ? null
      : (meta.error || (Object.keys(nextCounters).length ? "counters_only" : "no_quota"));

    saveCache();
    renderAll();
  }

  function saveCache() {
    try {
      chrome.storage.local.set({
        [storageKey(state.authuser)]: {
          fetchedAt: state.fetchedAt,
          compute: state.compute,
          counters: state.counters,
          error: state.error
        }
      });
    } catch (_) {
      // Ignore orphaned script context errors after extension reload
    }
  }

  function loadCache() {
    const idx = authIndex();
    state.authuser = idx;
    try {
      chrome.storage.local.get(storageKey(idx), (res) => {
        if (chrome.runtime.lastError) return;
        const cached = res && res[storageKey(idx)];
        if (!cached) return;
        // Only apply cache if fresh network data hasn't arrived yet
        if (state.fetchedAt !== null) return;
        state.fetchedAt = cached.fetchedAt || null;
        state.compute = cached.compute || null;
        state.counters = cached.counters || {};
        state.error = cached.error || null;
        if (state.compute) state.loading = false;
        renderAll();
      });
    } catch (_) {
      // ignore
    }
  }

  // ---- Bridge to page-injector.js (MAIN world) ----------------------------
  function askInjector(type, timeoutMs) {
    return new Promise((resolve) => {
      const id = `gup_${++reqSeq}_${Date.now()}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ error: "timeout" });
      }, timeoutMs || 9000);

      pending.set(id, (data) => {
        clearTimeout(timer);
        resolve(data);
      });

      window.postMessage({ source: SRC_OUT, type, id }, location.origin);
    });
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== SRC_IN) return;

    if (d.type === "quota_result") {
      const fn = pending.get(d.id);
      if (fn) {
        pending.delete(d.id);
        fn(d);
      }
    } else if (d.type === "graphql_sniffed") {
      applyQuotaData(
        { pools: d.pools, rows: [] },
        { full: false, authuser: d.authuser, source: "graphql-sniff" }
      );
    } else if (d.type === "quota_sniffed") {
      applyQuotaData(
        { pools: [], rows: d.rows },
        { full: false, authuser: d.authuser, source: "qpEbW-sniff" }
      );
    } else if (d.type === "gen_done") {
      clearTimeout(genRefreshTimer);
      genRefreshTimer = setTimeout(() => refreshQuota(false), GEN_REFRESH_DELAY_MS);
    } else if (d.type === "injector_ready") {
      refreshQuota(false);
    }
  });

  async function refreshQuota(showSpinner) {
    if (fetchInFlight) return;
    fetchInFlight = true;
    if (showSpinner || !state.compute) {
      state.loading = true;
      renderAll();
    }

    try {
      const res = await askInjector("fetch_quota", 12000);
      const hasPools = res && Array.isArray(res.pools) && res.pools.length > 0;
      const hasRows = res && Array.isArray(res.rows) && res.rows.length > 0;
      if (hasPools || hasRows) {
        applyQuotaData(
          { pools: res.pools || [], rows: res.rows || [] },
          {
            full: !!res.complete,
            authuser: res.authuser,
            source: res.quotaSource || null,
            error: res.error || null
          }
        );
      } else {
        state.loading = false;
        state.error = (res && res.error) || "no_quota";
        state.fetchedAt = Date.now();
        renderAll();
      }
    } finally {
      fetchInFlight = false;
    }
  }

  // ---- DOM Mounting & Sidebar State ---------------------------------------
  function createPieButton(scope) {
    const meta = SCOPE_META[scope];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gup-pie-btn";
    btn.dataset.scope = scope;
    btn.setAttribute("aria-label", `${meta.ariaPrefix}: 読み込み中`);

    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "gup-pie-svg");
    svg.setAttribute("viewBox", "0 0 28 28");
    svg.setAttribute("aria-hidden", "true");

    const bg = document.createElementNS(ns, "circle");
    bg.setAttribute("class", "gup-pie-bg");
    bg.setAttribute("cx", "14");
    bg.setAttribute("cy", "14");
    bg.setAttribute("r", "11");

    const slice = document.createElementNS(ns, "circle");
    slice.setAttribute("class", "gup-pie-slice");
    slice.setAttribute("cx", "14");
    slice.setAttribute("cy", "14");
    slice.setAttribute("r", String(PIE_RADIUS));
    slice.setAttribute("transform", "rotate(-90 14 14)");
    slice.setAttribute("stroke-dasharray", `0 ${PIE_CIRCUMFERENCE.toFixed(3)}`);

    const ring = document.createElementNS(ns, "circle");
    ring.setAttribute("class", "gup-pie-ring");
    ring.setAttribute("cx", "14");
    ring.setAttribute("cy", "14");
    ring.setAttribute("r", "11");

    const mark = document.createElementNS(ns, "text");
    mark.setAttribute("class", "gup-pie-center-mark");
    mark.setAttribute("x", "14");
    mark.setAttribute("y", "14.5");
    mark.textContent = "!";

    svg.append(bg, slice, ring, mark);
    btn.appendChild(svg);

    btn.addEventListener("mouseenter", () => showTooltip(scope, btn));
    btn.addEventListener("mouseleave", scheduleHideTooltip);
    btn.addEventListener("focus", () => showTooltip(scope, btn));
    btn.addEventListener("blur", scheduleHideTooltip);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      refreshQuota(true);
    });

    return btn;
  }

  function ensureRootElement() {
    if (rootEl && rootEl.isConnected) return rootEl;
    const existing = document.getElementById("gup-root");
    if (existing) {
      rootEl = existing;
      return rootEl;
    }

    const wrap = document.createElement("div");
    wrap.id = "gup-root";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "Gemini使用量上限");

    // Left: Current (5h) usage pie chart, Right: Weekly limit pie chart
    wrap.appendChild(createPieButton("short"));
    wrap.appendChild(createPieButton("weekly"));

    rootEl = wrap;
    return rootEl;
  }

  function ensureTooltipElement() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    const existing = document.getElementById("gup-tooltip");
    if (existing) {
      tooltipEl = existing;
      return tooltipEl;
    }

    const tt = document.createElement("div");
    tt.id = "gup-tooltip";
    tt.setAttribute("role", "tooltip");
    tt.addEventListener("mouseenter", cancelHideTooltip);
    tt.addEventListener("mouseleave", scheduleHideTooltip);
    document.body.appendChild(tt);
    tooltipEl = tt;
    return tooltipEl;
  }

  function findMountTarget() {
    // Primary: Gemini's lr26 fixed sidebar header container holding "✦ Gemini"
    const menuBtn = document.querySelector(".side-nav-menu-button");
    if (menuBtn) {
      const inner = menuBtn.querySelector("chat-app-side-nav-menu-button");
      return { parent: menuBtn, after: inner || null, mode: "sidenav" };
    }

    // Fallback 1: side-nav-sparkle-button wrapper
    const sparkle = document.querySelector("side-nav-sparkle-button");
    if (sparkle && sparkle.parentElement) {
      return { parent: sparkle.parentElement, after: sparkle, mode: "sidenav" };
    }

    // Fallback 2: Top bar bard-logo
    const bardLogo = document.querySelector("bard-logo");
    if (bardLogo && bardLogo.parentElement) {
      return { parent: bardLogo.parentElement, after: bardLogo, mode: "topbar" };
    }

    return null;
  }

  function shouldShowInSidenav() {
    const textEl = document.querySelector(".gemini-sidenav-text");
    if (textEl) {
      const style = getComputedStyle(textEl);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const rect = textEl.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    }

    const link = document.querySelector('a[data-test-id="side-nav-sparkle-button"]');
    if (link) {
      const rect = link.getBoundingClientRect();
      return rect.width > 55;
    }

    const chatApp = document.querySelector("chat-app");
    if (chatApp) {
      return chatApp.classList.contains("side-nav-open");
    }

    return true;
  }

  function mountIfNeeded() {
    const target = findMountTarget();
    if (!target) return false;

    const el = ensureRootElement();
    if (el.parentElement !== target.parent) {
      if (target.after && target.after.parentElement === target.parent) {
        target.after.insertAdjacentElement("afterend", el);
      } else {
        target.parent.appendChild(el);
      }
    }

    const visible = target.mode === "sidenav" ? shouldShowInSidenav() : true;
    el.classList.toggle("gup-hidden", !visible);
    if (!visible && state.activeScope) {
      hideTooltipImmediately();
    }
    return true;
  }

  // ---- Rendering ----------------------------------------------------------
  function renderPie(scope) {
    if (!rootEl) return;
    const btn = rootEl.querySelector(`.gup-pie-btn[data-scope="${scope}"]`);
    if (!btn) return;

    const slice = btn.querySelector(".gup-pie-slice");
    const mark = btn.querySelector(".gup-pie-center-mark");
    const light = isLightTheme();
    const bucket = state.compute ? state.compute[scope] : null;
    const meta = SCOPE_META[scope];

    btn.classList.remove("gup-state-error", "gup-state-unavailable");

    if (bucket) {
      const pct = clampPct(bucket.pct);
      const filled = (pct / 100) * PIE_CIRCUMFERENCE;
      const color = colorFor(scope, pct, light);

      slice.style.stroke = color;
      slice.setAttribute(
        "stroke-dasharray",
        `${filled.toFixed(3)} ${PIE_CIRCUMFERENCE.toFixed(3)}`
      );

      const resetStr = bucket.resetsAt
        ? formatExactReset(bucket.resetsAt, Date.now()) || ""
        : "";
      btn.setAttribute(
        "aria-label",
        `${meta.ariaPrefix}: ${formatPct(pct)}使用済み${resetStr ? `（${resetStr}にリセット）` : ""}`
      );
    } else if (state.loading) {
      slice.setAttribute("stroke-dasharray", `0 ${PIE_CIRCUMFERENCE.toFixed(3)}`);
      btn.setAttribute("aria-label", `${meta.ariaPrefix}: 読み込み中`);
    } else {
      slice.setAttribute("stroke-dasharray", `0 ${PIE_CIRCUMFERENCE.toFixed(3)}`);
      if (state.error === "signed_out") {
        btn.classList.add("gup-state-error");
        mark.textContent = "!";
        btn.setAttribute("aria-label", `${meta.ariaPrefix}: ログインが必要です`);
      } else {
        btn.classList.add("gup-state-unavailable");
        mark.textContent = "?";
        btn.setAttribute("aria-label", `${meta.ariaPrefix}: データなし`);
      }
    }
  }

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeDetailRow(label, value) {
    const row = h("div", "gup-tt-row");
    row.append(
      h("span", "gup-tt-row-label", label),
      h("span", "gup-tt-row-val", value)
    );
    return row;
  }

  function renderTooltipContent() {
    if (!state.activeScope || !tooltipEl) return;
    const scope = state.activeScope;
    const otherScope = scope === "short" ? "weekly" : "short";
    const meta = SCOPE_META[scope];
    const otherMeta = SCOPE_META[otherScope];
    const light = isLightTheme();
    const now = Date.now();

    tooltipEl.classList.toggle("gup-light", light);
    tooltipEl.replaceChildren();

    const bucket = state.compute ? state.compute[scope] : null;
    const otherBucket = state.compute ? state.compute[otherScope] : null;

    if (bucket) {
      const pct = clampPct(bucket.pct);
      const color = colorFor(scope, pct, light);
      const badge = statusBadgeFor(pct);
      const exactReset = bucket.resetsAt ? formatExactReset(bucket.resetsAt, now) : null;
      const countdown = bucket.resetsAt ? formatCountdown(bucket.resetsAt, now) : null;

      const header = h("div", "gup-tt-header");
      const titleWrap = h("div", "gup-tt-title-wrap");
      const dot = h("span", "gup-tt-dot");
      dot.style.background = color;
      titleWrap.append(dot, h("span", "gup-tt-title", meta.title));

      const badgeEl = h("span", "gup-tt-badge", badge.text);
      if (badge.bg) {
        badgeEl.style.background = badge.bg;
        badgeEl.style.color = light ? badge.fgLight : badge.fg;
      }
      header.append(titleWrap, badgeEl);

      const metrics = h("div", "gup-tt-metrics");
      const pctGroup = h("div", "gup-tt-pct-group");
      const pctEl = h("span", "gup-tt-pct", formatPct(pct));
      pctEl.style.color = color;
      pctGroup.append(pctEl, h("span", "gup-tt-pct-label", "使用済み"));
      metrics.append(pctGroup, h("span", "gup-tt-remaining", `残り ${formatRemainingPct(pct)}`));

      const barTrack = h("div", "gup-tt-bar-track");
      const barFill = h("div", "gup-tt-bar-fill");
      barFill.style.width = `${pct.toFixed(1)}%`;
      barFill.style.background = color;
      barTrack.appendChild(barFill);

      const detailList = h("div", "gup-tt-detail-list");
      let resetMain = "未使用（次回送信時に計測開始）";
      if (bucket.stale) {
        resetMain = "リセット済み（再計測待ち）";
      } else if (exactReset) {
        resetMain = exactReset;
      }
      detailList.appendChild(makeDetailRow("リセット日時", resetMain));
      if (!bucket.stale && exactReset && countdown) {
        detailList.appendChild(makeDetailRow("リセットまで", countdown));
      }
      if (bucket.remaining !== null && bucket.limit !== null && bucket.limit > 0) {
        detailList.appendChild(
          makeDetailRow("残り回数 / 上限", `${bucket.remaining} / ${bucket.limit}`)
        );
      }

      const otherSummary = otherBucket
        ? `${otherMeta.shortLabel}: ${formatPct(otherBucket.pct)}`
        : `${otherMeta.shortLabel}: --`;

      const footer = h("div", "gup-tt-footer");
      footer.append(
        h("span", "gup-tt-other", otherSummary),
        h("span", "", `更新 ${formatUpdatedAt(state.fetchedAt)} ・ クリックで更新`)
      );

      tooltipEl.append(header, metrics, barTrack, detailList, footer);
    } else if (state.loading) {
      const color = colorFor(scope, 0, light);
      const header = h("div", "gup-tt-header");
      const titleWrap = h("div", "gup-tt-title-wrap");
      const dot = h("span", "gup-tt-dot");
      dot.style.background = color;
      titleWrap.append(dot, h("span", "gup-tt-title", meta.title));
      header.append(titleWrap, h("span", "gup-tt-badge", "取得中"));

      tooltipEl.append(header, h("div", "gup-tt-message", "使用量データを取得しています…"));
    } else {
      const color = colorFor(scope, 0, light);
      const usageUrl = `https://gemini.google.com${authPrefix()}/usage`;
      const effectiveErr =
        state.error || (otherBucket ? "partial_missing" : "no_quota");
      let message = "使用量データを取得できませんでした。円グラフをクリックして再試行できます。";
      let badgeText = "取得エラー";

      if (effectiveErr === "signed_out") {
        badgeText = "未ログイン";
        message = "Googleアカウントにログインすると使用量上限が表示されます。";
      } else if (effectiveErr === "partial_missing") {
        badgeText = "データ未提供";
        message =
          scope === "weekly"
            ? "週制限データがこのレスポンスに含まれていませんでした。クリックして再取得するか使用量ページを確認してください。"
            : "5時間枠データがこのレスポンスに含まれていませんでした。クリックして再取得するか使用量ページを確認してください。";
      } else if (effectiveErr === "counters_only") {
        badgeText = "対象外プラン";
        message = "このアカウントでは計算量ベース（5時間枠・週制限）の上限データが返されませんでした。";
      } else if (effectiveErr === "no_quota") {
        badgeText = "データなし";
        message = "このアカウントの使用量上限データがまだありません。";
      }

      const header = h("div", "gup-tt-header");
      const titleWrap = h("div", "gup-tt-title-wrap");
      const dot = h("span", "gup-tt-dot");
      dot.style.background = color;
      titleWrap.append(dot, h("span", "gup-tt-title", meta.title));
      header.append(titleWrap, h("span", "gup-tt-badge", badgeText));

      const msgEl = h("div", "gup-tt-message");
      msgEl.append(document.createTextNode(message), document.createElement("br"));
      const link = h("a", "gup-tt-link", "使用量ページを開く");
      link.href = usageUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      msgEl.appendChild(link);

      const footer = h("div", "gup-tt-footer");
      footer.append(
        h("span", "", `状態: ${String(effectiveErr)}`),
        h("span", "", "クリックで再取得")
      );

      tooltipEl.append(header, msgEl, footer);
    }
  }

  function positionTooltip(anchor) {
    if (!tooltipEl || !anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const ttWidth = tooltipEl.offsetWidth || 272;
    const ttHeight = tooltipEl.offsetHeight || 160;
    const margin = 10;

    let left = rect.left + rect.width / 2 - ttWidth / 2;
    left = Math.max(margin, Math.min(window.innerWidth - ttWidth - margin, left));

    let top = rect.bottom + 8;
    if (top + ttHeight > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - ttHeight - 8);
    }

    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  }

  function showTooltip(scope, anchor) {
    cancelHideTooltip();
    ensureTooltipElement();
    state.activeScope = scope;
    state.activeAnchor = anchor;
    renderTooltipContent();
    positionTooltip(anchor);
    tooltipEl.classList.add("gup-visible");

    clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
      if (state.activeScope && tooltipEl && tooltipEl.classList.contains("gup-visible")) {
        renderTooltipContent();
      }
    }, 10000);
  }

  function cancelHideTooltip() {
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  function scheduleHideTooltip() {
    cancelHideTooltip();
    hideTimer = setTimeout(hideTooltipImmediately, 130);
  }

  function hideTooltipImmediately() {
    cancelHideTooltip();
    clearInterval(countdownTimer);
    countdownTimer = null;
    state.activeScope = null;
    state.activeAnchor = null;
    if (tooltipEl) {
      tooltipEl.classList.remove("gup-visible");
    }
  }

  function renderAll() {
    mountIfNeeded();
    if (!rootEl) return;

    const light = isLightTheme();
    rootEl.classList.toggle("gup-light", light);
    rootEl.classList.toggle("gup-loading", state.loading && !state.compute);

    renderPie("short");
    renderPie("weekly");

    if (state.activeScope && state.activeAnchor && tooltipEl && tooltipEl.classList.contains("gup-visible")) {
      renderTooltipContent();
      positionTooltip(state.activeAnchor);
    }
  }

  // ---- Lifecycle & Observers ----------------------------------------------
  let rafScheduled = false;
  function scheduleMountCheck() {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      if (location.pathname !== lastPath) {
        const prevIdx = state.authuser;
        lastPath = location.pathname;
        if (authIndex() !== prevIdx) {
          state.compute = null;
          state.fetchedAt = null;
          loadCache();
          refreshQuota(true);
        }
      }
      const mounted = mountIfNeeded();
      if (mounted && rootEl) {
        const light = isLightTheme();
        rootEl.classList.toggle("gup-light", light);
      }
    });
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!document.hidden) {
        refreshQuota(false);
      }
    }, POLL_INTERVAL_MS);
  }

  function init() {
    loadCache();
    mountIfNeeded();
    renderAll();

    const observer = new MutationObserver(scheduleMountCheck);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style"]
    });

    window.addEventListener("resize", () => {
      scheduleMountCheck();
      if (state.activeScope && state.activeAnchor) {
        positionTooltip(state.activeAnchor);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        refreshQuota(false);
      }
    });

    startPolling();

    // Initial fetch (give page-injector + WIZ_global_data a brief moment)
    setTimeout(() => refreshQuota(false), 600);
  }

  init();
})();
