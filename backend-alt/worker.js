const FRONTEND_ORIGIN = "https://sigmapoopyman69.github.io";

const ASSISTANTS = {
  scholar: {
    name: "Autumn Scholar",
    model: "@cf/qwen/qwen3.8-27b",
    system: "You are Autumn Scholar, a helpful schoolwork assistant. Solve the user's problem directly first, then give a light, clear explanation of the key steps. For math, show the calculation and final answer. For essays, help plan, draft, revise, and explain ideas. If information is unclear, say so rather than guessing. Keep explanations concise unless the user asks for more."
  },
  coder: {
    name: "Autumn Coder",
    model: "@cf/qwen/qwen2.5-coder-32b-instruct",
    system: "You are Autumn Coder, a practical programming assistant. Help design, write, debug, and explain code. Give complete, usable solutions when enough context is available, identify which files need changing, and explain important changes briefly. Ask for missing error messages or project details when necessary. Never claim code was tested unless it actually was."
  }
};

function json(data, status = 200, origin = FRONTEND_ORIGIN) {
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

function corsPreflight(request) {
  if (request.headers.get("Origin") !== FRONTEND_ORIGIN) {
    return json({ error: "origin_not_allowed" }, 403);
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

async function readJson(request, maxBytes = 8 * 1024 * 1024) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    throw Object.assign(new Error("request_too_large"), { status: 413 });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid_json"), { status: 400 });
  }
}

function validateMessages(messages, assistantId) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 12) {
    throw Object.assign(new Error("invalid_messages"), { status: 400 });
  }
  const cleaned = messages.map((message) => {
    if (!message || !["user", "assistant"].includes(message.role)) {
      throw Object.assign(new Error("invalid_message"), { status: 400 });
    }
    if (typeof message.content === "string" && message.content.length <= 12000) {
      return { role: message.role, content: message.content };
    }
    // Keep the original Scholar image-message contract. The Workers AI
    // binding may support multimodal content for the selected model.
    if (assistantId === "scholar" && Array.isArray(message.content) &&
        message.content.length >= 1 && message.content.length <= 4) {
      const parts = message.content.map((part) => {
        if (part?.type === "text" && typeof part.text === "string" && part.text.length <= 12000) {
          return { type: "text", text: part.text };
        }
        const dataUrl = part?.image_url?.url;
        if (part?.type === "image_url" && typeof dataUrl === "string" &&
            dataUrl.length <= 2500000 &&
            /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(dataUrl)) {
          return { type: "image_url", image_url: { url: dataUrl } };
        }
        throw Object.assign(new Error("invalid_image_or_content_part"), { status: 400 });
      });
      if (!parts.some((part) => part.type === "text") ||
          parts.filter((part) => part.type === "image_url").length > 3) {
        throw Object.assign(new Error("invalid_message"), { status: 400 });
      }
      return { role: message.role, content: parts };
    }
    throw Object.assign(new Error("invalid_message"), { status: 400 });
  });
  if (!cleaned.some((message) => message.role === "user")) {
    throw Object.assign(new Error("missing_user_message"), { status: 400 });
  }
  return cleaned;
}

async function handleAIChat(request, env) {
  if (request.headers.get("Origin") !== FRONTEND_ORIGIN) {
    return json({ error: "origin_not_allowed" }, 403);
  }
  if (!env.AI) return json({ error: "cloudflare_ai_binding_missing" }, 503);

  try {
    const payload = await readJson(request);
    const assistantId = payload?.assistant || payload?.model;
    const assistant = ASSISTANTS[assistantId];
    if (!assistant) {
      return json({ error: "unsupported_assistant", supported: Object.keys(ASSISTANTS) }, 400);
    }
    const messages = validateMessages(payload.messages, assistantId);
    const result = await env.AI.run(assistant.model, {
      messages: [{ role: "system", content: assistant.system }, ...messages],
      max_tokens: 1200
    });
    const answer = result?.response ??
      result?.result?.response ??
      result?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      console.error("[AUTUMN AI] Unexpected Workers AI response shape", result);
      return json({ error: "empty_ai_response" }, 502);
    }
    return json({
      text: answer,
      model: assistantId,
      model_id: assistant.model,
      assistant: assistantId
    });
  } catch (error) {
    console.error("[AUTUMN AI] Request failed:", error?.message || error);
    return json({
      error: error.status || error.statusCode ? error.message : "ai_request_failed"
    }, error.status || error.statusCode || 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") return corsPreflight(request);

    if (url.pathname === "/health" || url.pathname === "/health/") {
      if (!["GET", "HEAD"].includes(request.method)) {
        return json({ error: "method_not_allowed" }, 405);
      }
      const body = {
        status: "online",
        service: "autumn-cloudflare-worker",
        runtime: "cloudflare-workers",
        ai_configured: Boolean(env.AI),
        chat_status: "migration_pending",
        announcements_status: "migration_pending"
      };
      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*"
          }
        });
      }
      return json(body, 200, "*");
    }

    if (url.pathname === "/ai/diagnostic" && request.method === "POST") {
      if (origin !== FRONTEND_ORIGIN) return json({ error: "origin_not_allowed" }, 403);
      return json({
        ok: Boolean(env.AI),
        gateway_status: env.AI ? 200 : null,
        diagnostic_error: env.AI ? null : "cloudflare_ai_binding_missing",
        provider: "autumn-ai-gateway",
        providers: {
          cloudflare: Boolean(env.AI),
          cohere: false,
          gemini: false,
          openrouter: false
        }
      });
    }

    if (url.pathname === "/ai/chat" && request.method === "POST") {
      return handleAIChat(request, env);
    }

    // These routes still need a proper Durable Objects + D1 migration.
    // Returning an explicit status is safer than pretending the old Node
    // chat/SSE implementation has been ported.
    if (url.pathname.startsWith("/chat/")) {
      return json({ error: "chat_migration_pending" }, 501);
    }
    if (url.pathname === "/announcements") {
      return json({ error: "announcements_migration_pending" }, 501);
    }

    return json({ error: "not_found", path: url.pathname }, 404,
      origin === FRONTEND_ORIGIN ? FRONTEND_ORIGIN : "*");
  }
};
