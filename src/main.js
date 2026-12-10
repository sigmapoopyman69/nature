window.__autumnModuleLoaded = true;

const BASE = "/nature/";
// Change this URL to configure the destination shown in the Placeholder app.
const PLACEHOLDER_URL = "https://movy.sx";
// Wispbyte is the active backend. Its HTTPS subdomain routes to the server's primary port.
const BACKEND_BASE = "https://autumn.wisp.uno";
const WISP_URL = "wss://autumn.wisp.uno/wisp/";
// Public client-side GIPHY API key. This is visible in the deployed frontend.
const GIPHY_API_KEY = "PASTE_YOUR_GIPHY_API_KEY_HERE";
const TICKET_URL = BACKEND_BASE + "/ticket";
const HEALTH_URL = BACKEND_BASE + "/health";

const form = document.getElementById("searchForm");
const address = document.getElementById("address");
const status = document.getElementById("status");
const provider = document.getElementById("provider");
const panel = document.getElementById("settingsPanel");
const settingsProvider = document.getElementById("settingsProvider");
const themeSelect = document.getElementById("themeSelect");
const hideSidebarToggle = document.getElementById("hideSidebarToggle");
const hideTabBarToggle = document.getElementById("hideTabBarToggle");
const autumnShieldToggle = document.getElementById("autumnShieldToggle");
const autumnShieldStatus = document.getElementById("autumnShieldStatus");
const browserShell = document.getElementById("browserShell");
const browserForm = document.getElementById("browserForm");
const browserAddress = document.getElementById("browserAddress");
const browserStatus = document.getElementById("browserStatus");
const browserFrame = document.getElementById("browserFrame");

let controller = null;
let frame = null;
let bootPromise = null;
let keepalive = null;
let browserTabs = [];
let activeBrowserTabId = null;
let nextBrowserTabId = 1;
let HistoryCompatibilityPluginClass = null;
let UrlMetadataCodecPluginClass = null;
let AutumnShieldPluginClass = null;
let ScramjetUtilsAPI = null;
const browserViews = document.getElementById("browserViews");
const browserTabBar = document.getElementById("browserTabBar");

// Stateless URL-safe Base64 codec. Keeping this pure (no sessionStorage) means
// Scramjet can use the same encode/decode functions in windows and workers.
// This is encoding/obfuscation, not encryption.
function autumnUrlCloakEncode(value) {
  if (!value) return value;
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return "a1_" + btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function autumnUrlCloakDecode(value) {
  if (!value) return value;
  if (!value.startsWith("a1_")) {
    try { return decodeURIComponent(value); }
    catch { return value; }
  }
  try {
    const base64 = value.slice(3).replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return value;
  }
}

function setSearchProvider(value) {
  const next = value === "duckduckgo" ? "duckduckgo" : "brave";
  provider.value = next;
  settingsProvider.value = next;
  try { localStorage.setItem("autumn-search-provider", next); } catch {}
}

try {
  const savedProvider = localStorage.getItem("autumn-search-provider");
  setSearchProvider(savedProvider === "duckduckgo" ? "duckduckgo" : "brave");
} catch {
  setSearchProvider("brave");
}
provider.addEventListener("change", () => setSearchProvider(provider.value));
settingsProvider.addEventListener("change", () => setSearchProvider(settingsProvider.value));

const themeNames = ["autumn", "spring", "summer", "winter", "rainy"];
function setTheme(value) {
  const theme = themeNames.includes(value) ? value : "autumn";
  document.body.dataset.theme = theme;
  themeSelect.value = theme;
  try { localStorage.setItem("autumn-theme", theme); } catch {}
}
function setSidebarHidden(hidden) {
  document.body.classList.toggle("sidebar-hidden", Boolean(hidden));
  hideSidebarToggle.checked = Boolean(hidden);
  try { localStorage.setItem("autumn-hide-sidebar", hidden ? "1" : "0"); } catch {}
}
function setTabBarHidden(hidden) {
  document.body.classList.toggle("tabs-hidden", Boolean(hidden));
  hideTabBarToggle.checked = Boolean(hidden);
  try { localStorage.setItem("autumn-hide-tabs", hidden ? "1" : "0"); } catch {}
}
let savedTheme = "autumn";
let savedSidebarHidden = false;
let savedTabsHidden = false;
let savedAutumnShieldEnabled = true;
try {
  savedTheme = localStorage.getItem("autumn-theme") || "autumn";
  savedSidebarHidden = localStorage.getItem("autumn-hide-sidebar") === "1";
  savedTabsHidden = localStorage.getItem("autumn-hide-tabs") === "1";
  const savedShield = localStorage.getItem("autumn-shield-enabled");
  savedAutumnShieldEnabled = savedShield === null ? true : savedShield === "1";
} catch {}
let autumnShieldEnabled = savedAutumnShieldEnabled;
let autumnShieldEngine = null;
let autumnShieldEnginePromise = null;
let autumnShieldBlockedCount = 0;
let autumnShieldYouTubeCleanups = 0;

function updateAutumnShieldStatus(message) {
  if (autumnShieldStatus) autumnShieldStatus.textContent = message;
}

function setAutumnShieldEnabled(enabled) {
  autumnShieldEnabled = Boolean(enabled);
  autumnShieldToggle.checked = autumnShieldEnabled;
  try { localStorage.setItem("autumn-shield-enabled", autumnShieldEnabled ? "1" : "0"); } catch {}
  if (!autumnShieldEnabled) {
    updateAutumnShieldStatus("Off · browser requests are not filtered.");
  } else if (autumnShieldEngine) {
    updateAutumnShieldStatus("On · " + autumnShieldBlockedCount + " requests blocked this session.");
  } else {
    // The WASM engine and filter lists are sizeable. Load them only when a
    // browser tab actually makes a filtered request, not on every app launch.
    updateAutumnShieldStatus("On · filters load when you browse.");
  }
}

async function ensureAutumnShieldEngine() {
  if (!autumnShieldEnabled) return null;
  if (autumnShieldEngine) return autumnShieldEngine;
  if (!autumnShieldEnginePromise) {
    autumnShieldEnginePromise = (async () => {
      const [
        easylistResponse,
        easyprivacyResponse,
        ublockFiltersResponse,
        ublockQuickFixesResponse,
        wasmModule
      ] = await Promise.all([
        fetch(BASE + "adblock/easylist.txt", { cache: "force-cache" }),
        fetch(BASE + "adblock/easyprivacy.txt", { cache: "force-cache" }),
        fetch(BASE + "adblock/ublock-filters.txt", { cache: "force-cache" }),
        fetch(BASE + "adblock/ublock-quick-fixes.txt", { cache: "no-cache" }),
        import(BASE + "adblock/wasm/autumn_shield_wasm.js")
      ]);
      if (
        !easylistResponse.ok ||
        !easyprivacyResponse.ok ||
        !ublockFiltersResponse.ok ||
        !ublockQuickFixesResponse.ok
      ) {
        throw new Error("Could not load one or more Autumn Shield filter lists.");
      }
      const [easylist, easyprivacy, ublockFilters, ublockQuickFixes] = await Promise.all([
        easylistResponse.text(),
        easyprivacyResponse.text(),
        ublockFiltersResponse.text(),
        ublockQuickFixesResponse.text()
      ]);
      await wasmModule.default(BASE + "adblock/wasm/autumn_shield_wasm_bg.wasm");
      autumnShieldEngine = new wasmModule.BrowserAdblockEngine(
        easylist,
        easyprivacy,
        ublockFilters,
        ublockQuickFixes
      );
      updateAutumnShieldStatus("On · Brave, EasyList, EasyPrivacy + uBlock quick fixes loaded.");
      console.info("[Autumn Shield] Brave adblock-rust engine ready.");
      return autumnShieldEngine;
    })().catch(error => {
      autumnShieldEnginePromise = null;
      updateAutumnShieldStatus("Unavailable · requests are passing through.");
      throw error;
    });
  }
  return autumnShieldEnginePromise;
}

setTheme(savedTheme);
setSidebarHidden(savedSidebarHidden);
setTabBarHidden(savedTabsHidden);
setAutumnShieldEnabled(savedAutumnShieldEnabled);
themeSelect.addEventListener("change", () => setTheme(themeSelect.value));
hideSidebarToggle.addEventListener("change", () => setSidebarHidden(hideSidebarToggle.checked));
hideTabBarToggle.addEventListener("change", () => setTabBarHidden(hideTabBarToggle.checked));
autumnShieldToggle.addEventListener("change", () => setAutumnShieldEnabled(autumnShieldToggle.checked));
document.getElementById("closeSettings").addEventListener("click", () => {
  panel.classList.remove("open");
  document.getElementById("navSettings").setAttribute("aria-expanded", "false");
});

function searchUrl(query) {
  const q = encodeURIComponent(query);
  const engines = {
    brave: "https://search.brave.com/search?q=" + q,
    duckduckgo: "https://duckduckgo.com/?q=" + q,
  };
  return engines[provider.value] || engines.brave;
}

function normalizeTarget(value) {
  const input = value.trim();
  if (!input) throw new Error("enter a website or search term first.");

  let target;
  if (/^https?:\/\//i.test(input)) target = input;
  else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#]|$)/i.test(input)) target = "https://" + input;
  else target = searchUrl(input);

  const url = new URL(target);
  if (
    url.hostname === "youtube.com" ||
    url.hostname.endsWith(".youtube.com") ||
    url.hostname === "youtube-nocookie.com" ||
    url.hostname.endsWith(".youtube-nocookie.com")
  ) {
    url.searchParams.set("hl", "en");
    url.searchParams.set("gl", "US");
    url.searchParams.set("persist_hl", "1");
  }
  return url.href;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("could not load runtime file: " + src));
    document.head.append(script);
  });
}

function waitForServiceWorkerControl(registration) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let claimRequested = false;
    const watchedWorkers = new Set();
    const expectedScript = new URL(BASE + "sw.js", location.href).href;

    const cleanup = () => {
      clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener("controllerchange", check);
      registration.removeEventListener("updatefound", watchWorkers);
      for (const worker of watchedWorkers) worker.removeEventListener("statechange", check);
    };

    const finish = (worker, error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(worker);
    };

    const watch = worker => {
      if (!worker || watchedWorkers.has(worker)) return;
      watchedWorkers.add(worker);
      worker.addEventListener("statechange", check);
    };

    const watchWorkers = () => {
      watch(registration.installing);
      check();
    };

    function check() {
      const currentController = navigator.serviceWorker.controller;
      if (currentController && currentController.scriptURL === expectedScript) {
        finish(currentController);
        return;
      }

      watch(registration.installing);
      watch(registration.waiting);
      watch(registration.active);

      const active = registration.active;
      if (active?.state === "activated" && !claimRequested) {
        // clients.claim() also runs during activate, but explicitly requesting
        // it closes the first-load race where the page is still uncontrolled.
        claimRequested = true;
        try {
          active.postMessage({ type: "autumn-claim-clients" });
        } catch (error) {
          console.warn("[Autumn] Could not request service worker control:", error);
        }
      }

      if (registration.installing?.state === "redundant" &&
          !registration.active) {
        finish(null, new Error("Scramjet service worker installation failed. Check that /nature/sw.js and its controller files load successfully."));
      }
    }

    const timeout = setTimeout(() => {
      const states = [
        "installing=" + (registration.installing?.state || "none"),
        "waiting=" + (registration.waiting?.state || "none"),
        "active=" + (registration.active?.state || "none"),
        "controller=" + (navigator.serviceWorker.controller?.scriptURL || "none")
      ].join(", ");
      finish(null, new Error("Scramjet service worker did not take control. " + states));
    }, 12000);

    navigator.serviceWorker.addEventListener("controllerchange", check);
    registration.addEventListener("updatefound", watchWorkers);
    watch(registration.installing);
    watch(registration.waiting);
    watch(registration.active);
    check();
    queueMicrotask(check);
  });
}

async function getTemporaryTicket() {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(TICKET_URL, { method: "POST", cache: "no-store", signal: AbortSignal.timeout(15000) });
      const body = await response.text();
      if (!response.ok) {
        const error = new Error("ticket request failed (HTTP " + response.status + "): " + body.slice(0, 160));
        error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        const retryAfter = Number(response.headers.get("Retry-After"));
        if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = Math.min(5000, retryAfter * 1000);
        throw error;
      }
      let data;
      try { data = JSON.parse(body); }
      catch { const error = new Error("ticket endpoint returned invalid JSON."); error.retryable = false; throw error; }
      if (!data.ticket) { const error = new Error("ticket endpoint did not issue a ticket."); error.retryable = false; throw error; }
      return data.ticket;
    } catch (error) {
      lastError = error;
      if (error.retryable === false || attempt === 2) throw error;
      const wait = error.retryAfter || 500 * (attempt + 1);
      browserStatus.textContent = "ticket request failed; retrying (" + (attempt + 2) + "/3)...";
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
  throw lastError || new Error("Could not obtain a temporary ticket.");
}

