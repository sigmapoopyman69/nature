import { DurableObject } from "cloudflare:workers";

const BACKEND_PORT = 14497;
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const START_ATTEMPTS = 90;
const START_RETRY_MS = 300;

// These values are configured as Worker variables/secrets in Cloudflare.
// The Durable Object passes them to the Node container without logging them.
const CONTAINER_ENV_KEYS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_D1_API_TOKEN",
  "AUTUMN_D1_DATABASE_ID",
  "OPENROUTER_API_KEY",
  "COHERE_API_KEY",
  "GEMINI_API_KEY",
  "GIPHY_API_KEY"
];

export class AutumnBackendContainer extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    this.workerEnv = env;

    // Restore the idle timeout when a Durable Object wakes while its
    // associated container is already running.
    if (ctx.container.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
      );
    }
  }

  async fetch(request) {
    // Share one startup/readiness operation across concurrent requests.
    this.starting ??= this.startAndWaitForBackend().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    // Preserve the path, query, request body, headers, and WebSocket upgrade.
    // The container listens on HTTP internally; Cloudflare terminates TLS.
    const backendUrl = new URL(request.url);
    backendUrl.protocol = "http:";
    backendUrl.host = "container";

    const forwarded = new Request(backendUrl, request);
    forwarded.headers.delete("host");

    // Return this response directly. The Container TCP port fetcher supports
    // bidirectional WebSocket forwarding as well as normal HTTP and SSE.
    return this.ctx.container.getTcpPort(BACKEND_PORT).fetch(forwarded);
  }

  async startAndWaitForBackend() {
    const container = this.ctx.container;

    if (!container.running) {
      const containerEnv = {
        PORT: String(BACKEND_PORT),
        SERVER_PORT: String(BACKEND_PORT),
        NODE_ENV: "production"
      };

      for (const key of CONTAINER_ENV_KEYS) {
        const value = this.workerEnv[key];
        if (typeof value === "string" && value.length > 0) {
          containerEnv[key] = value;
        }
      }

      // Internet access is required by this existing Node service for its
      // configured API providers, D1 REST calls, and normal outbound requests.
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true,
        env: containerEnv
      });
    }

    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    // A running container is not necessarily ready to accept requests yet.
    const port = container.getTcpPort(BACKEND_PORT);
    let lastError;

    for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1500)
        });
        await response.body?.cancel();

        if (response.ok) {
          console.log("[AUTUMN CONTAINER] Backend is ready on port", BACKEND_PORT);
          return;
        }

        lastError = new Error("Backend health check returned HTTP " + response.status);
      } catch (error) {
        lastError = error;
      }

      await new Promise(resolve => setTimeout(resolve, START_RETRY_MS));
    }

    console.error("[AUTUMN CONTAINER] Backend did not become ready:", lastError?.message || "unknown error");
    throw new Error("Autumn backend container did not become ready", {
      cause: lastError
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // A lightweight diagnostic that does not need to start the container.
    if (url.pathname === "/_cloudflare/worker-health") {
      return Response.json({
        status: "online",
        service: "autumn-cloudflare-worker",
        container_backend: true,
        backend_port: BACKEND_PORT
      }, {
        headers: { "Cache-Control": "no-store" }
      });
    }

    // Use one stable Durable Object name so one-time tickets and WebSocket
    // sessions stay on the same Node backend instance.
    const backend = env.AUTUMN_BACKEND.getByName("autumn-primary");
    return backend.fetch(request);
  }
};
