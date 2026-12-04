/* Quantm browser bridge for Autumn.
 * Replaces Electron's window.native APIs with browser equivalents.
 * The SoundCloud session token is held in sessionStorage for this tab only.
 */
(() => {
  "use strict";
  const TOKEN_KEY = "autumn.quantm.session-token";
  const CLIENT_KEY = "autumn.quantm.client-id";
  const API_ORIGIN = "https://api-v2.soundcloud.com";
  let clientIdPromise = null;
  const visibilityListeners = new Set();
  const pendingProxyUrls = new Map();
  let proxyRequestId = 0;

  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.origin !== location.origin ||
        event.data?.type !== "autumn-quantm-route-url-result") return;
    const pending = pendingProxyUrls.get(event.data.id);
    if (!pending) return;
    pendingProxyUrls.delete(event.data.id);
    if (event.data.error) pending.reject(new Error(event.data.error));
    else pending.resolve(event.data.url);
  });

  function proxyUrl(value) {
    const url = new URL(value, location.href);
    if (url.origin === location.origin &&
        url.pathname.includes("/~/sj/")) return Promise.resolve(url.href);
    const id = ++proxyRequestId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingProxyUrls.delete(id);
        reject(new Error("Autumn proxy did not respond in time."));
      }, 20000);
      pendingProxyUrls.set(id, {
        resolve: result => { clearTimeout(timeout); resolve(result); },
        reject: error => { clearTimeout(timeout); reject(error); }
      });
      window.parent.postMessage({ type: "autumn-quantm-route-url", id, url: url.href }, location.origin);
    });
  }

  async function autumnFetch(url, options = {}) {
    return fetch(await proxyUrl(url), options);
  }

  // This build is guest-only. Discard any credentials left by an earlier test build.
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(CLIENT_KEY);
  } catch {}
  function readAuth() { return null; }

  async function findClientId() {
    const home = await autumnFetch("https://soundcloud.com/", { credentials: "omit", cache: "no-store" });
    if (!home.ok) throw new Error("Could not load SoundCloud to find its public client id.");
    const html = await home.text();
    const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/[a-z0-9-]+\.sndcdn\.com\/[^"]+\.js)"/g)]
      .map(match => match[1]).reverse();
    for (let i = 0; i < scripts.length; i += 4) {
      const found = await Promise.all(scripts.slice(i, i + 4).map(async src => {
        try {
          const response = await autumnFetch(src, { credentials: "omit", cache: "no-store" });
          if (!response.ok) return null;
          const match = (await response.text()).match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{32})"/);
          return match ? match[1] : null;
        } catch { return null; }
      }));
      const id = found.find(Boolean);
      if (id) return id;
    }
    throw new Error("Could not find a SoundCloud client id. Enter it manually and try again.");
  }

  function getClientId() {
    if (!clientIdPromise) clientIdPromise = findClientId().finally(() => { clientIdPromise = null; });
    return clientIdPromise;
  }

  function buildApiUrl(resource, params, clientId) {
    const url = /^https:\/\//i.test(resource)
      ? new URL(resource)
      : new URL(String(resource).replace(/^\/+/, ""), API_ORIGIN + "/");
    if (url.protocol !== "https:" || url.hostname !== "api-v2.soundcloud.com") {
      throw new Error("Blocked a non-SoundCloud API destination.");
    }
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    url.searchParams.set("client_id", clientId);
    return url;
  }

  async function api(request) {
    const auth = readAuth();
    const method = String(request?.method || "GET").toUpperCase();
    const resource = String(request?.resource || "");
    if (!["GET", "POST", "PUT", "DELETE"].includes(method) || typeof request?.resource !== "string") {
      return { ok: false, status: 400, data: { error: "bad_request" } };
    }
    // Guest mode: public SoundCloud catalog endpoints work with a public client_id.
    // Account-specific endpoints return empty guest data; write actions require sign-in.
    if (!auth && method !== "GET") {
      return { ok: false, status: 401, data: { error: "sign_in_required" } };
    }
    if (!auth && resource === "me") {
      return { ok: true, status: 200, data: { id: 0, username: "Guest", permalink: "", avatar_url: null } };
    }
    if (!auth && /^me\//.test(resource)) {
      return { ok: true, status: 200, data: { collection: [], next_href: null } };
    }
    try {
      const clientId = auth?.clientId || await getClientId();
      const url = buildApiUrl(resource, request.params, clientId);
      const headers = { Accept: "application/json" };
      if (auth) headers.Authorization = "OAuth " + auth.token;
      let body;
      if (request.body !== undefined && method !== "GET") {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(request.body);
      }
      const response = await autumnFetch(url.href, {
        method, headers, body, credentials: "omit", cache: "no-store"
      });
      const raw = await response.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; }
      catch { data = { error: "invalid_response", message: raw.slice(0, 500) }; }
      // SoundCloud's stream resolver returns the actual CDN URL here. Route it
      // through the same Autumn frame before handing it to the audio player.
      if (data && typeof data.url === "string" && /^https?:\/\//i.test(data.url)) {
        data.url = await proxyUrl(data.url);
      }
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      return { ok: false, status: 0, data: { error: "network", message: error?.message || String(error) } };
    }
  }

  async function safeJson(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !(parsed.hostname === "sndcdn.com" || parsed.hostname.endsWith(".sndcdn.com"))) return null;
      const response = await autumnFetch(parsed.href, { credentials: "omit", cache: "force-cache" });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  }

  async function safeImage(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !(parsed.hostname === "sndcdn.com" || parsed.hostname.endsWith(".sndcdn.com"))) return null;
      const response = await autumnFetch(parsed.href, { credentials: "omit", cache: "force-cache" });
      if (!response.ok) return null;
      const type = response.headers.get("content-type") || "image/jpeg";
      if (!/^image\//i.test(type)) return null;
      const declared = Number(response.headers.get("content-length") || 0);
      if (declared > 4 * 1024 * 1024) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 4 * 1024 * 1024) return null;
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return "data:" + type + ";base64," + btoa(binary);
    } catch { return null; }
  }

  function setHidden(hidden) {
    for (const fn of visibilityListeners) {
      try { fn(!!hidden); } catch {}
    }
  }
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.data?.type !== "autumn-music-visibility") return;
    setHidden(!!event.data.hidden);
  });
  document.addEventListener("visibilitychange", () => setHidden(document.hidden));

  const bridge = {
    guestOnly: true,
    auth: {
      status: async () => ({ loggedIn: true, guest: !readAuth(), unreadable: false }),
      login: async () => false,
      logout: async () => {
        try { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(CLIENT_KEY); } catch {}
        return true;
      },
      note: async () => true,
      setManual: async () => false
    },
    api,
    proxyUrl,
    humanCheck: async url => {
      if (typeof url === "string" && /^https:\/\/([a-z0-9-]+\.)*soundcloud\.com\//i.test(url)) {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return false;
    },
    json: safeJson,
    image: safeImage,
    setZoom: factor => {
      const value = Number(factor);
      if (Number.isFinite(value) && value >= 0.5 && value <= 2) document.documentElement.style.zoom = String(value);
    },
    setTitleBar: async () => {},
    windowMode: async () => ({ seeThrough: false, supported: false, customControls: false, maximized: false, platform: "web", blurMethod: "auto", blurInUse: null, nativeBackdrop: false, windowsBuild: null, transparencyEffects: false }),
    setSeeThrough: async () => false,
    setBlurMethod: async () => false,
    windowControl: () => {},
    onMaximized: fn => { if (typeof fn === "function") fn(false); },
    onNavigate: () => {},
    openExternal: url => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:") window.open(parsed.href, "_blank", "noopener,noreferrer");
      } catch {}
    },
    copy: text => navigator.clipboard?.writeText(String(text ?? "")),
    discord: {
      update: async () => {}, setEnabled: async () => {}, setHideWhileGaming: async () => {},
      status: async () => ({ enabled: false, available: false })
    },
    metrics: async () => {
      const memory = performance.memory;
      return { cpuPercent: null, memoryMB: memory ? Math.round(memory.usedJSHeapSize / 1048576) : null, platform: "web" };
    },
    performanceInfo: async () => ({ hardwareAcceleration: true }),
    setHardwareAcceleration: async () => false,
    onVisibility: fn => {
      if (typeof fn !== "function") return;
      visibilityListeners.add(fn);
      fn(document.hidden);
    },
    onGaming: fn => { if (typeof fn === "function") fn(false); },
    trimMemory: async () => {},
    info: async () => ({ name: "Quantm Web", version: "1.2.7-web" }),
    lab: {
      recipes: async () => {
        const response = await fetch("data/lab-recipes.json", { cache: "force-cache" });
        if (!response.ok) throw new Error("Could not load Quantm Lab recipes.");
        return response.json();
      }
    },
    sources: {
      spotifyPlaylist: async () => { throw new Error("Spotify playlist import is not available in the browser port."); },
      audiusSearch: async () => [],
      bandcampSearch: async () => []
    },
    openCrashLogs: async () => false
  };
  Object.defineProperty(window, "native", { value: bridge, configurable: false, writable: false });
})();