async function initializeRuntime() {
  if (controller) return;
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    if (!("serviceWorker" in navigator)) throw new Error("service workers are not supported in this browser.");

    browserStatus.textContent = "registering the Scramjet service worker...";
    const registration = await navigator.serviceWorker.register(BASE + "sw.js", {
      scope: BASE,
      updateViaCache: "none"
    });
    const serviceworker = await waitForServiceWorkerControl(registration);
    if (!serviceworker) throw new Error("Scramjet service worker is unavailable.");

    browserStatus.textContent = "loading Scramjet runtime...";
    await loadScript(BASE + "scram/scramjet.js");
    await loadScript(BASE + "controller/controller.api.js");
    await loadScript(BASE + "utils/scramjet-utils.js");

    if (!window.$scramjetController?.Controller || !window.$scramjetUtils) {
      throw new Error("Scramjet controller or utilities API did not load.");
    }

    const ControllerAPI = window.$scramjetController;
    const ScramjetUtils = window.$scramjetUtils;
    ScramjetUtilsAPI = ScramjetUtils;

    // Scramjet 2.0.67-alpha.2 rewrites omitted History URLs as "undefined".
    // Preserve the current proxied URL when a site calls pushState/replaceState
    // with only the state and title arguments.
    class HistoryCompatibilityPlugin extends ControllerAPI.ManagedPlugin {
      constructor() {
        super("autumn-history-compat", []);
      }

      install(scramjetFrame) {
        super.install(scramjetFrame);
        this.tap(scramjetFrame.hooks.init.pre, context => {
          if (!context.isTopLevel) return;

          const historyPrototype = context.window.History.prototype;
          for (const method of ["pushState", "replaceState"]) {
            const original = historyPrototype[method];
            historyPrototype[method] = function (state, unused, url) {
              return original.call(this, state, unused, url ?? context.client.url.href);
            };
          }
        });
      }
    }

    // Encode Scramjet's redirect initiator metadata in the visible proxy URL.
    // Restore it after request parsing so fetch metadata and redirects still
    // receive the original origin.
    HistoryCompatibilityPluginClass = HistoryCompatibilityPlugin;

    class UrlMetadataCodecPlugin extends ControllerAPI.ManagedPlugin {
      constructor() {
        super("autumn-url-metadata-codec", []);
      }

      install(scramjetFrame) {
        super.install(scramjetFrame);

        this.tap(scramjetFrame.hooks.fetch.intercept, context => {
          const encodedOrigin = context.parsed.fetchInitiatorOrigin;
          if (typeof encodedOrigin === "string" && encodedOrigin.startsWith("a1_")) {
            context.parsed.fetchInitiatorOrigin = autumnUrlCloakDecode(encodedOrigin);
          }
        });

        this.tap(scramjetFrame.hooks.fetch.response, (_context, props) => {
          const response = props.response;
          const headers = response?.headers;
          if (!headers || typeof headers.get !== "function" || typeof headers.set !== "function") return;
          if (![301, 302, 303, 307, 308].includes(response.status)) return;

          const locationHeader = headers.get("location");
          if (!locationHeader) return;

          try {
            const redirectUrl = new URL(locationHeader, globalThis.location.href);
            const initiator = redirectUrl.searchParams.get("$io");
            if (initiator && !initiator.startsWith("a1_")) {
              redirectUrl.searchParams.set("$io", autumnUrlCloakEncode(initiator));
              headers.set("location", redirectUrl.href);
            }
          } catch (error) {
            console.warn("[Autumn] Could not encode redirect metadata:", error);
          }
        });
      }
    }

    UrlMetadataCodecPluginClass = UrlMetadataCodecPlugin;

    // Brave's adblock-rust engine runs as WebAssembly in the parent page.
    // Only browser-tab frames receive this plugin; Autumn's other apps are untouched.
    class AutumnShieldPlugin extends ControllerAPI.ManagedPlugin {
      constructor() {
        super("autumn-shield", []);
      }

      install(scramjetFrame) {
        super.install(scramjetFrame);
        this.tap(scramjetFrame.hooks.fetch.intercept, async (context, props) => {
          if (!autumnShieldEnabled) return;

          try {
            const targetUrl = context.parsed.url?.href || context.request.rawUrl?.href;
            if (!targetUrl || !/^https?:/i.test(targetUrl)) return;

            const sourceUrl = context.parsed.fetchInitiatorOrigin ||
              context.request.rawReferrer ||
              context.parsed.clientUrl?.href ||
              targetUrl;

            let sourceHost = "";
            let targetHost = "";
            try { sourceHost = new URL(sourceUrl).hostname.toLowerCase(); } catch {}
            try { targetHost = new URL(targetUrl).hostname.toLowerCase(); } catch {}

            // Keep actual YouTube video/audio segments intact, but do not exempt
            // the entire YouTube site: ad metadata, ad scripts and third-party
            // advertising requests can now be checked against Brave's filter rules.
            const isGoogleVideo = targetHost === "googlevideo.com" ||
              targetHost.endsWith(".googlevideo.com");
            const destination = context.parsed.destination || context.request.rawDestination || "";
            const destinationName = String(destination).toLowerCase();
            if (isGoogleVideo && ["audio", "video", "media"].includes(destinationName)) return;

            // uBlock Origin's Quick Fixes list targets this ad-only init endpoint.
            // Keep the rule narrow: it must originate from YouTube and carry the
            // ad marker, never just be any Googlevideo request.
            const sourceIsYouTube = sourceHost === "youtube.com" ||
              sourceHost.endsWith(".youtube.com") ||
              sourceHost === "youtube-nocookie.com" ||
              sourceHost.endsWith(".youtube-nocookie.com");
            let parsedTarget = null;
            try { parsedTarget = new URL(targetUrl); } catch {}
            const isYouTubeAdInitPlayback = sourceIsYouTube &&
              isGoogleVideo &&
              parsedTarget?.pathname === "/initplayback" &&
              parsedTarget.searchParams.get("source") === "youtube" &&
              parsedTarget.searchParams.has("oad");
            if (isYouTubeAdInitPlayback) {
              const HeadersClass = context.request.initialHeaders?.constructor;
              if (typeof HeadersClass === "function") {
                const headers = new HeadersClass();
                headers.set("content-type", "text/plain; charset=utf-8");
                headers.set("x-autumn-shield", "youtube-ad-blocked");
                props.response = {
                  body: "",
                  headers,
                  status: 200,
                  statusText: "OK"
                };
                autumnShieldBlockedCount += 1;
                updateAutumnShieldStatus("On · " + autumnShieldBlockedCount + " requests blocked; " + autumnShieldYouTubeCleanups + " YouTube ad responses cleaned.");
                return;
              }
            }

            const typeMap = {
              document: "document",
              iframe: "sub_frame",
              frame: "sub_frame",
              image: "image",
              script: "script",
              style: "stylesheet",
              font: "font",
              audio: "media",
              video: "media",
              track: "media",
              fetch: "xmlhttprequest",
              beacon: "beacon",
              ping: "ping",
              object: "object_subrequest",
              embed: "object_subrequest",
              worker: "script",
              sharedworker: "script",
              serviceworker: "script"
            };
            const requestType = typeMap[destinationName] ||
              (destinationName === "" || destinationName === "empty" ? "xmlhttprequest" : "other");
            const engine = await ensureAutumnShieldEngine();
            if (!engine || !autumnShieldEnabled) return;

            const method = context.request.method || "GET";
            if (!engine.check(targetUrl, sourceUrl, requestType, method)) return;

            // Scramjet's intercept hook accepts a complete synthetic response.
            // Reuse its own Headers class so the regular response pipeline remains compatible.
            const HeadersClass = context.request.initialHeaders?.constructor;
            if (typeof HeadersClass !== "function") return;
            const headers = new HeadersClass();
            headers.set("content-type", "text/plain; charset=utf-8");
            headers.set("x-autumn-shield", "blocked");
            props.response = {
              body: "",
              headers,
              status: 200,
              statusText: "OK"
            };
            autumnShieldBlockedCount += 1;
            updateAutumnShieldStatus("On · " + autumnShieldBlockedCount + " requests blocked this session.");
          } catch (error) {
            // Fail open: a filter or WebAssembly error must never break a website.
            console.warn("[Autumn Shield] Request check failed; allowing request.", error);
          }
        });

        // YouTube frequently returns ad placements in the same player API
        // JSON used by the video player. Following the response-pruning
        // approach used by uBlock Origin's current Quick Fixes, strip only
        // known ad metadata and leave playback URLs, formats and manifests alone.
        this.tap(scramjetFrame.hooks.fetch.response, async (context, props) => {
          if (!autumnShieldEnabled) return;
          try {
            const targetUrl = context.parsed.url?.href;
            if (!targetUrl) return;
            const target = new URL(targetUrl);
            const host = target.hostname.toLowerCase();
            const isYouTubeHost = host === "youtube.com" ||
              host.endsWith(".youtube.com") ||
              host === "youtubei.googleapis.com";
            const playerApiPaths = [
              "/youtubei/v1/player",
              "/youtubei/v1/next",
              "/youtubei/v1/browse",
              "/youtubei/v1/reel_watch_sequence",
              "/youtubei/v1/get_watch",
              "/youtubei/v1/resolve_url"
            ];
            const isPlayerApi = playerApiPaths.some(path =>
              target.pathname === path || target.pathname.startsWith(path + "/")
            );
            if (!isYouTubeHost || !isPlayerApi) return;

            const response = props.response;
            const body = response?.body;
            if (body == null) return;

            let raw = "";
            if (typeof body === "string") {
              raw = body;
            } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
              raw = new TextDecoder().decode(body);
            } else if (typeof body.text === "function") {
              raw = await body.text();
            } else if (typeof body.getReader === "function") {
              raw = await new Response(body).text();
            } else {
              return;
            }
            if (!raw || raw.length > 8 * 1024 * 1024) return;

            const payload = JSON.parse(raw);
            const adKeys = new Set([
              "adPlacements",
              "playerAds",
              "adSlots",
              "adBreakHeartbeatParams",
              "adSlotRenderer",
              "promotedSparklesWebRenderer",
              "promotedVideoRenderer",
              "companionAds",
              "actionCompanionAdRenderer",
              "playerLegacyDesktopWatchAdsRenderer"
            ]);
            let removed = 0;
            const isShortsAdEntry = item =>
              item && typeof item === "object" && (
                item.command?.reelWatchEndpoint?.adClientParams?.isAd === true ||
                item.reelWatchEndpoint?.adClientParams?.isAd === true
              );
            const prune = (value, depth = 0) => {
              if (!value || typeof value !== "object" || depth > 64) return;
              if (Array.isArray(value)) {
                for (let i = value.length - 1; i >= 0; i--) {
                  if (isShortsAdEntry(value[i])) {
                    value.splice(i, 1);
                    removed++;
                  } else {
                    prune(value[i], depth + 1);
                  }
                }
                return;
              }
              for (const key of Object.keys(value)) {
                if (adKeys.has(key)) {
                  delete value[key];
                  removed++;
                } else {
                  prune(value[key], depth + 1);
                }
              }
            };
            prune(payload);
            if (!removed) return;

            response.body = JSON.stringify(payload);
            try { response.headers.delete("content-length"); } catch {}
            try { response.headers.delete("content-encoding"); } catch {}
            response.headers.set("content-type", "application/json; charset=utf-8");
            autumnShieldYouTubeCleanups += 1;
            updateAutumnShieldStatus("On · " + autumnShieldBlockedCount + " requests blocked; " + autumnShieldYouTubeCleanups + " YouTube ad responses cleaned.");
          } catch (error) {
            // Fail open: malformed or unsupported responses are not modified.
            console.warn("[Autumn Shield] YouTube response filter failed open:", error);
          }
        });

        // Apply Brave's cosmetic rules inside the proxied page as well as
        // blocking network requests. This covers many in-page ad containers
        // and interstitial overlays that network filtering alone cannot remove.
        this.tap(scramjetFrame.hooks.init.pre, async context => {
          if (!autumnShieldEnabled) return;
          try {
            const engine = await ensureAutumnShieldEngine();
            if (!engine || !autumnShieldEnabled) return;
            const pageWindow = context.window;
            const pageDocument = pageWindow.document;
            const pageUrl = context.client?.url?.href || pageWindow.location?.href;
            if (!pageUrl || !pageDocument) return;

            const cosmetic = JSON.parse(engine.cosmetics(pageUrl));
            const selectors = Array.isArray(cosmetic.hideSelectors)
              ? cosmetic.hideSelectors.filter(value => typeof value === "string" && value.length < 2000)
              : [];
            if (selectors.length) {
              const style = pageDocument.createElement("style");
              style.setAttribute("data-autumn-shield", "cosmetic");
              style.textContent = selectors.join(",\\n") + " { display: none !important; }";
              const attachStyle = () => {
                const root = pageDocument.head || pageDocument.documentElement;
                if (root && !pageDocument.querySelector('style[data-autumn-shield="cosmetic"]')) {
                  root.appendChild(style);
                }
              };
              attachStyle();
              if (!pageDocument.documentElement) {
                pageDocument.addEventListener("DOMContentLoaded", attachStyle, { once: true });
              }
            }

            // Filter-list scriptlets are supplied by Brave's engine. Run them
            // in the proxied page context, never in Autumn's parent application.
            if (typeof cosmetic.injectedScript === "string" && cosmetic.injectedScript.trim()) {
              const script = pageDocument.createElement("script");
              script.setAttribute("data-autumn-shield", "scriptlets");
              script.textContent = cosmetic.injectedScript;
              (pageDocument.head || pageDocument.documentElement)?.appendChild(script);
              script.remove();
            }
          } catch (error) {
            console.warn("[Autumn Shield] Cosmetic filtering failed open:", error);
          }
        });
      }
    }

    AutumnShieldPluginClass = AutumnShieldPlugin;

    // Start loading while the secure Wisp ticket/transport is being prepared.
    // The request hook awaits the same promise if a page starts loading first.
    if (autumnShieldEnabled) {
      ensureAutumnShieldEngine().catch(error => {
        console.warn("[Autumn Shield] Could not initialize; browsing remains available.", error);
      });
    }

    browserStatus.textContent = "requesting a temporary secure ticket...";
    const ticket = await getTemporaryTicket();
    activeWispTicket = ticket;
    sessionTimedOut = false;
    lastSessionActivity = Date.now();
    scheduleSessionIdleTimeout();
    const wisp = new URL(WISP_URL);
    wisp.searchParams.set("ticket", ticket);

    // libcurl-transport validates the configured Wisp URL with endsWith("/").
    // Keep the ticket query parameter unchanged, while adding a harmless empty
    // query component after it so the complete URL string ends with a slash.
    // The request path remains /wisp/ and the backend still reads the same ticket.
    const authenticatedWispUrl = wisp.toString() + "&/";

    browserStatus.textContent = "connecting to the secure Wisp transport...";
    const { default: LibcurlClient } = await import(BASE + "libcurl/index.mjs");
    const transport = new LibcurlClient({ wisp: authenticatedWispUrl });

    controller = new window.$scramjetController.Controller({
      serviceworker,
      transport,
      config: {
        prefix: BASE + "~/sj/",
        codec: {
          encode: autumnUrlCloakEncode,
          decode: autumnUrlCloakDecode
        },
        scramjetPath: BASE + "scram/scramjet.js",
        wasmPath: BASE + "scram/scramjet.wasm",
        injectPath: BASE + "controller/controller.inject.js"
      }
    });

    await controller.wait();

    // Each browser tab receives its own Scramjet frame while sharing this
    // single controller and authenticated Wisp transport.

    // The service worker's in-memory frame table can be lost when the browser
    // suspends it. Ping the actual active worker every 15 seconds; use the
    // controller reference as a fallback if navigator.controller is absent.
    const pingServiceWorker = () => {
      const worker = navigator.serviceWorker.controller || serviceworker;
      try { worker?.postMessage("keepalive"); } catch (error) {
        console.warn("[Autumn] service worker keepalive failed:", error);
      }
    };
    pingServiceWorker();
    keepalive = window.setInterval(pingServiceWorker, 15000);
    navigator.serviceWorker.addEventListener("controllerchange", pingServiceWorker);

    browserStatus.textContent = "autumn browser is ready.";
  })();

  try {
    await bootPromise;
  } catch (error) {
    bootPromise = null;
    controller = null;
    throw error;
  }
}

