importScripts("./controller/controller.sw.js");

// Scramjet's frame URLs always live below this app-scoped prefix.
// Check it directly as well as using shouldRoute(): after a service-worker
// restart, shouldRoute() may run before the controller's in-memory frame
// registrations have been restored. route() can then run its controller
// recovery path instead of letting GitHub Pages answer with its own 404.
const AUTUMN_PROXY_PREFIX = new URL("./~/sj/", self.location.href).pathname;

self.addEventListener("fetch", (event) => {
  const pathname = new URL(event.request.url).pathname;

  // Quantm is served as a local same-origin static app inside its iframe.
  // Never pass its document/assets through Scramjet's routing decision:
  // stale frame registrations can otherwise treat the local app as a
  // proxied destination and leave the iframe with a blank page.
  const QUANTM_STATIC_PREFIX = new URL("./quantm/", self.location.href).pathname;
  if (pathname.startsWith(QUANTM_STATIC_PREFIX)) return;

  const isAutumnProxyRequest = pathname.startsWith(AUTUMN_PROXY_PREFIX);
  if (isAutumnProxyRequest || $scramjetController.shouldRoute(event)) {
    event.respondWith($scramjetController.route(event));
  }
});

// Complete the lifecycle transitions before the page waits for control.
// Allow the page to explicitly request control after first installation.
// This makes startup resilient to the activation/clients.claim timing race.
self.addEventListener("message", (event) => {
  if (event.data?.type === "autumn-claim-clients") {
    event.waitUntil(self.clients.claim());
  }
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
