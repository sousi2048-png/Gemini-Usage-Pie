// page-injector.js — Runs in gemini.google.com's MAIN world at document_start.
//
// Primary source: UsagePageQuery preload embedded in Gemini's /usage document.
// If the document has no preload, request the same Relay query directly.
// The query signature is discovered from the public usage assets or observed
// when Gemini runs the query itself.
//
// Secondary fallback: BardFrontendService.CheckGeminiQuota (batchexecute qpEbW)
//   for accounts or sessions where GraphQL usage pools are unavailable.
(() => {
  "use strict";
  if (window.__geminiUsagePieInjected) return;
  window.__geminiUsagePieInjected = true;

  const SRC_OUT = "gup-injector";
  const SRC_IN = "gup-cs";
  const RPC_QUOTA = "qpEbW";
  const ARGS_COMPUTE = JSON.stringify([[[1, 2]]]);
  const ARGS_ALL = "[]";
  const GEN_RE = /\/StreamGenerate\b/;
  const BATCH_RE = /\/batchexecute\b/;
  const GQL_RE = /\/_\/BardChatUi\/graphql\/schemas\/GEMINI_WEB_GRAPHQL\/executeQuery\b/;
  const STATIC_ORIGIN = "https://www.gstatic.com";
  const USAGE_POOL_TYPES = new Set(["GXU_FIVE_HOURLY", "GXU_WEEKLY"]);

  // Live fallback signature (auto-updated by dynamic discovery & passive sniffing)
  const FALLBACK_USAGE_SIG = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
  const USAGE_QUERY_VARIABLES = {
    includeUsageLimits: true,
    g1Request: {
      entrypoints: [
        "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
        "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
        "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER"
      ]
    },
    workspaceRequest: {
      recommendationsForSurfaceRequests: [
        {
          recommendationSurface: {
            rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL",
            version: "1"
          },
          maxRecommendationCount: 1
        }
      ]
    }
  };

  const nativeFetch = window.fetch.bind(window);
  let reqSeq = Math.floor(Math.random() * 9000) + 1000;
  let cachedSignature = null;
  let cachedVariables = null;
  let discoveryPromise = null;

  function post(type, payload) {
    try {
      window.postMessage(
        { ...payload, source: SRC_OUT, type },
        location.origin
      );
    } catch (_) {
      // Ignore postMessage failures on detached/opaque origins
    }
  }

  function authPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function authIndex() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? Number(m[1]) : 0;
  }

  // ---- GraphQL UsagePageQuery response parsing ----------------------------
  function collectUsagePools(node, pools, depth = 0) {
    if (!node || typeof node !== "object" || depth > 10 || pools.size === USAGE_POOL_TYPES.size) return;

    if (Array.isArray(node.pools)) {
      for (const p of node.pools) {
        if (!p || !USAGE_POOL_TYPES.has(p.poolType) || pools.has(p.poolType)) continue;
        if (!Number.isFinite(p.percentageUsed)) continue;

        const refreshRaw = p.gxu?.windowRefreshesAt || p.windowRefreshesAt;
        pools.set(p.poolType, {
          poolType: p.poolType,
          percentageUsed: p.percentageUsed,
          windowRefreshesAt: typeof refreshRaw === "string" && refreshRaw.length <= 64 ? refreshRaw : null,
          remainingCredits: Number.isFinite(p.remainingCredits) ? p.remainingCredits : null
        });
      }
    }
    for (const child of Object.values(node)) {
      collectUsagePools(child, pools, depth + 1);
    }
  }

  function extractPoolsFromGraphqlText(text) {
    const pools = new Map();
    try {
      const root = JSON.parse(text.trim().replace(/^\)\]}'\s*/, ""));
      collectUsagePools(root, pools);
    } catch (_) {
      return null;
    }
    return pools.size ? [...pools.values()] : null;
  }

  function extractUsagePagePools(html) {
    const chunksById = new Map();
    // Read the inert JSON without inserting Google's HTML into the live page.
    const preloadScripts = /<script\b[^>]*\sdata-bg3-relay-preload(?=[\s=>])[^>]*>([\s\S]*?)<\/script\s*>/gi;
    for (const [, json] of html.matchAll(preloadScripts)) {
      let events;
      try {
        events = JSON.parse(json)?.events;
      } catch (_) {
        continue;
      }
      if (!Array.isArray(events)) continue;
      for (const event of events) {
        if (event?.kind !== "chunk" || typeof event.chunk !== "string" || !/^usage:\d+$/.test(event.id)) continue;
        if (!chunksById.has(event.id)) chunksById.set(event.id, []);
        chunksById.get(event.id).push(event.chunk);
      }
    }

    return [...chunksById.values()]
      .flatMap((chunks) => extractPoolsFromGraphqlText(chunks.join("")) || []);
  }

  async function callUsagePage() {
    const response = await nativeFetch(`${authPrefix()}/usage`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(4000)
    });
    if (response.status === 401 || response.status === 403) throw new Error("signed_out");
    if (!response.ok) throw new Error(`usage_http_${response.status}`);
    return extractUsagePagePools(await response.text());
  }

  // ---- Dynamic Relay query_signature discovery ----------------------------
  function extractQueryIdFromJs(jsText) {
    if (typeof jsText !== "string") return null;
    // Matches Relay PreloadableConcreteRequest / ConcreteRequest params object
    // containing name: "UsagePageQuery" (single/double/backtick quotes)
    const prop = (name) => `(?:\\b${name}|["'\`]${name}["'\`])\\s*:`;
    const blockRe = new RegExp(
      prop("params") + "\\s*\\{([\\s\\S]{0,1200}?)" + prop("text") + "\\s*null\\s*\\}",
      "g"
    );
    for (const m of jsText.matchAll(blockRe)) {
      const body = m[1];
      if (!new RegExp(prop("name") + "\\s*([\"'`])UsagePageQuery\\1").test(body)) {
        continue;
      }
      const idMatch = body.match(
        new RegExp(prop("id") + "\\s*([\"'`])([A-Za-z0-9+/_=\\-]{16,256})\\1")
      );
      if (idMatch) return idMatch[2];
    }
    return null;
  }

  function findIslandsUrlInDom() {
    const candidates = [];
    try {
      document
        .querySelectorAll('script[src*="islands-"], link[href*="islands-"]')
        .forEach((el) => {
          const u = el.src || el.href;
          if (u) candidates.push(u);
        });
      if (performance && performance.getEntriesByType) {
        for (const entry of performance.getEntriesByType("resource")) {
          if (entry.name && entry.name.includes("/islands-")) {
            candidates.push(entry.name);
          }
        }
      }
    } catch (_) {
      // ignore
    }
    for (const raw of candidates) {
      try {
        const u = new URL(raw, location.href);
        if (
          u.origin === STATIC_ORIGIN &&
          /\/bg3\/boq-bard-web\/(?:islands|full\/client)\/assets\/islands-[A-Za-z0-9_-]+\.js$/.test(
            u.pathname
          )
        ) {
          return u.href;
        }
      } catch (_) {
        // ignore
      }
    }
    return null;
  }

  async function fetchStaticText(url) {
    const res = await nativeFetch(url, {
      credentials: "omit",
      mode: "cors",
      cache: "force-cache"
    });
    if (!res.ok) throw new Error(`static_http_${res.status}`);
    return res.text();
  }

  async function discoverUsageQuerySignature(force) {
    if (!force && cachedSignature) return cachedSignature;
    if (!force && discoveryPromise) return discoveryPromise;

    discoveryPromise = (async () => {
      try {
        let islandsUrl = findIslandsUrlInDom();
        if (!islandsUrl) {
          const htmlRes = await nativeFetch(`${authPrefix()}/usage`, {
            credentials: "omit",
            cache: "no-store"
          });
          if (htmlRes.ok) {
            const html = await htmlRes.text();
            const m = html.match(
              /https:\/\/www\.gstatic\.com\/bg3\/boq-bard-web\/(?:islands|full\/client)\/assets\/islands-[A-Za-z0-9_-]+\.js/
            );
            if (m) islandsUrl = m[0];
          }
        }
        if (!islandsUrl) return cachedSignature || FALLBACK_USAGE_SIG;

        const islandsJs = await fetchStaticText(islandsUrl);
        const usageChunk = islandsJs.match(/\.\/(usage-[A-Za-z0-9_-]+\.js)/);
        if (!usageChunk) return cachedSignature || FALLBACK_USAGE_SIG;

        const usageUrl = new URL(usageChunk[1], islandsUrl).href;
        const usageJs = await fetchStaticText(usageUrl);

        // First check small imported shared-*.js modules, then UsagePageSurface-*.js
        const relImports = [];
        for (const m of usageJs.matchAll(
          /\.\/((?:shared|UsagePageSurface)-[A-Za-z0-9_-]+\.js)/g
        )) {
          const resolved = new URL(m[1], usageUrl).href;
          if (!relImports.includes(resolved)) relImports.push(resolved);
        }
        relImports.sort((a, b) => {
          const aShared = a.includes("/shared-") ? 0 : 1;
          const bShared = b.includes("/shared-") ? 0 : 1;
          return aShared - bShared;
        });

        for (const modUrl of relImports.slice(0, 8)) {
          try {
            const modJs = await fetchStaticText(modUrl);
            const sig = extractQueryIdFromJs(modJs);
            if (sig) {
              cachedSignature = sig;
              return sig;
            }
          } catch (_) {
            // Try next chunk
          }
        }
      } catch (_) {
        // Fall through to fallback signature
      }
      return cachedSignature || FALLBACK_USAGE_SIG;
    })();

    try {
      return await discoveryPromise;
    } finally {
      discoveryPromise = null;
    }
  }

  function buildGraphqlUrl(signature, variables) {
    const qs = new URLSearchParams({
      query_signature: signature,
      variables: JSON.stringify(variables)
    });
    const idx = authIndex();
    if (idx > 0) qs.set("authuser", String(idx));
    return `${authPrefix()}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?${qs.toString()}`;
  }

  async function callGraphqlUsage(forceRediscover = false) {
    const sig = await discoverUsageQuerySignature(forceRediscover);
    const vars = cachedVariables || USAGE_QUERY_VARIABLES;
    const url = buildGraphqlUrl(sig, vars);

    const res = await nativeFetch(url, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json"
      }
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error("signed_out");
    }

    if (!res.ok) {
      // If cached signature went stale after a deployment, rediscover once
      if (!forceRediscover && (res.status === 400 || res.status === 404)) {
        cachedSignature = null;
        return callGraphqlUsage(true);
      }
      throw new Error(`gql_http_${res.status}`);
    }

    const text = await res.text();
    if (text.trimStart().startsWith("<")) {
      throw new Error("signed_out");
    }

    const pools = extractPoolsFromGraphqlText(text);
    if (!pools) {
      if (!forceRediscover && sig === FALLBACK_USAGE_SIG) {
        cachedSignature = null;
        return callGraphqlUsage(true);
      }
      return { pools: null, error: "gql_no_pools" };
    }

    return { pools, error: null };
  }

  // ---- batchexecute qpEbW fallback ----------------------------------------
  function parseBatch(text) {
    const out = [];
    if (typeof text !== "string") return out;
    const lines = text.split("\n");
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("[")) continue;
      let arr;
      try {
        arr = JSON.parse(s);
      } catch (_) {
        continue;
      }
      if (!Array.isArray(arr)) continue;
      for (const env of arr) {
        if (!Array.isArray(env) || env[0] !== "wrb.fr") continue;
        let data = null;
        if (typeof env[2] === "string") {
          try {
            data = JSON.parse(env[2]);
          } catch (_) {
            data = null;
          }
        }
        out.push({
          rpc: env[1],
          data,
          error: Array.isArray(env[5]) ? env[5][0] : null
        });
      }
    }
    return out;
  }

  function quotaRowsFrom(text) {
    const rows = [];
    let sawQuota = false;
    let error = null;
    for (const entry of parseBatch(text)) {
      if (entry.rpc !== RPC_QUOTA) continue;
      sawQuota = true;
      if (entry.error != null) {
        error = entry.error;
        continue;
      }
      if (Array.isArray(entry.data) && Array.isArray(entry.data[0])) {
        rows.push(...entry.data[0]);
      }
    }
    return { sawQuota, rows, error };
  }

  function waitForWizTokens(timeoutMs) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + (timeoutMs || 5000);
      function check() {
        const w = window.WIZ_global_data;
        if (w && w.SNlM0e) {
          resolve(w);
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error("signed_out"));
          return;
        }
        setTimeout(check, 150);
      }
      check();
    });
  }

  async function callQuotaRpc(args, wiz) {
    const at = wiz.SNlM0e;
    if (!at) throw new Error("signed_out");

    const qs = new URLSearchParams({
      rpcids: RPC_QUOTA,
      "source-path": location.pathname.replace(/^\/u\/\d+/, "") || "/app",
      bl: wiz.cfb2h || "",
      "f.sid": wiz.FdrFJe || "",
      hl: document.documentElement.lang || "ja",
      _reqid: String((reqSeq += 100000)),
      rt: "c"
    });
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[[RPC_QUOTA, args, null, "generic"]]]),
      at
    });

    const url = `${authPrefix()}/_/BardChatUi/data/batchexecute?${qs.toString()}`;
    const res = await nativeFetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "x-same-domain": "1"
      },
      body
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error("signed_out");
    }
    if (!res.ok) {
      throw new Error(`http_${res.status}`);
    }
    return quotaRowsFrom(await res.text());
  }

  async function fetchLegacyQuotaRows() {
    const wiz = await waitForWizTokens(4000);
    const [computeRes, allRes] = await Promise.allSettled([
      callQuotaRpc(ARGS_COMPUTE, wiz),
      callQuotaRpc(ARGS_ALL, wiz)
    ]);

    if (computeRes.status === "rejected" && allRes.status === "rejected") {
      throw computeRes.reason;
    }

    const rows = [];
    let error = null;
    let complete = true;

    for (const r of [computeRes, allRes]) {
      if (r.status !== "fulfilled") {
        complete = false;
        continue;
      }
      rows.push(...r.value.rows);
      if (r.value.error != null || !r.value.sawQuota) {
        error = r.value.error != null ? r.value.error : "no_quota";
        complete = false;
      }
    }

    return { rows, error, complete };
  }

  async function fetchQuota() {
    const poolsByType = new Map();
    let poolSource = null;
    let poolError = null;

    try {
      for (const pool of await callUsagePage()) poolsByType.set(pool.poolType, pool);
      if (poolsByType.size) poolSource = "usage-page";
    } catch (err) {
      poolError = err.message;
    }

    if (poolsByType.size < USAGE_POOL_TYPES.size) {
      try {
        const gql = await callGraphqlUsage(false);
        for (const pool of gql.pools || []) {
          if (!poolsByType.has(pool.poolType)) poolsByType.set(pool.poolType, pool);
        }
        if (gql.pools?.length && !poolSource) poolSource = "graphql";
        poolError = gql.error || poolError;
      } catch (err) {
        poolError = err.message;
      }
    }

    const pools = [...poolsByType.values()];
    if (poolsByType.size === USAGE_POOL_TYPES.size) {
      return {
        pools,
        rows: [],
        error: null,
        complete: true,
        source: poolSource
      };
    }

    // Fallback or supplement with legacy qpEbW RPC
    let rows = [];
    let rpcError = null;
    let rpcComplete = false;
    try {
      const legacy = await fetchLegacyQuotaRows();
      rows = legacy.rows;
      rpcError = legacy.error;
      rpcComplete = legacy.complete;
    } catch (err) {
      rpcError = String((err && err.message) || err || "rpc_error");
    }

    if (pools.length || rows.length) {
      return {
        pools,
        rows,
        error: null,
        complete: false,
        source: poolSource || "qpEbW"
      };
    }

    return {
      pools: [],
      rows: [],
      error: poolError === "signed_out" || rpcError === "signed_out"
        ? "signed_out"
        : (poolError || rpcError || "no_quota"),
      complete: rpcComplete,
      source: "none"
    };
  }

  // ---- Passive sniffing (read-only) ---------------------------------------
  function urlOf(input) {
    try {
      return typeof input === "string"
        ? input
        : (input && input.url) || String(input);
    } catch (_) {
      return "";
    }
  }

  function isQuotaUrl(u) {
    return BATCH_RE.test(u) && u.indexOf(RPC_QUOTA) !== -1;
  }

  function isGraphqlUrl(u) {
    return GQL_RE.test(u);
  }

  function captureGraphqlQueryMeta(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const sig = u.searchParams.get("query_signature");
      const rawVars = u.searchParams.get("variables");
      if (sig && /^[A-Za-z0-9+/_=\-]{16,256}$/.test(sig)) {
        if (rawVars && rawVars.includes("includeUsageLimits")) {
          cachedSignature = sig;
          try {
            cachedVariables = JSON.parse(rawVars);
          } catch (_) {
            // ignore
          }
        }
      }
    } catch (_) {
      // ignore
    }
  }

  function onGraphqlText(rawUrl, text) {
    const pools = extractPoolsFromGraphqlText(text);
    if (pools && pools.length) {
      captureGraphqlQueryMeta(rawUrl);
      post("graphql_sniffed", { pools, authuser: authIndex(), at: Date.now() });
    }
  }

  function onQuotaText(text) {
    const { sawQuota, rows } = quotaRowsFrom(text);
    if (sawQuota && rows.length) {
      post("quota_sniffed", { rows, authuser: authIndex(), at: Date.now() });
    }
  }

  window.fetch = function (input, init) {
    const u = urlOf(input);
    const isGen = GEN_RE.test(u);
    const p = nativeFetch(input, init);

    if (isGraphqlUrl(u)) {
      p.then((res) => (res.ok ? res.clone().text() : null))
        .then((text) => {
          if (text) onGraphqlText(u, text);
        })
        .catch(() => {});
    } else if (isQuotaUrl(u)) {
      p.then((res) => res.clone().text()).then(onQuotaText).catch(() => {});
    }

    if (isGen) {
      const done = () => post("gen_done", { authuser: authIndex() });
      p.then((res) => res.clone().text()).then(done, done).catch(done);
    }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__gupUrl = String(url || "");
    } catch (_) {
      // ignore
    }
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const u = this.__gupUrl || "";
    if (isGraphqlUrl(u)) {
      this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300) {
            const text =
              this.responseType === "json"
                ? JSON.stringify(this.response)
                : !this.responseType || this.responseType === "text"
                  ? this.responseText
                  : null;
            if (text) onGraphqlText(u, text);
          }
        } catch (_) {
          // ignore
        }
      });
    } else if (isQuotaUrl(u)) {
      this.addEventListener("load", () => {
        try {
          if (this.responseType === "" || this.responseType === "text") {
            onQuotaText(this.responseText);
          }
        } catch (_) {
          // ignore
        }
      });
    } else if (GEN_RE.test(u)) {
      let fired = false;
      const fin = () => {
        if (!fired) {
          fired = true;
          post("gen_done", { authuser: authIndex() });
        }
      };
      this.addEventListener("loadend", fin);
    }
    return origSend.apply(this, arguments);
  };

  // ---- Request listener from isolated content script ----------------------
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== SRC_IN) return;

    if (d.type === "fetch_quota") {
      fetchQuota().then(
        (res) =>
          post("quota_result", {
            id: d.id,
            pools: res.pools,
            rows: res.rows,
            error: res.error,
            complete: res.complete,
            quotaSource: res.source,
            authuser: authIndex()
          }),
        (err) =>
          post("quota_result", {
            id: d.id,
            error: String((err && err.message) || err || "unknown_error"),
            authuser: authIndex()
          })
      );
    }
  });

  post("injector_ready", { authuser: authIndex() });
})();