function renderBrowserTabs() {
  browserTabBar.replaceChildren();
  for (const tab of browserTabs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "browser-tab" + (tab.id === activeBrowserTabId ? " active" : "");
    button.title = tab.url || "New tab";
    const label = document.createElement("span");
    label.className = "browser-tab-label";
    label.textContent = tab.title || "New tab";
    const close = document.createElement("span");
    close.className = "browser-tab-close";
    close.textContent = "×";
    close.setAttribute("role", "button");
    close.setAttribute("aria-label", "Close tab");
    close.addEventListener("click", event => {
      event.stopPropagation();
      closeBrowserTab(tab.id);
    });
    button.append(label, close);
    button.addEventListener("click", () => activateBrowserTab(tab.id));
    browserTabBar.append(button);
    tab.button = button;
  }
}

function createBrowserTab() {
  const id = nextBrowserTabId++;
  const iframe = id === 1 && browserFrame.parentElement === browserViews
    ? browserFrame
    : document.createElement("iframe");
  iframe.className = "browser-tab-frame";
  iframe.title = "Autumn browser tab";
  iframe.setAttribute("allow", "autoplay; fullscreen; picture-in-picture; encrypted-media");
  iframe.setAttribute("allowfullscreen", "");
  if (iframe !== browserFrame) browserViews.append(iframe);
  const tab = { id, element: iframe, frame: null, url: "", title: "New tab" };
  browserTabs.push(tab);
  activateBrowserTab(id);
  renderBrowserTabs();
  return tab;
}

function suspendBrowserTab(tab) {
  if (!tab?.frame) return;
  // Keep the last destination in tab.url, but navigate the hidden iframe away
  // so its document, JS heap, media and decoded resources can be reclaimed.
  tab.element.src = "about:blank";
  tab.frame = null;
  if (activeBrowserTabId === tab.id) frame = null;
}

function restoreActiveBrowserTab() {
  const tab = browserTabs.find(item => item.id === activeBrowserTabId);
  if (tab?.url && !tab.frame) navigate(tab.url, tab);
}

function activateBrowserTab(id, restore = true) {
  const tab = browserTabs.find(item => item.id === id);
  if (!tab) return;
  activeBrowserTabId = id;
  for (const item of browserTabs) {
    item.element.hidden = item.id !== id;
    if (item.id !== id) suspendBrowserTab(item);
  }
  frame = tab.frame;
  browserAddress.value = tab.url || "";
  browserStatus.textContent = tab.url
    ? "open · " + new URL(tab.url).hostname
    : "new tab · search or enter a website";
  renderBrowserTabs();
  if (restore && tab.url && !tab.frame) navigate(tab.url, tab);
}

function closeBrowserTab(id) {
  const index = browserTabs.findIndex(item => item.id === id);
  if (index < 0) return;
  const [tab] = browserTabs.splice(index, 1);
  tab.element.remove();
  if (!browserTabs.length) {
    activeBrowserTabId = null;
    frame = null;
    browserShell.hidden = true;
    browserShell.dataset.hasNavigated = "false";
    document.querySelector("body > main").hidden = false;
    return;
  }
  if (activeBrowserTabId === id) {
    activateBrowserTab(browserTabs[Math.min(index, browserTabs.length - 1)].id);
  } else {
    renderBrowserTabs();
  }
}

function createFrameForTab(tab) {
  tab.frame = controller.createFrame(tab.element, {
    plugins: [
      new HistoryCompatibilityPluginClass(),
      new UrlMetadataCodecPluginClass(),
      new AutumnShieldPluginClass(),
      new ScramjetUtilsAPI.UrlWatcherPlugin(url => {
        tab.url = url;
        try { tab.title = new URL(url).hostname; } catch {}
        if (tab.id === activeBrowserTabId) browserAddress.value = url;
        renderBrowserTabs();
      }),
      new ScramjetUtilsAPI.HttpCachePlugin()
    ]
  });
  if (tab.id === activeBrowserTabId) frame = tab.frame;
  return tab.frame;
}

async function navigate(value, tab = null) {
  try {
    const target = normalizeTarget(value);
    browserShell.dataset.hasNavigated = "true";
    browserShell.hidden = false;
    document.body.classList.add("app-active");
    document.querySelector("body > main").hidden = true;
    if (!tab) tab = browserTabs.find(item => item.id === activeBrowserTabId) || createBrowserTab();
    activateBrowserTab(tab.id, false);
    tab.url = target;
    tab.title = new URL(target).hostname;
    browserAddress.value = target;
    browserStatus.textContent = "starting Autumn browser...";
    renderBrowserTabs();
    await initializeRuntime();
    if (!tab.frame) createFrameForTab(tab);
    frame = tab.frame;
    browserStatus.textContent = "routing " + new URL(target).hostname + " through Scramjet...";

    // Frame.go() must rewrite the destination to this frame's private Scramjet route.
    // Never fall back to assigning the destination URL directly to the top-level page.
    tab.frame.go(target);

    const routedUrl = new URL(tab.element.src, location.href);
    const framePrefix = new URL(tab.frame.prefix, location.href).pathname;
    if (routedUrl.origin !== location.origin || !routedUrl.pathname.startsWith(framePrefix)) {
      throw new Error("Scramjet did not create an Autumn-routed URL. The page was not opened directly.");
    }

    browserStatus.textContent = "opening " + new URL(target).hostname + " inside Autumn...";
  } catch (error) {
    browserShell.hidden = false;
    browserStatus.textContent = "could not open page: " + error.message;
    console.error("[Autumn]", error);
  }
}

document.getElementById("browserNewTab").addEventListener("click", () => {
  const tab = createBrowserTab();
  browserShell.hidden = false;
  browserShell.dataset.hasNavigated = "true";
  document.body.classList.add("app-active");
  document.querySelector("body > main").hidden = true;
  browserAddress.focus();
  browserStatus.textContent = "new tab · search or enter a website";
});

form.addEventListener("submit", event => {
  event.preventDefault();
  if (!browserTabs.length) createBrowserTab();
  navigate(address.value);
});
browserForm.addEventListener("submit", event => {
  event.preventDefault();
  navigate(browserAddress.value);
});

document.getElementById("browserBack").addEventListener("click", () => frame?.back?.());
document.getElementById("browserForward").addEventListener("click", () => frame?.forward?.());
document.getElementById("browserReload").addEventListener("click", () => frame?.reload?.());
document.getElementById("browserHome").addEventListener("click", () => navigate("https://search.brave.com"));
document.getElementById("browserClose").addEventListener("click", () => {
  browserShell.hidden = true;
  browserShell.dataset.hasNavigated = "false";
  document.body.classList.remove("app-active");
  document.querySelector("body > main").hidden = false;
});
document.querySelectorAll("[data-url]").forEach(button => button.addEventListener("click", () => navigate(button.dataset.url)));

const goto = new URL(location.href).searchParams.get("goto");
if (goto) {
  history.replaceState(null, "", BASE);
  navigate(goto);
}

// ---------------------------------------------------------------------------
// Autumn AI workspace. The API key stays on the backend; this client only
// sends chat messages and a selected model to the protected /ai/chat route.
// ---------------------------------------------------------------------------
const AI_CHAT_URL = BACKEND_BASE + "/ai/chat";
const AI_DIAGNOSTIC_URL = BACKEND_BASE + "/ai/diagnostic";
const aiWorkspace = document.getElementById("aiWorkspace");
const aiMessagesEl = document.getElementById("aiMessages");
const aiWelcome = document.getElementById("aiWelcome");
const aiForm = document.getElementById("aiForm");
const aiInput = document.getElementById("aiInput");
const aiModel = document.getElementById("aiModel");
const aiSend = document.getElementById("aiSend");
const aiStatus = document.getElementById("aiStatus");
const aiAttach = document.getElementById("aiAttach");
const aiImageInput = document.getElementById("aiImageInput");
const aiAttachments = document.getElementById("aiAttachments");
let aiPendingImages = [];
const navBrowser = document.getElementById("navBrowser");
const navChat = document.getElementById("navChat");
const chatWorkspace = document.getElementById("chatWorkspace");
const navMusic = document.getElementById("navMusic");
const navPlaceholder = document.getElementById("navPlaceholder");
const navGames = document.getElementById("navGames");
const navKahoot = document.getElementById("navKahoot");
const kahootWorkspace = document.getElementById("kahootWorkspace");
const musicWorkspace = document.getElementById("musicWorkspace");
const placeholderWorkspace = document.getElementById("placeholderWorkspace");
const gamesWorkspace = document.getElementById("gamesWorkspace");
const gamesCatalog = document.getElementById("gamesCatalog");
const gamesStage = document.getElementById("gamesStage");
const gamesGrid = document.getElementById("gamesGrid");
const gamesSearch = document.getElementById("gamesSearch");
const gamesCount = document.getElementById("gamesCount");
const gamesTotalCount = document.getElementById("gamesTotalCount");
const gamesTabHtml5 = document.getElementById("gamesTabHtml5");
const gamesTabEagler = document.getElementById("gamesTabEagler");
const gamesPlayingTitle = document.getElementById("gamesPlayingTitle");
const gamesPlayingMeta = document.getElementById("gamesPlayingMeta");
const gamesPlayerStatus = document.getElementById("gamesPlayerStatus");
let gamesFrameElement = document.getElementById("gamesFrame");
const placeholderFrameElement = document.getElementById("placeholderFrame");
const musicFrameElement = document.getElementById("musicFrame");
let musicFrame = null;
let musicOpenPromise = null;
let musicNetworkFrame = null;
let activeWispTicket = "";
const SESSION_IDLE_LIMIT = 10 * 60 * 1000;
const SESSION_HEARTBEAT_INTERVAL = 20 * 1000;
let lastSessionActivity = Date.now();
let sessionTimedOut = false;
let sessionIdleTimer = null;

function quantmIsPlaying() {
  try {
    const doc = musicFrameElement.contentDocument;
    if (!doc) return false;
    return Array.from(doc.querySelectorAll("audio, video")).some(media =>
      !media.paused && !media.ended && media.currentTime > 0 &&
      !media.muted && media.volume > 0
    );
  } catch {
    return false;
  }
}

function showSessionTimeoutNotification() {
  const host = document.getElementById("autumnNotifications");
  if (!host) return;
  const card = document.createElement("section");
  card.className = "autumn-notification";
  card.setAttribute("role", "alert");
  const heading = document.createElement("strong");
  heading.textContent = "Session timed out";
  const body = document.createElement("p");
  body.textContent = "yo u timed out for inactivity, hit control shift r to refresh";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "autumn-notification-close";
  close.setAttribute("aria-label", "Dismiss notification");
  close.textContent = "×";
  close.addEventListener("click", () => card.remove());
  card.append(heading, body, close);
  host.append(card);
  while (host.children.length > 4) host.firstElementChild.remove();
}

