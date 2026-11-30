importScripts("./controller/controller.sw.js");

// Scramjet's frame URLs always live below this app-scoped prefix.
// Check it directly as well as using shouldRoute(): after a service-worker
// restart, shouldRoute() may run before the controller's in-memory frame
// registrations have been restored. route() can then run its controller
// recovery path instead of letting GitHub Pages answer with its own 404.
const AUTUMN_PROXY_PREFIX = new URL("./~/sj/", self.location.href).pathname;

self.addEventListener("fetch", (event) => {
  const pathname = new URL(event.request.url).pathname;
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
