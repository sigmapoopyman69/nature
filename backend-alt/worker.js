const FRONTEND_ORIGIN = "https://sigmapoopyman69.github.io";

const ASSISTANTS = {
  scholar: {
    model: "@cf/qwen/qwen3.8-27b",
    system: "You are Autumn Scholar, a helpful learning assistant. Give clear, accurate explanations and show useful steps. Do not guess when information is uncertain."
  },
  coder: {
    model: "@cf/qwen/qwen2.5-coder-32b-instruct",
    system: "You are Autumn Coder, a practical programming assistant. Help write, debug, and explain code. Provide complete solutions when enough context is available."
  }
};

function response(data, status = 200, origin = FRONTEND_ORIGIN) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin"
    }
  });
}

function preflight(request) {
  if (request.headers.get("Origin") !== FRONTEND_ORIGIN) {
    return response({ error: "origin_not_allowed" }, 403);
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    }
  });
}

async function readJson(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 2_000_000) {
    throw Object.assign(new Error("request_too_large"), { status: 413 });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid_json"), { status: 400 });
  }
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 12) {
    throw Object.assign(new Error("invalid_messages"), { status: 400 });
  }
  const cleaned = messages.map(message => {
    if (!message || !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string" || message.content.length > 12000) {
      throw Object.assign(new Error("invalid_message"), { status: 400 });
    }
    return { role: message.role, content: message.content };
  });
  if (!cleaned.some(message => message.role === "user")) {
    throw Object.assign(new Error("missing_user_message"), { status: 400 });
  }
  return cleaned;
}

async function handleAIChat(request, env) {
  if (request.headers.get("Origin") !== FRONTEND_ORIGIN) {
    return response({ error: "origin_not_allowed" }, 403);
  }
  if (!env.AI) return response({ error: "cloudflare_ai_binding_missing" }, 503);

  try {
    const payload = await readJson(request);
    const assistantId = payload?.assistant || payload?.model;
    const assistant = ASSISTANTS[assistantId];
    if (!assistant) {
      return response({ error: "unsupported_assistant", supported: Object.keys(ASSISTANTS) }, 400);
    }
    const messages = validateMessages(payload.messages);
    const result = await env.AI.run(assistant.model, {
      messages: [{ role: "system", content: assistant.system }, ...messages],
      max_tokens: 1200
    });
    const answer = result?.response ??
      result?.result?.response ??
      result?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      console.error("[AUTUMN AI] Unexpected Workers AI response shape", result);
      return response({ error: "empty_ai_response" }, 502);
    }
    return response({ text: answer, model: assistantId, model_id: assistant.model, assistant: assistantId });
  } catch (error) {
    console.error("[AUTUMN AI] Request failed:", error?.message || error);
    const status = error.status || error.statusCode || 502;
    return response({ error: error.status ? error.message : "ai_request_failed" }, status);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return preflight(request);

    if (url.pathname === "/health" || url.pathname === "/health/") {
      if (!["GET", "HEAD"].includes(request.method)) {
        return response({ error: "method_not_allowed" }, 405);
      }
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
      }
      return response({
        status: "online",
        service: "autumn-cloudflare-worker",
        runtime: "workers-free-compatible",
        ai_configured: Boolean(env.AI),
        chat_status: "not_migrated",
        announcements_status: "not_migrated",
        wisp_status: "not_hosted_by_this_worker"
      }, 200, "*");
    }

    if (url.pathname === "/ai/diagnostic" && request.method === "POST") {
      if (request.headers.get("Origin") !== FRONTEND_ORIGIN) {
        return response({ error: "origin_not_allowed" }, 403);
      }
      return response({
        ok: Boolean(env.AI),
        gateway_status: env.AI ? 200 : null,
        diagnostic_error: env.AI ? null : "cloudflare_ai_binding_missing",
        provider: "cloudflare-workers-ai",
        providers: { cloudflare: Boolean(env.AI) }
      });
    }

    if (url.pathname === "/ai/chat" && request.method === "POST") {
      return handleAIChat(request, env);
    }

    if (url.pathname.startsWith("/chat/")) {
      return response({ error: "chat_not_migrated_to_workers" }, 501);
    }
    if (url.pathname === "/announcements") {
      return response({ error: "announcements_not_migrated_to_workers" }, 501);
    }
    if (url.pathname === "/ticket" || url.pathname.startsWith("/wisp/")) {
      return response({ error: "wisp_node_server_not_available_in_workers_runtime" }, 501);
    }

    return response({ error: "not_found", path: url.pathname }, 404);
  }
};