function endSessionForInactivity() {
  if (sessionTimedOut || !activeWispTicket) return;
  sessionTimedOut = true;
  activeWispTicket = "";
  if (sessionIdleTimer) clearTimeout(sessionIdleTimer);
  sessionIdleTimer = null;
  showSessionTimeoutNotification();
}

function scheduleSessionIdleTimeout() {
  if (sessionIdleTimer) clearTimeout(sessionIdleTimer);
  if (!activeWispTicket || sessionTimedOut) return;
  const remaining = Math.max(0, SESSION_IDLE_LIMIT - (Date.now() - lastSessionActivity));
  sessionIdleTimer = setTimeout(() => {
    if (Date.now() - lastSessionActivity >= SESSION_IDLE_LIMIT) {
      endSessionForInactivity();
    } else {
      scheduleSessionIdleTimeout();
    }
  }, remaining);
}

function markSessionActivity() {
  if (!activeWispTicket || sessionTimedOut) return;
  lastSessionActivity = Date.now();
  scheduleSessionIdleTimeout();
}

for (const eventName of ["pointerdown", "keydown", "touchstart", "wheel", "scroll"]) {
  window.addEventListener(eventName, markSessionActivity, { passive: true });
}

// Renew while the page has recent activity; audio playback counts as activity.
setInterval(() => {
  if (!activeWispTicket || sessionTimedOut) return;
  if (quantmIsPlaying()) markSessionActivity();
  if (Date.now() - lastSessionActivity >= SESSION_IDLE_LIMIT) {
    endSessionForInactivity();
    return;
  }
  fetch(BACKEND_BASE + "/ticket/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ ticket: activeWispTicket, activity_at: lastSessionActivity }),
    cache: "no-store",
    keepalive: true,
    signal: AbortSignal.timeout(10000)
  }).then(response => {
    if (response.status === 401) endSessionForInactivity();
  }).catch(() => {});
}, SESSION_HEARTBEAT_INTERVAL);

function routeQuantmRequestUrl(value) {
  if (!controller || !musicNetworkFrame || !window.$scramjet?.rewriteUrl) {
    throw new Error("Autumn's proxy transport is not ready.");
  }
  const target = new URL(value, location.href);
  if (target.origin === location.origin &&
      target.pathname.startsWith(new URL(musicNetworkFrame.prefix, location.href).pathname)) {
    return target.href;
  }
  const rewritten = window.$scramjet.rewriteUrl(target.href, musicNetworkFrame.context, {
    origin: new URL(location.href),
    base: new URL(location.href)
  });
  const routed = new URL(rewritten, location.href);
  const expectedPrefix = new URL(musicNetworkFrame.prefix, location.href).pathname;
  if (routed.origin !== location.origin || !routed.pathname.startsWith(expectedPrefix)) {
    throw new Error("Autumn could not create a routed music request.");
  }
  return routed.href;
}

window.addEventListener("message", event => {
  if (event.source !== musicFrameElement.contentWindow ||
      event.origin !== location.origin ||
      event.data?.type !== "autumn-quantm-route-url") return;
  const { id, url } = event.data;
  try {
    const routedUrl = routeQuantmRequestUrl(url);
    event.source.postMessage({ type: "autumn-quantm-route-url-result", id, url: routedUrl }, location.origin);
  } catch (error) {
    event.source.postMessage({ type: "autumn-quantm-route-url-result", id, error: error?.message || String(error) }, location.origin);
  }
});
let gamesFrame = null;
let gamesCatalogPromise = null;
let gamesCatalogItems = [];
let gamesActiveCategory = "html5";
let gamesActiveItem = null;
let gamesLaunchSequence = 0;
const navAI = document.getElementById("navAI");
const navSettings = document.getElementById("navSettings");
navSettings.addEventListener("click", () => {
  const isOpen = panel.classList.toggle("open");
  navSettings.setAttribute("aria-expanded", String(isOpen));
});

let aiConversation = [];
let aiBusy = false;

try {
  const savedModel = localStorage.getItem("autumn-ai-model");
  if (savedModel && [...aiModel.options].some(option => option.value === savedModel)) {
    aiModel.value = savedModel;
  }
  aiConversation = JSON.parse(localStorage.getItem("autumn-ai-conversation") || "[]");
  if (!Array.isArray(aiConversation)) aiConversation = [];
  aiConversation = aiConversation.filter(item =>
    item && (item.role === "user" || item.role === "assistant") &&
    typeof item.content === "string"
  ).slice(-40);
} catch {
  aiConversation = [];
}

function saveAIConversation() {
  try {
    // Uploaded image data is kept in memory, not persisted in localStorage.
    const history = aiConversation.slice(-40).map(({ role, content, model }) => ({ role, content, model }));
    localStorage.setItem("autumn-ai-conversation", JSON.stringify(history));
    localStorage.setItem("autumn-ai-model", aiModel.value);
  } catch {
    aiStatus.textContent = "This browser could not save chat history locally.";
  }
}

function appendAIInlineText(parent, content) {
  const pattern = /\*\*([^*\n]+)\*\*/g;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(content)) !== null) {
    if (match.index > cursor) parent.append(document.createTextNode(content.slice(cursor, match.index)));
    const strong = document.createElement("strong");
    strong.textContent = match[1];
    parent.append(strong);
    cursor = pattern.lastIndex;
  }
  if (cursor < content.length) parent.append(document.createTextNode(content.slice(cursor)));
}

