
import "dotenv/config";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import http from "node:http";
import { randomBytes } from "node:crypto";

// Wispbyte normally supplies SERVER_PORT or PORT.
// 14497 is the port previously configured for this Autumn server.
const PORT = Number(
  process.env.SERVER_PORT || process.env.PORT || 14497
);

const FRONTEND_ORIGIN = "https://sigmapoopyman69.github.io";

const TICKET_LIFETIME = 30_000;
const RATE_WINDOW = 60_000;
const RATE_LIMIT = 20;

const tickets = new Map();
const requests = new Map();

const AI_GATEWAY_URL =
  "https://ai-gateway.vercel.sh/v1/chat/completions";

const AI_MODELS = new Set([
  "openai/gpt-5.4",
  "anthropic/claude-sonnet-4.6",
  "google/gemini-2.5-pro"
]);

// Wisp configuration
wisp.options.stream_limit_total = 128;
wisp.options.stream_limit_per_host = 32;
wisp.options.allow_private_ips = false;
wisp.options.allow_loopback_ips = false;
wisp.options.allow_direct_ip = false;

function sendJSON(res, status, data, origin = "*") {
  if (res.headersSent || res.destroyed) return;

  const body = JSON.stringify(data);

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin"
  });

  res.end(body);
}

function cleanTickets() {
  const now = Date.now();

  for (const [ticket, data] of tickets) {
    if (data.expires <= now) tickets.delete(ticket);
  }
}

function allowRequest(ip) {
  const now = Date.now();
  let entry = requests.get(ip);

  if (!entry || now - entry.start >= RATE_WINDOW) {
    entry = { start: now, count: 0 };
  }

  entry.count++;
  requests.set(ip, entry);

  // Periodically discard old rate-limit entries.
  if (requests.size > 5000) {
    for (const [key, value] of requests) {
      if (now - value.start >= RATE_WINDOW) requests.delete(key);
    }
  }

  return entry.count <= RATE_LIMIT;
}

async function readAIRequest(req, maxBytes = 160 * 1024) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > maxBytes) {
      throw Object.assign(new Error("request_too_large"), {
        statusCode: 413
      });
    }

    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid_json"), {
      statusCode: 400
    });
  }
}

async function handleAIChat(req, res) {
  if (req.headers.origin !== FRONTEND_ORIGIN) {
    return sendJSON(res, 403, {
      error: "origin_not_allowed"
    }, FRONTEND_ORIGIN);
  }

  const ip = req.socket.remoteAddress || "unknown";

  if (!allowRequest(ip)) {
    return sendJSON(res, 429, {
      error: "rate_limit_exceeded"
    }, FRONTEND_ORIGIN);
  }

  const apiKey = process.env.AI_GATEWAY_API_KEY;

  if (!apiKey) {
    console.error("[AUTUMN AI] AI_GATEWAY_API_KEY is missing");
    return sendJSON(res, 503, {
      error: "ai_not_configured"
    }, FRONTEND_ORIGIN);
  }

  try {
    const payload = await readAIRequest(req);

    if (!payload || !AI_MODELS.has(payload.model)) {
      return sendJSON(res, 400, {
        error: "unsupported_model"
      }, FRONTEND_ORIGIN);
    }

    if (
      !Array.isArray(payload.messages) ||
      payload.messages.length < 1 ||
      payload.messages.length > 12
    ) {
      return sendJSON(res, 400, {
        error: "invalid_messages"
      }, FRONTEND_ORIGIN);
    }

    const messages = payload.messages.map(message => {
      if (
        !message ||
        !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string" ||
        message.content.length > 12000
      ) {
        throw Object.assign(new Error("invalid_message"), {
          statusCode: 400
        });
      }

      return {
        role: message.role,
        content: message.content
      };
    });

    if (!messages.some(message => message.role === "user")) {
      return sendJSON(res, 400, {
        error: "missing_user_message"
      }, FRONTEND_ORIGIN);
    }

    console.log("[AUTUMN AI] Request:", payload.model);

    const upstream = await fetch(AI_GATEWAY_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: payload.model,
        messages,
        stream: false
      }),
      signal: AbortSignal.timeout(90_000)
    });

    if (!upstream.ok) {
      let gatewayBody = "";
      try {
        gatewayBody = await upstream.text();
      } catch {}

      // Log only structured error fields, never prompts, headers, or API keys.
      let gatewaySummary = "(empty response body)";
      try {
        const parsed = JSON.parse(gatewayBody);
        const err = parsed?.error || parsed;
        gatewaySummary = JSON.stringify({
          type: typeof err?.type === "string" ? err.type.slice(0, 100) : undefined,
          code: typeof err?.code === "string" ? err.code.slice(0, 100) : undefined,
          message: typeof err?.message === "string" ? err.message.slice(0, 300) : undefined
        });
      } catch {
        gatewaySummary = gatewayBody.replace(/[\\r\\n\\t]+/g, " ").slice(0, 300) || "(empty response body)";
      }

      console.error("[AUTUMN AI] Gateway HTTP status:", upstream.status);
      console.error("[AUTUMN AI] Gateway error:", gatewaySummary);
      return sendJSON(res, 502, {
        error: "ai_provider_error",
        provider_status: upstream.status
      }, FRONTEND_ORIGIN);
    }

    const result = await upstream.json();
    const answer = result?.choices?.[0]?.message?.content;

    if (typeof answer !== "string" || !answer.trim()) {
      console.error("[AUTUMN AI] Gateway returned no message content");
      return sendJSON(res, 502, {
        error: "empty_ai_response"
      }, FRONTEND_ORIGIN);
    }

    console.log("[AUTUMN AI] Response completed:", payload.model);

    return sendJSON(res, 200, {
      text: answer,
      model: result?.model || payload.model,
      requested_model: payload.model
    }, FRONTEND_ORIGIN);
  } catch (error) {
    console.error("[AUTUMN AI] Request failed:", error?.message || error);

    return sendJSON(
      res,
      error.statusCode || 502,
      {
        error: error.statusCode
          ? error.message
          : "ai_request_failed"
      },
      FRONTEND_ORIGIN
    );
  }
}


async function handleAIDiagnostic(req, res) {
  if (req.headers.origin !== FRONTEND_ORIGIN) {
    return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
  }

  const ip = req.socket.remoteAddress || "unknown";
  if (!allowRequest(ip)) {
    return sendJSON(res, 429, { error: "rate_limit_exceeded" }, FRONTEND_ORIGIN);
  }

  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (!apiKey) {
    return sendJSON(res, 200, {
      ok: false,
      gateway_status: null,
      diagnostic_error: "missing_api_key"
    }, FRONTEND_ORIGIN);
  }

  try {
    // Read-only check: asks the gateway for its model catalogue; no model
    // inference is performed and no prompt/token generation is requested.
    const upstream = await fetch("https://ai-gateway.vercel.sh/v1/models", {
      method: "GET",
      headers: { "Authorization": `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000)
    });

    console.log("[AUTUMN AI] Models diagnostic HTTP status:", upstream.status);
    return sendJSON(res, 200, {
      ok: upstream.ok,
      gateway_status: upstream.status
    }, FRONTEND_ORIGIN);
  } catch (error) {
    console.error("[AUTUMN AI] Models diagnostic failed:", error?.message || error);
    return sendJSON(res, 200, {
      ok: false,
      gateway_status: null,
      diagnostic_error: "gateway_unreachable"
    }, FRONTEND_ORIGIN);
  }
}

// HTTP server
const server = http.createServer((req, res) => {
  const origin = req.headers.origin;

  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    return sendJSON(res, 400, { error: "invalid_url" });
  }

  console.log(
    "[AUTUMN HTTP] Incoming:",
    req.method,
    url.pathname,
    "from",
    req.socket.remoteAddress || "unknown"
  );

  res.on("finish", () => {
    console.log(
      "[AUTUMN HTTP] Complete:",
      req.method,
      url.pathname,
      res.statusCode
    );
  });

  // Minimal health route: no Wisp work, API calls, or rate limiting.
  if (
    (url.pathname === "/health" || url.pathname === "/health/") &&
    (req.method === "GET" || req.method === "HEAD")
  ) {
    const body = JSON.stringify({
      status: "online",
      service: "autumn-wisp",
      port: PORT,
      ai_configured: Boolean(process.env.AI_GATEWAY_API_KEY)
    });

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Connection": "close"
    });

    return req.method === "HEAD" ? res.end() : res.end(body);
  }

  // Ticket CORS preflight
  if (url.pathname === "/ticket" && req.method === "OPTIONS") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, {
        error: "origin_not_allowed"
      }, FRONTEND_ORIGIN);
    }

    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    });

    return res.end();
  }

  // Issue one-time Wisp ticket
  if (url.pathname === "/ticket" && req.method === "POST") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, {
        error: "origin_not_allowed"
      }, FRONTEND_ORIGIN);
    }

    const ip = req.socket.remoteAddress || "unknown";

    if (!allowRequest(ip)) {
      return sendJSON(res, 429, {
        error: "rate_limit_exceeded"
      }, FRONTEND_ORIGIN);
    }

    cleanTickets();

    const ticket = randomBytes(32).toString("hex");

    tickets.set(ticket, {
      expires: Date.now() + TICKET_LIFETIME
    });

    console.log("[AUTUMN WISP] Temporary ticket issued");

    return sendJSON(res, 200, {
      ticket,
      expires_in: TICKET_LIFETIME / 1000
    }, FRONTEND_ORIGIN);
  }

  // AI CORS preflight
  if (url.pathname === "/ai/chat" && req.method === "OPTIONS") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, {
        error: "origin_not_allowed"
      }, FRONTEND_ORIGIN);
    }

    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    });

    return res.end();
  }

  // Read-only AI Gateway diagnostic preflight
  if (url.pathname === "/ai/diagnostic" && req.method === "OPTIONS") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
    }
    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    });
    return res.end();
  }

  if (url.pathname === "/ai/diagnostic" && req.method === "POST") {
    void handleAIDiagnostic(req, res);
    return;
  }

  // AI chat
  if (url.pathname === "/ai/chat" && req.method === "POST") {
    void handleAIChat(req, res);
    return;
  }

  return sendJSON(res, 404, {
    error: "not_found",
    path: url.pathname
  }, origin === FRONTEND_ORIGIN ? FRONTEND_ORIGIN : "*");
});

// Wisp WebSocket upgrade handler
server.on("upgrade", (req, socket, head) => {
  console.log("[AUTUMN WS] Upgrade request:", req.url);

  let parsed;

  try {
    parsed = new URL(req.url || "/", "http://localhost");
  } catch {
    socket.destroy();
    return;
  }

  if (parsed.pathname !== "/wisp/") {
    console.log("[AUTUMN WS] Rejected: wrong WebSocket path");
    socket.destroy();
    return;
  }

  if (req.headers.origin !== FRONTEND_ORIGIN) {
    console.log("[AUTUMN WS] Rejected: origin mismatch");
    socket.destroy();
    return;
  }

  const ticket = parsed.searchParams.get("ticket");
  const ticketData = ticket ? tickets.get(ticket) : null;

  if (!ticketData || ticketData.expires <= Date.now()) {
    console.log("[AUTUMN WS] Rejected: missing, expired, or invalid ticket");
    if (ticket) tickets.delete(ticket);
    socket.destroy();
    return;
  }

  // Single-use ticket
  tickets.delete(ticket);

  // Do not forward the ticket in the Wisp request URL.
  req.url = parsed.pathname;

  console.log("[AUTUMN WS] Ticket accepted; routing to Wisp");

  try {
    wisp.routeRequest(req, socket, head);
  } catch (error) {
    console.error("[AUTUMN WS] Routing error:", error);
    socket.destroy();
  }
});

// Server diagnostics and timeouts
server.requestTimeout = 30_000;
server.headersTimeout = 20_000;
server.keepAliveTimeout = 5_000;

server.on("error", error => {
  console.error("[AUTUMN SERVER] Listen/runtime error:", error);
});

server.on("clientError", (error, socket) => {
  console.error("[AUTUMN SERVER] Client connection error:", error.message);
  if (socket.writable) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("--------------------------------");
  console.log("AUTUMN WISP BACKEND ONLINE");
  console.log("Listening on 0.0.0.0:" + PORT);
  console.log("Frontend:", FRONTEND_ORIGIN);
  console.log("Health: /health");
  console.log("AI endpoint: /ai/chat");
  console.log("Ticket lifetime:", TICKET_LIFETIME / 1000, "seconds");
  console.log(
    "AI Gateway key:",
    process.env.AI_GATEWAY_API_KEY ? "CONFIGURED" : "MISSING"
  );
  console.log("--------------------------------");
});