function renderAIText(element, content) {
  element.replaceChildren();
  const fencePattern = /\`\`\`([^\n]*)\n([\s\S]*?)\`\`\`/g;
  let cursor = 0;
  let match;
  while ((match = fencePattern.exec(content)) !== null) {
    if (match.index > cursor) {
      const textNode = document.createElement("div");
      textNode.className = "ai-rich-text";
      appendAIInlineText(textNode, content.slice(cursor, match.index));
      element.append(textNode);
    }

    const language = (match[1] || "").trim().split(/\s+/)[0].slice(0, 24);
    const codeText = match[2].replace(/\n$/, "");
    const panel = document.createElement("div");
    panel.className = "ai-code-panel";

    const header = document.createElement("div");
    header.className = "ai-code-header";
    const languageLabel = document.createElement("span");
    languageLabel.textContent = language || "Code";
    const actions = document.createElement("div");
    actions.className = "ai-code-actions";

    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.textContent = "Copy";
    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(codeText);
        copyButton.textContent = "Copied!";
        setTimeout(() => { copyButton.textContent = "Copy"; }, 1400);
      } catch {
        copyButton.textContent = "Copy unavailable";
      }
    });

    const downloadButton = document.createElement("button");
    downloadButton.type = "button";
    downloadButton.textContent = "Download";
    downloadButton.addEventListener("click", () => {
      const extensionByLanguage = {
        javascript: "js", js: "js", typescript: "ts", ts: "ts",
        python: "py", py: "py", html: "html", css: "css",
        json: "json", jsonc: "json", java: "java", c: "c",
        cpp: "cpp", csharp: "cs", cs: "cs", rust: "rs", go: "go",
        bash: "sh", sh: "sh", sql: "sql", xml: "xml", yaml: "yml",
        markdown: "md", md: "md"
      };
      const extension = extensionByLanguage[language.toLowerCase()] || "txt";
      const blob = new Blob([codeText], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "autumn-code." + extension;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    });

    actions.append(copyButton, downloadButton);
    header.append(languageLabel, actions);
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = codeText;
    if (language) code.className = "language-" + language.replace(/[^a-z0-9_-]/gi, "");
    pre.append(code);
    panel.append(header, pre);
    element.append(panel);
    cursor = fencePattern.lastIndex;
  }

  if (cursor < content.length) {
    const textNode = document.createElement("div");
    textNode.className = "ai-rich-text";
    appendAIInlineText(textNode, content.slice(cursor));
    element.append(textNode);
  }
}
function addAIMessage(role, content, isError = false, model = null, images = []) {
  const row = document.createElement("div");
  row.className = "ai-message " + role + (isError ? " error" : "");

  const avatar = document.createElement("div");
  avatar.className = "ai-avatar";
  avatar.textContent = role === "user" ? "You" : "✳";

  const messageContent = document.createElement("div");
  messageContent.className = "ai-message-content";
  const bubble = document.createElement("div");
  bubble.className = "ai-bubble";
  if (role === "assistant" && !isError) renderAIText(bubble, content);
  else bubble.textContent = content;

  if (role === "user" && images.length) {
    const imageStrip = document.createElement("div");
    imageStrip.className = "ai-message-images";
    for (const image of images) {
      const preview = document.createElement("img");
      preview.src = image.dataUrl;
      preview.alt = image.name || "Uploaded image";
      imageStrip.append(preview);
    }
    bubble.append(imageStrip);
  }

  messageContent.append(bubble);
  if (role === "assistant" && model) {
    const attribution = document.createElement("div");
    attribution.className = "ai-model-attribution";
    const option = [...aiModel.options].find(item => item.value === model);
    attribution.textContent = option?.text.split(" · ")[0] || model;
    messageContent.append(attribution);
  }

  row.append(avatar, messageContent);
  aiMessagesEl.append(row);
  aiMessagesEl.scrollTop = aiMessagesEl.scrollHeight;
  return row;
}

function renderAIConversation() {
  aiMessagesEl.replaceChildren();
  for (const message of aiConversation) addAIMessage(message.role, message.content, false, message.model || null);
  aiWelcome.hidden = aiConversation.length > 0;
}

renderAIConversation();

async function checkBackendHealth() {
  try {
    const response = await fetch(HEALTH_URL, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(7000)
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const body = await response.text();
    let data;
    try { data = JSON.parse(body); }
    catch { throw new Error("backend returned non-JSON: " + body.slice(0, 100)); }
    if (data.status !== "online") throw new Error("unexpected health response");
    status.textContent = "Wispbyte backend online · ready to browse.";
    if (!aiBusy && !aiConversation.length) {
      aiStatus.textContent = "Wispbyte backend online · Autumn Scholar is ready.";
    }
  } catch (error) {
    status.textContent = "backend unreachable · " + (error.name === "TimeoutError" ? "health check timed out after 7 seconds" : (error.message || "connection failed"));
    if (!aiBusy && !aiConversation.length) {
      aiStatus.textContent = "Backend unreachable: " + (error.name === "TimeoutError" ? "health check timed out after 7 seconds" : (error.message || "connection failed"));
    }
    console.warn("[Autumn] Backend health check failed:", error);
  }
}
checkBackendHealth();

// Fixed sidebar app launcher. There is no horizontal tab strip;
// the selected app occupies the full workspace beside the permanent rail.
function switchApp(app) {
  const isAI = app === "ai";
  const isChat = app === "chat";
  const isMusic = app === "music";
  const isPlaceholder = app === "placeholder";
  const isGames = app === "games";
  const isKahoot = app === "kahoot";
  const isBrowserApp = !isAI && !isChat && !isMusic && !isPlaceholder && !isGames && !isKahoot;
  if (!isGames && (!gamesStage.hidden || gamesFrame)) stopGamesPlayer();
  if (!isBrowserApp) {
    for (const tab of browserTabs) suspendBrowserTab(tab);
  }
  if (!isPlaceholder && placeholderFrame) {
    placeholderFrameElement.src = "about:blank";
    placeholderFrame = null;
  }

  aiWorkspace.hidden = !isAI;
  chatWorkspace.hidden = !isChat;
  musicWorkspace.hidden = !isMusic;
  placeholderWorkspace.hidden = !isPlaceholder;
  gamesWorkspace.hidden = !isGames;
  kahootWorkspace.hidden = !isKahoot;
  browserShell.hidden = isAI || isChat || isMusic || isPlaceholder || isGames || isKahoot || browserShell.dataset.hasNavigated !== "true";
  document.querySelector("main").hidden = isAI || isChat || isMusic || isPlaceholder || isGames || isKahoot || browserShell.dataset.hasNavigated === "true";
  document.body.classList.toggle("app-active", isAI || isChat || isMusic || isPlaceholder || isGames || isKahoot || browserShell.dataset.hasNavigated === "true");

  for (const [button, active] of [
    [navAI,isAI],
    [navChat,isChat],
    [navMusic,isMusic],
    [navPlaceholder,isPlaceholder],
    [navGames,isGames],
    [navKahoot,isKahoot],
    [navBrowser,!isAI && !isChat && !isMusic && !isPlaceholder && !isGames && !isKahoot]
  ]) {
    button.classList.toggle("active", active);
    button.removeAttribute("aria-current");
    if (active) button.setAttribute("aria-current", "page");
  }
  panel.classList.remove("open");

  if (isAI) aiInput.focus();
  if (isChat) openChatApp();
  if (isMusic) openMusicApp();
  if (isPlaceholder) openPlaceholderApp();
  if (isGames) openGamesApp();
  if (isBrowserApp) restoreActiveBrowserTab();
}

async function openPlaceholderApp() {
  if (placeholderFrame) return;
  try {
    await initializeRuntime();
    placeholderFrame = controller.createFrame(placeholderFrameElement, {
      plugins: [
        new HistoryCompatibilityPluginClass(),
        new UrlMetadataCodecPluginClass(),
        new ScramjetUtilsAPI.UrlWatcherPlugin(() => {}),
        new ScramjetUtilsAPI.HttpCachePlugin()
      ]
    });
    placeholderFrame.go(PLACEHOLDER_URL);
  } catch (error) {
    console.error("[Autumn Placeholder]", error);
    placeholderWorkspace.replaceChildren();
    const message = document.createElement("div");
    message.className = "music-error";
    message.textContent = "yo its a bug I can't fix rn just refresh and try again";
    placeholderWorkspace.append(message);
  }
}

let placeholderFrame = null;

// -------------------------------------------------------------------------
// Autumn Games catalog. Game files stay in their source repositories and are
// launched through Scramjet, Wispbyte and the same Autumn Shield plugin used
// by regular browser tabs.
// -------------------------------------------------------------------------
async function loadGamesCatalog() {
  if (gamesCatalogItems.length) return gamesCatalogItems;
  if (!gamesCatalogPromise) {
    gamesCatalogPromise = (async () => {
      const response = await fetch(BASE + "games/catalog.json", { cache: "no-store" });
      if (!response.ok) throw new Error("Game catalog returned HTTP " + response.status);
      const catalog = await response.json();
      if (!Array.isArray(catalog.items)) throw new Error("Game catalog format is invalid.");
      gamesCatalogItems = catalog.items.filter(item =>
        item &&
        (item.category === "html5" || item.category === "eaglercraft") &&
        typeof item.file === "string" &&
        typeof item.title === "string" &&
        typeof item.owner === "string" &&
        typeof item.repo === "string"
      );
      gamesTotalCount.textContent = gamesCatalogItems.length + " titles";
      renderGamesCatalog();
      return gamesCatalogItems;
    })().catch(error => {
      gamesCatalogPromise = null;
      gamesGrid.replaceChildren();
      const message = document.createElement("div");
      message.className = "games-message";
      message.textContent = "Couldn't load the game catalog · " + (error.message || "network error");
      gamesGrid.append(message);
      gamesCount.textContent = "Catalog unavailable";
      throw error;
    });
  }
  return gamesCatalogPromise;
}

function formatGameSize(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) return (size / (1024 * 1024)).toFixed(1) + " MB";
  if (size >= 1024) return Math.round(size / 1024) + " KB";
  return size + " B";
}

function setGamesCategory(category) {
  gamesActiveCategory = category === "eaglercraft" ? "eaglercraft" : "html5";
  gamesTabHtml5.classList.toggle("active", gamesActiveCategory === "html5");
  gamesTabEagler.classList.toggle("active", gamesActiveCategory === "eaglercraft");
  gamesTabHtml5.setAttribute("aria-selected", String(gamesActiveCategory === "html5"));
  gamesTabEagler.setAttribute("aria-selected", String(gamesActiveCategory === "eaglercraft"));
  gamesSearch.value = "";
  gamesSearch.placeholder = gamesActiveCategory === "eaglercraft" ? "Search Eaglercraft builds…" : "Search games…";
  try { localStorage.setItem("autumn-games-category", gamesActiveCategory); } catch {}
  renderGamesCatalog();
}

function renderGamesCatalog() {
  if (!gamesGrid) return;
  gamesGrid.replaceChildren();
  const query = gamesSearch.value.trim().toLocaleLowerCase();
  const items = gamesCatalogItems
    .filter(item => item.category === gamesActiveCategory)
    .filter(item => !query || item.title.toLocaleLowerCase().includes(query) || item.file.toLocaleLowerCase().includes(query))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }));

  gamesCount.textContent = items.length + (items.length === 1 ? " title" : " titles");
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "games-message";
    empty.textContent = query ? "No games match that search." : "No games were found in this collection.";
    gamesGrid.append(empty);
    return;
  }

  for (const item of items) {
    const card = document.createElement("article");
    card.className = "game-card";

    const top = document.createElement("div");
    top.className = "game-card-top";
    const title = document.createElement("h3");
    title.textContent = item.title;
    const type = document.createElement("span");
    type.className = "game-card-type";
    type.textContent = item.category === "eaglercraft" ? "EAGLERCRAFT" : "HTML5";
    top.append(title, type);

    const meta = document.createElement("p");
    meta.className = "game-card-meta";
    meta.textContent = formatGameSize(item.size) + " · hosted on GitHub";

    const launch = document.createElement("button");
    launch.type = "button";
    launch.className = "game-launch";
    launch.textContent = "Play ↗";
    launch.addEventListener("click", () => launchGame(item));

    card.append(top, meta, launch);
    gamesGrid.append(card);
  }
}

function gameSourceUrl(item) {
  const encodedPath = item.file.split("/").map(part => encodeURIComponent(part)).join("/");
  return "https://rawcdn.githack.com/" + item.owner + "/" + item.repo + "/" + item.revision + "/" + encodedPath;
}

async function openGamesApp() {
  try {
    await loadGamesCatalog();
  } catch (error) {
    console.warn("[Autumn Games] Catalog load failed:", error);
  }
}

async function launchGame(item) {
  if (!item) return;
  const launchSequence = ++gamesLaunchSequence;
  gamesActiveItem = item;
  gamesCatalog.hidden = true;
  gamesStage.hidden = false;
  const sizeLabel = formatGameSize(item.size);
  gamesPlayingTitle.textContent = item.title;
  gamesPlayingMeta.textContent = (item.category === "eaglercraft" ? "Eaglercraft" : "HTML5 game") + " · " + sizeLabel;
  gamesPlayerStatus.textContent = "Starting secure game session · loading " + sizeLabel + " from GitHub…";
  try {
    await initializeRuntime();
    if (launchSequence !== gamesLaunchSequence || gamesWorkspace.hidden) return;
    if (!gamesFrame) {
      gamesFrame = controller.createFrame(gamesFrameElement, {
        plugins: [
          new HistoryCompatibilityPluginClass(),
          new UrlMetadataCodecPluginClass(),
          new AutumnShieldPluginClass(),
          new ScramjetUtilsAPI.UrlWatcherPlugin(() => {}),
          new ScramjetUtilsAPI.HttpCachePlugin()
        ]
      });
    }
    gamesPlayerStatus.textContent = "Loading " + item.title + " through Autumn's secure transport…";
    gamesFrame.go(gameSourceUrl(item));
  } catch (error) {
    console.error("[Autumn Games]", error);
    gamesPlayerStatus.textContent = "Could not launch this game · " + (error.message || "runtime error");
  }
}

function stopGamesPlayer() {
  gamesLaunchSequence++;
  // Replacing the iframe tears down the old game context so audio and rendering
  // don't keep running after leaving the game or switching to another app.
  const replacement = gamesFrameElement.cloneNode(false);
  gamesFrameElement.replaceWith(replacement);
  gamesFrameElement = replacement;
  gamesFrame = null;
  gamesActiveItem = null;
  gamesStage.hidden = true;
  gamesCatalog.hidden = false;
}

gamesTabHtml5.addEventListener("click", () => setGamesCategory("html5"));
gamesTabEagler.addEventListener("click", () => setGamesCategory("eaglercraft"));
gamesSearch.addEventListener("input", renderGamesCatalog);
document.getElementById("gamesBack").addEventListener("click", stopGamesPlayer);
document.getElementById("gamesReload").addEventListener("click", () => {
  if (!gamesFrame || !gamesActiveItem) return;
  gamesPlayerStatus.textContent = "Reloading " + gamesActiveItem.title + "…";
  gamesFrame.go(gameSourceUrl(gamesActiveItem));
});
document.getElementById("gamesFullscreen").addEventListener("click", async () => {
  try {
    if (!document.fullscreenElement) await gamesFrameElement.requestFullscreen();
    else await document.exitFullscreen();
  } catch (error) {
    gamesPlayerStatus.textContent = "Fullscreen unavailable · " + (error.message || "browser blocked the request");
  }
});
try {
  const savedCategory = localStorage.getItem("autumn-games-category");
  if (savedCategory) setGamesCategory(savedCategory);
} catch {}

async function openMusicApp() {
  if (musicFrame) return;
  if (musicOpenPromise) return musicOpenPromise;
  musicOpenPromise = (async () => {
    try {
      // Keep Quantm's local UI on GitHub Pages, but send its SoundCloud API,
      // artwork, waveform and audio requests through Autumn's Scramjet/Wisp transport.
      browserStatus.textContent = "starting Autumn Music's secure transport...";
      await initializeRuntime();
      if (!musicNetworkFrame) {
        // Use a detached Scramjet frame only as the URL-rewriting context.
        // Quantm's own Pages UI must load directly in the visible iframe:
        // navigating a Scramjet frame to this same-origin URL is rejected.
        musicNetworkFrame = controller.createFrame(document.createElement("iframe"), {
          plugins: [
            new ScramjetUtilsAPI.HttpCachePlugin()
          ]
        });
      }
      musicFrame = true;
      musicFrameElement.src = new URL("quantm/index.html?v=21bbe334", location.origin + BASE).href;
    } catch (error) {
      musicFrame = null;
      console.error("[Autumn Music]", error);
      const message = document.createElement("div");
      message.className = "music-error";
      message.textContent = "Music could not start. Refresh Autumn and try again.";
      musicWorkspace.replaceChildren(message);
    } finally {
      musicOpenPromise = null;
    }
  })();
  return musicOpenPromise;
}



navBrowser.addEventListener("click", () => switchApp("browser"));
navChat.addEventListener("click", () => switchApp("chat"));
navMusic.addEventListener("click", () => switchApp("music"));
navPlaceholder.addEventListener("click", () => switchApp("placeholder"));
navGames.addEventListener("click", () => switchApp("games"));
navKahoot.addEventListener("click", () => switchApp("kahoot"));
navAI.addEventListener("click", () => switchApp("ai"));

// -------------------------------------------------------------------------
// Kahoot client: one client connection, one nickname, no answer automation.
// -------------------------------------------------------------------------
let kahootConnected = false;
let kahootJoinPending = false;
let kahootMaxClients = 3;
const kahootJoinForm = document.getElementById("kahootJoinForm");
const kahootPinInput = document.getElementById("kahootPin");
const kahootNicknameInput = document.getElementById("kahootNickname");
const kahootSpaceNickname = document.getElementById("kahootSpaceNickname");
const kahootClientCount = document.getElementById("kahootClientCount");
const kahootClientSlider = document.getElementById("kahootClientSlider");
const kahootClientHint = document.getElementById("kahootClientHint");
const kahootJoinButton = document.getElementById("kahootJoinButton");
const kahootLeaveButton = document.getElementById("kahootLeaveButton");
const kahootStatus = document.getElementById("kahootStatus");

function formatKahootNickname(value, maxLength) {
  const chars = [...value.trim()];
  if (!kahootSpaceNickname.checked) return chars.join("").slice(0, maxLength);
  let formatted = "";
  for (let i = 0; i < chars.length; i++) {
    const addition = chars[i] + (i % 2 === 1 && i < chars.length - 1 ? "​" : "");
    if (formatted.length + addition.length > maxLength) break;
    formatted += addition;
  }
  return formatted.trimEnd();
}

function setKahootClientLimit(value) {
  const parsed = Number(value);
  kahootMaxClients = Number.isInteger(parsed) ? Math.max(1, Math.min(parsed, 10)) : 3;
  kahootClientCount.max = String(kahootMaxClients);
  kahootClientSlider.max = String(kahootMaxClients);
  setKahootClientCount(kahootClientCount.value);
}

function setKahootClientCount(value) {
  const count = Math.max(1, Math.min(kahootMaxClients, Math.round(Number(value) || 1)));
  kahootClientCount.value = String(count);
  kahootClientSlider.value = String(count);
  const rawNickname = kahootNicknameInput.value.trim() || "Autumn";
  const nickname = formatKahootNickname(rawNickname, count > 1 ? 18 : 20);
  const names = Array.from({ length: count }, (_, index) =>
    index === 0 ? nickname : nickname + " " + (index + 1)
  );
  kahootClientHint.textContent = count === 1
    ? "One client will join as " + names[0] + "."
    : count + " clients will join as " + names.join(", ") + ".";
}
kahootClientSlider.addEventListener("input", () => setKahootClientCount(kahootClientSlider.value));
kahootClientCount.addEventListener("input", () => {
  if (kahootClientCount.value === "") return;
  const value = Number(kahootClientCount.value);
  if (Number.isFinite(value)) setKahootClientCount(value);
});
kahootClientCount.addEventListener("change", () => setKahootClientCount(kahootClientCount.value));
kahootNicknameInput.addEventListener("input", () => setKahootClientCount(kahootClientCount.value));
kahootSpaceNickname.addEventListener("change", () => setKahootClientCount(kahootClientCount.value));
setKahootClientCount(1);

async function loadKahootConfig() {
  try {
    const response = await fetch(BACKEND_BASE + "/kahoot/config", {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Kahoot config unavailable");
    const config = await response.json();
    setKahootClientLimit(config.maxClients);
  } catch {
    // Keep the safe default of three if the backend config cannot be reached.
    setKahootClientLimit(3);
  }
}
void loadKahootConfig();

async function kahootRequest(path, body = {}) {
  const response = await fetch(BACKEND_BASE + "/kahoot/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || ("Kahoot request failed (HTTP " + response.status + ")."));
  return data;
}

kahootJoinForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (kahootJoinPending || kahootConnected) return;
  const pin = kahootPinInput.value.trim();
  const rawNickname = kahootNicknameInput.value.trim();
  const count = Math.max(1, Math.min(kahootMaxClients, Math.round(Number(kahootClientCount.value) || 1)));
  const nickname = formatKahootNickname(rawNickname, count > 1 ? 18 : 20);
  if (!/^\d{5,10}$/.test(pin)) {
    kahootStatus.textContent = "Enter a valid 5–10 digit game PIN.";
    return;
  }
  if (!nickname || nickname.length > 20) {
    kahootStatus.textContent = "Choose a nickname between 1 and 20 characters.";
    return;
  }
  kahootJoinPending = true;
  kahootJoinButton.disabled = true;
  kahootStatus.textContent = "Connecting " + count + (count === 1 ? " client" : " clients") + " to Kahoot…";
  try {
    const result = await kahootRequest("join", { pin, nickname, count });
    kahootConnected = true;
    kahootLeaveButton.disabled = false;
    const names = Array.isArray(result.clients) ? result.clients.map(client => client.nickname) : [nickname];
    kahootStatus.textContent = count === 1
      ? "Client sent successfully: " + names[0] + "."
      : "Clients sent successfully: " + names.join(" and ") + ".";
  } catch (error) {
    kahootStatus.textContent = error.message || "Could not join this game.";
  } finally {
    kahootJoinPending = false;
    kahootJoinButton.disabled = kahootConnected;
  }
});

kahootLeaveButton.addEventListener("click", async () => {
  kahootLeaveButton.disabled = true;
  kahootStatus.textContent = "Leaving game…";
  try {
    await kahootRequest("leave");
    kahootConnected = false;
    kahootJoinButton.disabled = false;
    kahootStatus.textContent = "Leave request sent. Clients are disconnecting.";
  } catch (error) {
    kahootLeaveButton.disabled = false;
    kahootStatus.textContent = error.message || "Could not leave the game.";
  }
});

/* -------------------------------------------------------------------------
   Autumn Chat client. Authentication tokens are stored locally; passwords
   are only sent over HTTPS and are hashed with scrypt on the backend.
--------------------------------------------------------------------------- */
const CHAT_API = BACKEND_BASE + "/chat";
const chatAuth = document.getElementById("chatAuth");
const chatApp = document.getElementById("chatApp");
const chatAuthForm = document.getElementById("chatAuthForm");
const chatAuthTitle = document.getElementById("chatAuthTitle");
const chatAuthSubmit = document.getElementById("chatAuthSubmit");
const chatAuthSwitch = document.getElementById("chatAuthSwitch");
const chatAuthStatus = document.getElementById("chatAuthStatus");
const chatUsername = document.getElementById("chatUsername");
const chatPassword = document.getElementById("chatPassword");
const chatMessages = document.getElementById("chatMessages");
const chatMessageForm = document.getElementById("chatMessageForm");
const chatMessageInput = document.getElementById("chatMessageInput");
const chatFriendList = document.getElementById("chatFriendList");
const onlineCountElement = document.getElementById("onlineCount");
const chatState = {
  token: localStorage.getItem("autumn-chat-token") || "",
  user: null,
  register: false,
  socket: null,
  pingTimer: null,
  channel: "general",
  friend: null,
  friends: [],
  opening: false,
  mediaCache: new Map(),
  membersTimer: null,
  gifResults: []
};

async function chatRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (chatState.token) headers.Authorization = "Bearer " + chatState.token;
  if (options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  const response = await fetch(CHAT_API + path, {
    ...options, headers, cache: "no-store", credentials: "omit",
    signal: options.signal || AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || ("HTTP " + response.status));
  return data;
}

function chatShowAuth(message = "") {
  chatAuth.hidden = false;
  chatApp.hidden = true;
  chatAuthStatus.textContent = message || "Usernames are public. Never use your real name or share private information.";
}
function chatShowApp() {
  chatAuth.hidden = true;
  chatApp.hidden = false;
  document.getElementById("chatMeLabel").textContent = chatState.user.username;
  document.getElementById("chatRailUsername").textContent = chatState.user.username;
  document.getElementById("chatAvatar").textContent = chatState.user.username.slice(0,1).toUpperCase();
  setChatAvatar(document.getElementById("chatAvatar"), chatState.user.avatarMediaId);
  renderChatAdminTools();
  const timedOut = chatState.timeout && Number(chatState.timeout.expires_at) > Date.now();
  chatMessageInput.disabled = !!timedOut;
  chatMessageInput.placeholder = timedOut
    ? "Timed out until " + new Date(chatState.timeout.expires_at).toLocaleString()
    : "Message #" + chatState.channel;
}
function chatErrorText(error) {
  const labels = {
    username_format: "Use 3–20 letters, numbers, or underscores for your username.",
    password_length: "Your password must be between 10 and 128 characters.",
    username_taken: "That username is already taken.",
    invalid_credentials: "That username and password combination wasn't recognized.",
    account_banned: "This account has been permanently banned from Autumn Chat.",
    cannot_ban_owner_or_admin: "You cannot ban the Owner or another admin.",
    invalid_username: "Enter a valid username.",
    chat_database_not_configured: "Chat's database isn't connected yet. Finish the database setup before creating an account.",
    user_not_found: "We couldn't find that username.",
    friendship_exists: "A friend request or friendship already exists.",
    not_friends: "You can only DM accepted friends.",
    message_rate_limited: "Please wait a moment before sending another message.",
    invalid_message: "Messages must contain 1–1,200 characters.",
    user_timed_out: "Your chat account is currently timed out.",
    invalid_media: "Choose a supported image format.",
    media_too_large: "That file is too large. Images and GIFs must be under 750 KB after processing.",
    gif_search_not_configured: "GIF search needs a GIPHY API key.",
    media_not_found: "That upload could not be found.",
    admin_required: "You don't have permission to do that.",
    invalid_timeout: "Choose a timeout between 1 minute and 30 days.",
    cannot_timeout_admin: "Admins cannot time out themselves or another admin."
  };
  return labels[error.message] || error.message || "Something went wrong.";
}

chatAuthSwitch.addEventListener("click", () => {
  chatState.register = !chatState.register;
  chatAuthTitle.textContent = chatState.register ? "Create your Autumn account" : "Welcome to Autumn Chat";
  chatAuthSubmit.textContent = chatState.register ? "Create account" : "Sign in";
  chatAuthSwitch.textContent = chatState.register ? "Already have an account? Sign in" : "Need an account? Create one";
  chatPassword.autocomplete = chatState.register ? "new-password" : "current-password";
  chatAuthStatus.textContent = chatState.register
    ? "Choose a username that doesn't reveal your real identity. Use a unique password."
    : "Usernames are public. Never use your real name or share private information.";
});

chatAuthForm.addEventListener("submit", async event => {
  event.preventDefault();
  chatAuthSubmit.disabled = true;
  chatAuthStatus.textContent = chatState.register ? "Creating account..." : "Signing in...";
  try {
    const data = await chatRequest(chatState.register ? "/register" : "/login", {
      method: "POST",
      body: JSON.stringify({ username: chatUsername.value.trim(), password: chatPassword.value })
    });
    chatState.token = data.token;
    chatState.user = data.user;
    chatState.timeout = null;
    localStorage.setItem("autumn-chat-token", data.token);
    chatPassword.value = "";
    chatShowApp();
    await loadChatFriends();
    await refreshChatMembers();
    if(chatState.membersTimer)clearInterval(chatState.membersTimer);
    chatState.membersTimer=setInterval(()=>refreshChatMembers().catch(()=>{}),30000);
    await connectChatSocket();
    await loadChatConversation();
  } catch (error) {
    const message = chatErrorText(error);
    chatAuthStatus.textContent = message;
    document.getElementById("chatTopSubtitle").textContent = message;
    console.error("[Autumn Chat] Sign-in failed:", error);
  } finally {
    chatAuthSubmit.disabled = false;
  }
});

async function openChatApp() {
  if (chatState.opening) return;
  chatState.opening = true;
  try {
    if (!chatState.token) {
      chatShowAuth();
      return;
    }
    const data = await chatRequest("/me");
    chatState.user = data.user;
    chatState.timeout = data.timeout || null;
    chatShowApp();
    await loadChatFriends();
    await connectChatSocket();
    await loadChatConversation();
  } catch (error) {
    chatState.token = "";
    chatState.user = null;
    localStorage.removeItem("autumn-chat-token");
    chatShowAuth(error.message === "not_authenticated" ? "Please sign in again." : chatErrorText(error));
  } finally {
    chatState.opening = false;
  }
}

function chatDisconnect() {
  if (chatState.pingTimer) clearInterval(chatState.pingTimer);
  chatState.pingTimer = null;
  if (chatState.socket) chatState.socket.close();
  chatState.socket = null;
}

async function connectChatSocket() {
  if (!chatState.token || (chatState.socket && chatState.socket.readyState <= WebSocket.OPEN)) return;
  chatDisconnect();
  const { ticket } = await chatRequest("/socket-ticket", { method: "POST", body: "{}" });
  const socketUrl = new URL(CHAT_API + "/ws");
  socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socketUrl.searchParams.set("ticket", ticket);
  const socket = new WebSocket(socketUrl.href);
  chatState.socket = socket;
  socket.addEventListener("open", () => {
    chatState.pingTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
    }, 25000);
  });
  socket.addEventListener("message", event => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === "ready" || data.type === "presence" || data.type === "pong") {
      refreshChatMembers().catch(() => {});
      const count = Number(data.onlineCount) || 0;
      document.getElementById("chatOnlineCount").textContent = count + " online";
      onlineCountElement.textContent = count + (count === 1 ? " person using Autumn" : " people using Autumn");
    }
    if (data.type === "profile") {
      if(data.userId===chatState.user?.id){chatState.user.avatarMediaId=data.avatarMediaId;setChatAvatar(document.getElementById("chatAvatar"),data.avatarMediaId);}
      refreshChatMembers().catch(()=>{});
    }
    if (data.type === "message") {
      const m = data.message;
      const sameChannel = chatState.channel && m.channel === chatState.channel;
      const sameDM = chatState.friend && !m.channel &&
        ((m.senderId === chatState.friend.id && m.recipientId === chatState.user.id) ||
         (m.senderId === chatState.user.id && m.recipientId === chatState.friend.id));
      if (sameChannel || sameDM) appendChatMessage(m);
    }
    if (data.type === "error") chatAuthStatus.textContent = chatErrorText(new Error(data.error));
    if (data.type === "banned") {
      chatDisconnect(); chatState.token = ""; localStorage.removeItem("autumn-chat-token");
      chatAuthStatus.textContent = "This account has been banned from Autumn Chat.";
      chatShowAuth("This account has been banned from Autumn Chat.");
    }
    if (data.type === "timeout") {
      chatState.timeout = { expires_at: data.expiresAt, reason: data.reason };
      chatMessageInput.disabled = true;
      chatMessageInput.placeholder = "Timed out until " + new Date(data.expiresAt).toLocaleString();
      chatAuthStatus.textContent = "Your account has been timed out.";
    }
  });
  socket.addEventListener("close", () => {
    if (chatState.pingTimer) clearInterval(chatState.pingTimer);
    chatState.pingTimer = null;
    if (chatState.socket === socket) chatState.socket = null;
  });
  socket.addEventListener("error", () => {
    document.getElementById("chatTopSubtitle").textContent = "Connection interrupted · reconnect by reopening Chat";
  });
}

function chatDate(timestamp) {
  try { return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  catch { return ""; }
}
function renderChatAdminTools() {
  const conversation = document.querySelector(".chat-conversation");
  if (!conversation) return;
  const existing = document.getElementById("chatAdminTools");
  if (existing) existing.remove();
  if (!["admin", "owner"].includes(chatState.user?.role)) return;
  const panel = document.createElement("form");
  panel.id = "chatAdminTools";
  panel.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 18px;background:rgba(120,75,43,.14);border-bottom:1px solid rgba(231,196,164,.12)";
  const label = document.createElement("strong");
  label.textContent = (chatState.user.role === "owner" ? "OWNER" : "ADMIN") + " · Moderation";
  label.style.cssText = "color:#e6b184;font-size:11px";
  const username = document.createElement("input");
  username.placeholder = "Username";
  username.maxLength = 20;
  username.required = true;
  username.setAttribute("aria-label","Username to time out");
  username.style.cssText = "min-width:110px;flex:1;padding:8px;border-radius:7px;border:1px solid #59402f;background:#211a15;color:#f4dfca";
  const minutes = document.createElement("input");
  minutes.type = "number";
  minutes.min = "1";
  minutes.max = "43200";
  minutes.step = "1";
  minutes.value = "10";
  minutes.required = true;
  minutes.title = "Duration in minutes (maximum 30 days)";
  minutes.setAttribute("aria-label","Timeout duration in minutes");
  minutes.style.cssText = "width:90px;padding:8px;border-radius:7px;border:1px solid #59402f;background:#211a15;color:#f4dfca";
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = "Apply timeout";
  submit.style.cssText = "padding:8px 12px;border:0;border-radius:7px;background:#a9683e;color:#fff0df;cursor:pointer";
  const ban = document.createElement("button");
  ban.type = "button";
  ban.textContent = "Permanently ban";
  ban.style.cssText = "padding:8px 12px;border:1px solid #9f4141;border-radius:7px;background:#492323;color:#ffe4e4;cursor:pointer";
  const status = document.createElement("span");
  status.style.cssText = "width:100%;font-size:10px;color:#c6a88f";
  status.setAttribute("role","status");
  panel.append(label,username,minutes,submit,ban,status);
  ban.addEventListener("click", async () => {
    const target = username.value.trim();
    if (!target) { status.textContent = "Enter a username first."; return; }
    if (!confirm("Permanently disable the account for " + target + "? They will lose access to Autumn Chat.")) return;
    ban.disabled = true; status.textContent = "Applying permanent ban...";
    try {
      const result = await chatRequest("/admin/ban", { method:"POST", body:JSON.stringify({ username:target, reason:"Banned by Autumn moderation" }) });
      status.textContent = result.username + " has been permanently banned.";
      username.value = ""; await refreshChatMembers();
    } catch (error) { status.textContent = chatErrorText(error); }
    finally { ban.disabled = false; }
  });
  conversation.insertBefore(panel, conversation.firstChild);
  panel.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = "Applying timeout...";
    try {
      const result = await chatRequest("/admin/timeout", {
        method:"POST",
        body:JSON.stringify({ username:username.value.trim(), durationMinutes:Number(minutes.value) })
      });
      status.textContent = result.username + " timed out until " + new Date(result.expiresAt).toLocaleString() + ".";
      username.value = "";
    } catch (error) {
      status.textContent = chatErrorText(error);
    } finally {
      submit.disabled = false;
    }
  });
}

async function chatMediaData(mediaId) {
  if (!mediaId) return "";
  if (chatState.mediaCache.has(mediaId)) return chatState.mediaCache.get(mediaId);
  const data=await chatRequest("/media/"+encodeURIComponent(mediaId));
  const src="data:"+data.mime+";base64,"+data.data;
  chatState.mediaCache.set(mediaId,src); return src;
}
function setChatAvatar(element,mediaId) {
  if(!element)return;
  if(!mediaId){element.replaceChildren();element.textContent=(element.dataset.username||chatState.user?.username||"A").slice(0,1).toUpperCase();return;}
  chatMediaData(mediaId).then(src=>{const image=document.createElement("img");image.src=src;image.alt="Profile picture";image.className="chat-avatar-image";element.replaceChildren(image);}).catch(()=>{});
}
async function prepareChatImage(file,avatar=false) {
  const allowed=avatar?["image/jpeg","image/png","image/webp"]:["image/jpeg","image/png","image/webp","image/gif"];
  if(!allowed.includes(file.type))throw new Error("invalid_media");
  if(file.size>8*1024*1024)throw new Error("media_too_large");
  if(file.type==="image/gif"){
    if(file.size>750*1024)throw new Error("media_too_large");
    return {mime:file.type,data:await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(",")[1]||"");reader.onerror=reject;reader.readAsDataURL(file);})};
  }
  const image=await createImageBitmap(file),scale=Math.min(1,1200/Math.max(image.width,image.height));
  const canvas=document.createElement("canvas");canvas.width=Math.max(1,Math.round(image.width*scale));canvas.height=Math.max(1,Math.round(image.height*scale));
  canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);image.close();
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/webp",0.78));
  if(!blob||blob.size>(avatar?500:750)*1024)throw new Error("media_too_large");
  return {mime:"image/webp",data:await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(",")[1]||"");reader.onerror=reject;reader.readAsDataURL(blob);})};
}
async function uploadChatMedia(file,avatar=false){const prepared=await prepareChatImage(file,avatar);const data=await chatRequest(avatar?"/avatar":"/media",{method:"POST",body:JSON.stringify(prepared)});return data.mediaId;}
async function sendChatMedia(mediaId){
  const payload=chatState.friend?{type:"message",recipientId:chatState.friend.id,content:"",mediaId}:{type:"message",channel:chatState.channel,content:"",mediaId};
  if(chatState.socket?.readyState===WebSocket.OPEN)chatState.socket.send(JSON.stringify(payload));
  else {const data=await chatRequest("/messages",{method:"POST",body:JSON.stringify(payload)});appendChatMessage(data.message);}
}
function appendChatMessage(message) {
  const empty = chatMessages.querySelector(".chat-empty");
  if (empty) empty.remove();
  const row = document.createElement("article");
  row.className = "chat-message";
  const avatar = document.createElement("div");
  avatar.className = "chat-message-avatar";
  avatar.dataset.username = String(message.sender || chatState.user.username);
  avatar.textContent = avatar.dataset.username.slice(0,1).toUpperCase();
  setChatAvatar(avatar,message.avatarMediaId);
  const body = document.createElement("div");
  body.className = "chat-message-body";
  const meta = document.createElement("div");
  meta.className = "chat-message-meta";
  const name = document.createElement("span");
  name.className = "chat-message-name";
  name.textContent = message.sender || (message.senderId === chatState.user.id ? chatState.user.username : "friend");
  const time = document.createElement("span");
  time.className = "chat-message-time";
  time.textContent = chatDate(message.createdAt);
  const content = document.createElement("div");
  content.className = "chat-message-text";
  content.textContent = message.content || "";
  if(message.mediaId){const media=document.createElement("img");media.className="chat-message-media";media.alt="Shared image";media.loading="lazy";chatMediaData(message.mediaId).then(src=>{media.src=src;}).catch(()=>{media.alt="Image unavailable";});content.append(media);}
  if(message.gifUrl && message.gifProvider==="giphy"){const gif=document.createElement("img");gif.className="chat-message-media chat-message-gif";gif.alt="GIF shared from GIPHY";gif.loading="lazy";gif.referrerPolicy="no-referrer";gif.src=message.gifUrl;content.append(gif);}
  meta.append(name,time);
  body.append(meta,content);
  row.append(avatar,body);
  chatMessages.append(row);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}
async function loadChatConversation() {
  if (!chatState.user) return;
  const query = chatState.friend ? "?friendId=" + encodeURIComponent(chatState.friend.id) :
    "?channel=" + encodeURIComponent(chatState.channel);
  const data = await chatRequest("/messages" + query);
  chatMessages.replaceChildren();
  if (!data.messages.length) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = chatState.friend ? "This is the beginning of your conversation." : "Welcome to Autumn Chat. Say hello! 🍂";
    chatMessages.append(empty);
  } else {
    for (const message of data.messages) appendChatMessage(message);
  }
  const title = document.getElementById("chatRoomName");
  const desc = document.getElementById("chatRoomDesc");
  if (chatState.friend) {
    title.textContent = "✉ " + chatState.friend.username;
    desc.textContent = "Private messages · friends only";
    chatMessageInput.placeholder = "Message " + chatState.friend.username;
  } else {
    title.textContent = "# " + chatState.channel;
    desc.textContent = chatState.channel === "general" ? "A place for everyone to chat." : "For everything that doesn't fit in general.";
    chatMessageInput.placeholder = "Message #" + chatState.channel;
  }
  document.querySelectorAll("[data-chat-channel]").forEach(button => {
    button.classList.toggle("selected", !chatState.friend && button.dataset.chatChannel === chatState.channel);
  });
}

document.querySelectorAll("[data-chat-channel]").forEach(button => {
  button.addEventListener("click", async () => {
    chatState.channel = button.dataset.chatChannel;
    chatState.friend = null;
    await loadChatConversation();
  });
});

chatMessageForm.addEventListener("submit", async event => {
  event.preventDefault();
  const content = chatMessageInput.value.trim();
  if (!content || !chatState.user) return;
  const payload = chatState.friend
    ? { type: "message", recipientId: chatState.friend.id, content }
    : { type: "message", channel: chatState.channel, content };
  chatMessageInput.value = "";
  try {
    if (chatState.socket?.readyState === WebSocket.OPEN) {
      chatState.socket.send(JSON.stringify(payload));
    } else {
      const data = await chatRequest("/messages", { method: "POST", body: JSON.stringify(payload) });
      appendChatMessage(data.message);
    }
  } catch (error) {
    chatAuthStatus.textContent = chatErrorText(error);
  }
});

async function loadChatFriends() {
  if (!chatState.user) return;
  const data = await chatRequest("/friends");
  chatState.friends = data.friends || [];
  chatFriendList.replaceChildren();
  for (const item of chatState.friends) {
    const incoming = item.status === "pending" && item.addresseeId === chatState.user.id;
    const accepted = item.status === "accepted";
    const row = document.createElement("div");
    row.className = "chat-friend-row";
    const name = document.createElement("button");
    name.className = "chat-friend-open";
    name.textContent = item.otherUsername;
    if (accepted) {
      name.addEventListener("click", async () => {
        chatState.friend = { id: item.otherId, username: item.otherUsername };
        await loadChatConversation();
      });
    } else {
      name.disabled = true;
    }
    row.append(name);
    if (incoming) {
      const accept = document.createElement("button");
      accept.className = "chat-friend-action";
      accept.textContent = "Accept";
      accept.addEventListener("click", async () => {
        await chatRequest("/friends/respond", { method: "POST", body: JSON.stringify({ requestId: item.requestId, accept: true }) });
        await loadChatFriends();
      });
      const decline = document.createElement("button");
      decline.className = "chat-friend-action";
      decline.textContent = "×";
      decline.title = "Decline request";
      decline.addEventListener("click", async () => {
        await chatRequest("/friends/respond", { method: "POST", body: JSON.stringify({ requestId: item.requestId, accept: false }) });
        await loadChatFriends();
      });
      row.append(accept,decline);
    } else if (!accepted) {
      const state = document.createElement("span");
      state.className = "chat-friend-state";
      state.textContent = "sent";
      row.append(state);
    }
    chatFriendList.append(row);
  }
  if (!chatState.friends.length) {
    const empty = document.createElement("div");
    empty.className = "chat-friend-state";
    empty.style.padding = "8px";
    empty.textContent = "No friends yet";
    chatFriendList.append(empty);
  }
}

async function refreshChatMembers(){
  if(!chatState.user)return;
  const data=await chatRequest("/members"),online=document.getElementById("chatOnlineMembers"),offline=document.getElementById("chatOfflineMembers");
  if(!online||!offline)return;online.replaceChildren();offline.replaceChildren();
  const makeRow=member=>{const row=document.createElement("div");row.className="chat-member-row"+(member.role==="owner"?" is-owner":"");const avatar=document.createElement("span");avatar.className="chat-member-avatar";avatar.textContent=member.username.slice(0,1).toUpperCase();avatar.dataset.username=member.username;setChatAvatar(avatar,member.avatarMediaId);const name=document.createElement("span");name.className="chat-member-name";name.textContent=member.username;const dot=document.createElement("i");dot.className="chat-member-dot "+(member.online?"is-online":"");row.append(avatar,name,dot);return row;};
  const owner=data.members.filter(x=>x.role==="owner"),regular=data.members.filter(x=>x.role!=="owner");
  const on=regular.filter(x=>x.online),off=regular.filter(x=>!x.online);
  const ownerList=document.getElementById("chatOwnerMembers");
  if(ownerList){ownerList.replaceChildren();owner.forEach(x=>ownerList.append(makeRow(x)));}
  document.getElementById("chatOwnerHeading").textContent="OWNER — "+owner.length;
  document.getElementById("chatOnlineHeading").textContent="ONLINE — "+on.length;document.getElementById("chatOfflineHeading").textContent="OFFLINE — "+off.length;
  on.forEach(x=>online.append(makeRow(x)));off.forEach(x=>offline.append(makeRow(x)));
}
async function searchChatGifs(){
  const input=document.getElementById("chatGifSearch"),results=document.getElementById("chatGifResults"),status=document.getElementById("chatGifStatus");
  const query=input.value.trim();
  if(!query){status.textContent="Enter a search term first.";return;}
  if(!GIPHY_API_KEY || GIPHY_API_KEY==="PASTE_YOUR_GIPHY_API_KEY_HERE"){status.textContent="Add your GIPHY API key to src/main.js first.";return;}
  results.replaceChildren();status.textContent="Searching GIPHY…";
  try{
    const endpoint=new URL("https://api.giphy.com/v1/gifs/search");
    endpoint.search=new URLSearchParams({api_key:GIPHY_API_KEY,q:query,limit:"16",rating:"g",bundle:"messaging_non_clips"}).toString();
    const response=await fetch(endpoint,{mode:"cors"});
    if(!response.ok)throw new Error("GIPHY search failed ("+response.status+").");
    const payload=await response.json();
    const gifs=(payload.data||[]).map(item=>({id:String(item.id),title:String(item.title||"GIF").slice(0,80),url:item.images?.original?.url||item.images?.downsized?.url||"",preview:item.images?.fixed_width_small?.url||item.images?.preview_gif?.url||item.images?.downsized?.url||""})).filter(item=>item.url&&item.preview);
    for(const gif of gifs){
      const button=document.createElement("button");button.type="button";button.className="chat-gif-result";
      const image=document.createElement("img");image.src=gif.preview;image.alt=gif.title;image.loading="lazy";button.append(image);
      button.addEventListener("click",async()=>{
        button.disabled=true;status.textContent="Sending GIF…";
        try{
          const payload=chatState.friend?{type:"message",recipientId:chatState.friend.id,content:"",gifUrl:gif.url}:{type:"message",channel:chatState.channel,content:"",gifUrl:gif.url};
          if(chatState.socket?.readyState===WebSocket.OPEN)chatState.socket.send(JSON.stringify(payload));
          else {const sent=await chatRequest("/messages",{method:"POST",body:JSON.stringify(payload)});appendChatMessage(sent.message);}
          document.getElementById("chatGifPicker").hidden=true;
        }catch(error){status.textContent=chatErrorText(error);button.disabled=false;}
      });
      results.append(button);
    }
    status.textContent=gifs.length?"Choose a GIF to send. · Powered by GIPHY":"No GIFs found.";
  }catch(error){status.textContent=error.message||"GIPHY search failed.";}
}
document.getElementById("chatGifButton").addEventListener("click",()=>{const panel=document.getElementById("chatGifPicker");panel.hidden=!panel.hidden;if(!panel.hidden)document.getElementById("chatGifSearch").focus();});
document.getElementById("chatGifSearchButton").addEventListener("click",searchChatGifs);
document.getElementById("chatGifSearch").addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();searchChatGifs();}});
document.getElementById("chatImageButton").addEventListener("click",()=>document.getElementById("chatImageInput").click());
document.getElementById("chatImageInput").addEventListener("change",async event=>{const file=event.target.files?.[0];event.target.value="";if(!file)return;try{await sendChatMedia(await uploadChatMedia(file));}catch(error){chatAuthStatus.textContent=chatErrorText(error);}});
document.getElementById("chatAvatar").addEventListener("click",()=>document.getElementById("chatAvatarInput").click());
document.getElementById("chatAvatarInput").addEventListener("change",async event=>{const file=event.target.files?.[0];event.target.value="";if(!file)return;try{const id=await uploadChatMedia(file,true);chatState.user.avatarMediaId=id;setChatAvatar(document.getElementById("chatAvatar"),id);await refreshChatMembers();}catch(error){chatAuthStatus.textContent=chatErrorText(error);}});
document.getElementById("chatFriendForm").addEventListener("submit", async event => {
  event.preventDefault();
  const input = document.getElementById("chatFriendUsername");
  const username = input.value.trim();
  if (!username) return;
  try {
    await chatRequest("/friends/request", { method: "POST", body: JSON.stringify({ username }) });
    input.value = "";
    document.getElementById("chatTopSubtitle").textContent = "Friend request sent.";
    await loadChatFriends();
  } catch (error) {
    chatAuthStatus.textContent = chatErrorText(error);
  }
});
document.getElementById("chatRefreshFriends").addEventListener("click", () => loadChatFriends().catch(error => chatAuthStatus.textContent = chatErrorText(error)));
document.getElementById("chatLogout").addEventListener("click", async () => {
  try { await chatRequest("/logout", { method: "POST", body: "{}" }); } catch {}
  chatDisconnect();
  if(chatState.membersTimer)clearInterval(chatState.membersTimer);
  chatState.membersTimer=null;
  chatState.token = "";
  chatState.user = null;
  localStorage.removeItem("autumn-chat-token");
  chatShowAuth("You have been signed out.");
});

fetch(CHAT_API + "/count", { cache: "no-store", credentials: "omit" })
  .then(response => response.json())
  .then(data => {
    const count = Number(data.onlineCount) || 0;
    onlineCountElement.textContent = count + (count === 1 ? " person using Autumn Chat" : " people using Autumn Chat");
  }).catch(() => { onlineCountElement.textContent = "Autumn Chat community"; });
setInterval(() => {
  fetch(CHAT_API + "/count", { cache: "no-store", credentials: "omit" })
    .then(response => response.json())
    .then(data => {
      const count = Number(data.onlineCount) || 0;
      onlineCountElement.textContent = count + (count === 1 ? " person using Autumn Chat" : " people using Autumn Chat");
    }).catch(() => {});
}, 20000);


aiModel.addEventListener("change", () => {
  saveAIConversation();
  const label = aiModel.options[aiModel.selectedIndex].text;
  aiStatus.textContent = "Model selected: " + label;
});

document.getElementById("aiNewChat").addEventListener("click", () => {
  if (aiBusy) return;
  aiConversation = [];
  renderAIConversation();
  saveAIConversation();
  aiStatus.textContent = "New conversation ready.";
  aiInput.focus();
});

function renderAIPendingImages() {
  aiAttachments.replaceChildren();
  aiAttachments.hidden = aiPendingImages.length === 0;
  for (const [index, image] of aiPendingImages.entries()) {
    const item = document.createElement("div");
    item.className = "ai-attachment";
    const preview = document.createElement("img");
    preview.src = image.dataUrl;
    preview.alt = image.name;
    const label = document.createElement("span");
    label.textContent = image.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ai-attachment-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Remove " + image.name);
    remove.addEventListener("click", () => {
      aiPendingImages.splice(index, 1);
      renderAIPendingImages();
    });
    item.append(preview, label, remove);
    aiAttachments.append(item);
  }
}

async function queueAIImages(files) {
  if (!files.length) return;
  if (aiPendingImages.length + files.length > 3) {
    aiStatus.textContent = "You can attach up to 3 images per message.";
    return;
  }
  aiAttach.disabled = true;
  aiStatus.textContent = "Preparing image" + (files.length > 1 ? "s" : "") + "...";
  try {
    for (const file of files) aiPendingImages.push(await compressAIImage(file));
    renderAIPendingImages();
    aiStatus.textContent = "Images ready · Autumn Scholar";
  } catch (error) {
    aiStatus.textContent = error.message || "Could not read that image.";
  } finally {
    aiAttach.disabled = false;
  }
}

async function compressAIImage(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Choose a JPG, PNG, or WebP image.");
  }
  if (file.size > 15 * 1024 * 1024) throw new Error("That image is too large. Choose one under 15 MB.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("This browser could not prepare the image.");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();

  let quality = 0.84;
  let dataUrl = canvas.toDataURL("image/jpeg", quality);
  while (dataUrl.length > 2_000_000 && quality > 0.48) {
    quality -= 0.1;
    dataUrl = canvas.toDataURL("image/jpeg", quality);
  }
  if (dataUrl.length > 2_000_000) throw new Error("That image is still too large after compression.");
  return { name: file.name.slice(0, 100) || "image.jpg", dataUrl };
}

aiAttach.addEventListener("click", () => {
  if (aiModel.value !== "scholar") {
    aiModel.value = "scholar";
    aiStatus.textContent = "Image uploads use Autumn Scholar. Switched assistants.";
  }
  aiImageInput.click();
});

aiImageInput.addEventListener("change", async () => {
  const files = Array.from(aiImageInput.files || []);
  aiImageInput.value = "";
  await queueAIImages(files);
});

// Paste screenshots or copied images directly into the chat composer.
aiInput.addEventListener("paste", event => {
  const items = Array.from(event.clipboardData?.items || []);
  const images = items
    .filter(item => item.kind === "file" && item.type.startsWith("image/"))
    .map(item => item.getAsFile())
    .filter(Boolean);
  if (!images.length) return;
  event.preventDefault();
  if (aiModel.value !== "scholar") {
    aiModel.value = "scholar";
    aiStatus.textContent = "Image uploads currently use Autumn Scholar. Switched assistants.";
  }
  queueAIImages(images);
});

aiInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    aiForm.requestSubmit();
  }
});

aiForm.addEventListener("submit", async event => {
  event.preventDefault();
  const content = aiInput.value.trim();
  if ((!content && !aiPendingImages.length) || aiBusy) return;
  if (aiPendingImages.length && aiModel.value !== "scholar") {
    aiModel.value = "scholar";
    aiStatus.textContent = "Image uploads currently use Autumn Scholar. Switched assistants.";
  }

  const attachedImages = aiPendingImages.slice();
  const userText = content || "Answer any questions or problems this image contains.";
  aiConversation.push({ role: "user", content: userText, images: attachedImages });
  aiWelcome.hidden = true;
  addAIMessage("user", userText, false, null, attachedImages);
  aiInput.value = "";
  aiPendingImages = [];
  renderAIPendingImages();
  aiBusy = true;
  aiSend.disabled = true;
  aiStatus.textContent = "Thinking with " + aiModel.options[aiModel.selectedIndex].text + "...";
  const pending = addAIMessage("assistant", "Thinking…");
  try {
    const response = await fetch(AI_CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(90000),
      body: JSON.stringify({
        assistant: aiModel.value,
        messages: aiConversation.slice(-12).map(message => ({
          role: message.role,
          content: message.images?.length
            ? [
                { type: "text", text: message.content },
                ...message.images.map(image => ({
                  type: "image_url",
                  image_url: { url: image.dataUrl }
                }))
              ]
            : message.content
        }))
      })
    });

    let data;
    let finalText = "";

    if (aiModel.value === "gemini-ap") {
      if (!response.ok) {
        const failureText = await response.text();
        let failure = {};
        try { failure = JSON.parse(failureText); } catch {}
        if (Number(failure.provider_status) === 503 && /high demand|experiencing high demand/i.test(String(failure.details || ""))) {
          throw new Error("Autumn AI is experiencing high demand");
        }
        const detail = failure.details ? " · " + failure.details : "";
        const providerStatus = failure.provider_status ? " (provider HTTP " + failure.provider_status + ")" : "";
        throw new Error((failure.error || ("AI request failed (HTTP " + response.status + ").")) + providerStatus + detail);
      }
      if (!response.body) throw new Error("Your browser could not read the AI response stream.");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const bubble = pending.querySelector(".ai-bubble");
      let streamDone = false;

      const handleStreamBlock = block => {
        const payload = block.split(/\r?\n/)
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trim())
          .join("\n");
        if (!payload) return;
        let eventData;
        try { eventData = JSON.parse(payload); } catch { return; }

        if (eventData.type === "delta" && typeof eventData.text === "string") {
          finalText += eventData.text;
          bubble.textContent = finalText;
          aiStatus.textContent = "Autumn AP is responding…";
        } else if (eventData.type === "done") {
          streamDone = true;
          if (typeof eventData.text === "string") finalText = eventData.text;
          data = eventData;
        } else if (eventData.type === "error") {
          const detail = eventData.details ? " · " + eventData.details : "";
          throw new Error((eventData.error || "mistral_stream_failed") + detail);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || "";
        for (const block of blocks) handleStreamBlock(block);
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleStreamBlock(buffer);
      if (!streamDone || !finalText.trim()) {
        throw new Error("Autumn AP's Mistral response stream ended before completion.");
      }
    } else {
      const bodyText = await response.text();
      try { data = JSON.parse(bodyText); }
      catch { throw new Error("The AI server returned an unreadable response."); }

      if (!response.ok) {
        if (Number(data.provider_status) === 503 && /high demand|experiencing high demand/i.test(String(data.details || ""))) {
          throw new Error("Autumn AI is experiencing high demand");
        }
        const detail = data.details ? " · " + data.details : "";
        const providerStatus = data.provider_status ? " (provider HTTP " + data.provider_status + ")" : "";
        throw new Error((data.error || ("AI request failed (HTTP " + response.status + ").")) + providerStatus + detail);
      }
      if (typeof data.text !== "string" || !data.text.trim()) {
        throw new Error("The AI server did not return a message.");
      }
      finalText = data.text;
    }

    const actualModel = data.assistant || data.model || aiModel.value;
    const modelOption = [...aiModel.options].find(option => option.value === actualModel);
    const modelLabel = modelOption?.text || actualModel;
    renderAIText(pending.querySelector(".ai-bubble"), finalText);
    const attribution = document.createElement("div");
    attribution.className = "ai-model-attribution";
    attribution.textContent = data.model_label || modelOption?.text.split(" · ")[0] || actualModel;
    pending.querySelector(".ai-message-content").append(attribution);
    aiConversation.push({ role: "assistant", content: finalText, model: actualModel });
    saveAIConversation();
    aiStatus.textContent = "Reply complete · " + (data.model_label || modelLabel);
  } catch (error) {
    pending.remove();
    const message = error?.message || "Something went wrong while contacting Autumn AI.";
    addAIMessage("assistant", message, true);
    aiStatus.textContent = "AI connection failed: " + message;
  } finally {
    aiBusy = false;
    aiSend.disabled = false;
    aiInput.focus();
  }
});

 // Server announcements are independent of Chat login, so every open Autumn page can receive them.
 (() => {
   if (!("EventSource" in window)) return;
   const stream = new EventSource(BACKEND_BASE + "/announcements");
   stream.addEventListener("message", event => {
     let data;
     try { data = JSON.parse(event.data); } catch { return; }
     const host = document.getElementById("autumnNotifications");
     if (!host || typeof data.title !== "string" || typeof data.message !== "string") return;
     const card = document.createElement("section");
     card.className = "autumn-notification";
     card.setAttribute("role", "status");
     const heading = document.createElement("strong");
     heading.textContent = data.title.slice(0, 100);
     const body = document.createElement("p");
     body.textContent = data.message.slice(0, 500);
     const close = document.createElement("button");
     close.type = "button";
     close.className = "autumn-notification-close";
     close.setAttribute("aria-label", "Dismiss notification");
     close.textContent = "×";
     close.addEventListener("click", () => card.remove());
     card.append(heading, body, close);
     host.append(card);
     while (host.children.length > 4) host.firstElementChild.remove();
     window.setTimeout(() => {
       card.classList.add("is-leaving");
       window.setTimeout(() => card.remove(), 220);
     }, 9000);
   });
 })();
