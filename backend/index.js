
import dotenv from "dotenv";

// Wispbyte deployments can expose .env either at the filesystem root or
// inside the service working directory. Load both locations without
// overwriting variables already supplied by the hosting panel.
const rootEnvResult = dotenv.config({ path: "/.env" });
const workingEnvPath = `${process.cwd()}/.env`;
const workingEnvResult = dotenv.config({ path: workingEnvPath });
const loadedEnvKeys = [...new Set([
  ...Object.keys(rootEnvResult.parsed || {}),
  ...Object.keys(workingEnvResult.parsed || {})
])];
console.log("[AUTUMN ENV] Working directory:", process.cwd());
console.log("[AUTUMN ENV] /.env:", rootEnvResult.error
  ? `not readable (${rootEnvResult.error.code || rootEnvResult.error.message})`
  : `read; ${Object.keys(rootEnvResult.parsed || {}).length} variables found`);
console.log("[AUTUMN ENV] Working-directory .env:", workingEnvResult.error
  ? `not readable (${workingEnvResult.error.code || workingEnvResult.error.message})`
  : `read; ${Object.keys(workingEnvResult.parsed || {}).length} variables found`);
console.log("[AUTUMN ENV] Variable names found:", loadedEnvKeys.length
  ? loadedEnvKeys.join(", ")
  : "none");

// Load Kahoot only after dotenv has populated process.env.
const { autumnKahoot, MAX_CLIENTS } = await import("./kahoot.js");
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { randomBytes } from "node:crypto";
import { createChatService } from "./chat.js";
import { createInterface } from "node:readline";

// Wispbyte normally supplies SERVER_PORT or PORT.
// 14497 is the port previously configured for this Autumn server.
const PORT = Number(
  process.env.SERVER_PORT || process.env.PORT || 14497
);

const FRONTEND_ORIGIN = "https://sigmapoopyman69.github.io";
const eventLoopDelay = monitorEventLoopDelay({ resolution: 50 });
eventLoopDelay.enable();

const TICKET_LIFETIME = 10 * 60_000; // Sliding session lease: expires after 10 minutes without activity.
const RATE_WINDOW = 60_000;
const RATE_LIMIT = 20;

const tickets = new Map();
const expiredTickets = new Map();
const usedTickets = new Map();
const requests = new Map();
const kahootJoinAttempts = new Map();

const CLOUDFLARE_AI_URL = "https://api.cloudflare.com/client/v4/accounts";
const AI_ASSISTANTS = {
  scholar: {
    name: "Autumn Scholar",
    model: "@cf/qwen/qwen3.8-27b",
    system: "You are Autumn Scholar, a helpful schoolwork assistant. Solve the user's problem directly first, then give a light, clear explanation of the key steps. For math, show the calculation and final answer. For essays, help plan, draft, revise, and explain ideas. If an image is supplied, inspect it carefully and answer based on what is visible. If information is unclear, say so rather than guessing. Keep explanations concise unless the user asks for more."
  },
  coder: {
    name: "Autumn Coder",
    model: "@cf/qwen/qwen2.5-coder-32b-instruct",
    system: "You are Autumn Coder, a practical programming assistant. Help design, write, debug, and explain code. Give complete, usable solutions when enough context is available, identify which files need changing, and explain important changes briefly. Ask for missing error messages or project details when necessary. Never claim code was tested unless it actually was."
  }
};

const COHERE_ASSISTANTS = {
  "gemini-ap": {
    name: "Autumn AP",
    model: "command-a-03-2025",
    system: "You are Autumn AP, a helpful, accurate, and thoughtful AI assistant in Autumn. Give clear, useful answers with strong reasoning, explain concepts accessibly, and acknowledge uncertainty instead of guessing."
  }
};

const GEMINI_MODELS = {
  "gemini-hydrogen": {
    name: "Gemini Hydrogen",
    model: "gemini-4-hydrogen",
    system: "You are Gemini Hydrogen in Autumn, a helpful, accurate, and thoughtful AI assistant. Answer directly, explain clearly, and acknowledge uncertainty instead of guessing."
  }
};

// Emit concise, domain-only activity records. Wisp destinations are logged by
// hostname and port; no URL paths, query strings, page contents, or credentials.
const activityLogTimes = new Map();
const originalCreateStream = wisp.ServerConnection.prototype.create_stream;
wisp.ServerConnection.prototype.create_stream = function(streamId, type, hostname, port) {
  const safeHost = String(hostname || "unknown").replace(/[^a-zA-Z0-9.:[\]-]/g, "").slice(0, 253);
  const now = Date.now();
  const key = this.conn_id + ":" + safeHost + ":" + Number(port) + ":" + String(type);
  const last = activityLogTimes.get(key) || 0;
  // Many assets share a host. Keep domain visibility without synchronously
  // writing a console line for every individual stream.
  if (now - last >= 10_000) {
    activityLogTimes.set(key, now);
    console.log("[AUTUMN ACTIVITY]", new Date(now).toISOString(), "connection=" + this.conn_id, "destination=" + safeHost + ":" + Number(port), "stream_type=" + String(type));
  }
  if (activityLogTimes.size > 5000) {
    for (const [entry, timestamp] of activityLogTimes) if (now - timestamp > 60_000) activityLogTimes.delete(entry);
  }
  return originalCreateStream.call(this, streamId, type, hostname, port);
};

// Wisp configuration
wisp.options.stream_limit_total = 512;
wisp.options.stream_limit_per_host = 128;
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
    if (data.expires <= now) {
      tickets.delete(ticket);
      expiredTickets.set(ticket, now + 300_000);
    }
  }

  // Keep short-lived diagnostic fingerprints without retaining old tickets forever.
  for (const [ticket, retainUntil] of expiredTickets) {
    if (retainUntil <= now) expiredTickets.delete(ticket);
  }
  for (const [ticket, data] of usedTickets) {
    if (data.expires <= now) usedTickets.delete(ticket);
  }
}

function allowRequest(ip, scope = "general") {
  const now = Date.now();
  const key = scope + ":" + ip;
  let entry = requests.get(key);

  if (!entry || now - entry.start >= RATE_WINDOW) {
    entry = { start: now, count: 0 };
  }

  entry.count++;
  requests.set(key, entry);

  // Periodically discard old rate-limit entries.
  if (requests.size > 5000) {
    for (const [requestKey, value] of requests) {
      if (now - value.start >= RATE_WINDOW) requests.delete(requestKey);
    }
  }

  return entry.count <= RATE_LIMIT;
}

async function readAIRequest(req, maxBytes = 8 * 1024 * 1024) {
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


async function requestOpenRouterCompletion(model, system, messages) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OpenRouter is not configured (missing OPENROUTER_API_KEY).");

  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": FRONTEND_ORIGIN,
      "X-Title": "Autumn AI"
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...messages],
      max_tokens: 1200,
      stream: false
    }),
    signal: AbortSignal.timeout(90000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = result?.error?.message || result?.message || "OpenRouter request failed.";
    throw new Error(`OpenRouter HTTP ${response.status}: ${String(detail).slice(0, 240)}`);
  }
  const text = result?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("OpenRouter returned an empty response.");
  }
  return text;
}

async function handleAIChat(req, res) {
  if (req.headers.origin !== FRONTEND_ORIGIN) {
    return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
  }

  const ip = req.socket.remoteAddress || "unknown";
  if (!allowRequest(ip, "ai")) {
    return sendJSON(res, 429, { error: "rate_limit_exceeded" }, FRONTEND_ORIGIN);
  }

  try {
    const payload = await readAIRequest(req);
    const assistantId = payload?.assistant || payload?.model;
    const assistant = AI_ASSISTANTS[assistantId];
    const cohere = COHERE_ASSISTANTS[assistantId];
    const gemini = GEMINI_MODELS[assistantId];
    if (!assistant && !cohere && !gemini) {
      return sendJSON(res, 400, { error: "unsupported_assistant" }, FRONTEND_ORIGIN);
    }

    if (!Array.isArray(payload.messages) || payload.messages.length < 1 || payload.messages.length > 12) {
      return sendJSON(res, 400, { error: "invalid_messages" }, FRONTEND_ORIGIN);
    }

    const messages = payload.messages.map(message => {
      if (!message || !["user", "assistant"].includes(message.role)) {
        throw Object.assign(new Error("invalid_message"), { statusCode: 400 });
      }

      if (typeof message.content === "string") {
        if (message.content.length > 12000) {
          throw Object.assign(new Error("invalid_message"), { statusCode: 400 });
        }
        return { role: message.role, content: message.content };
      }

      // Vision messages use the OpenAI-compatible content-part format.
      if (assistantId !== "scholar" || !Array.isArray(message.content) ||
          message.content.length < 1 || message.content.length > 4) {
        throw Object.assign(new Error("invalid_message"), { statusCode: 400 });
      }

      const parts = message.content.map(part => {
        if (part?.type === "text" && typeof part.text === "string" && part.text.length <= 12000) {
          return { type: "text", text: part.text };
        }
        const dataUrl = part?.image_url?.url;
        if (part?.type === "image_url" && typeof dataUrl === "string" &&
            dataUrl.length <= 2_500_000 &&
            /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(dataUrl)) {
          return { type: "image_url", image_url: { url: dataUrl } };
        }
        throw Object.assign(new Error("invalid_image_or_content_part"), { statusCode: 400 });
      });

      if (!parts.some(part => part.type === "text") ||
          parts.filter(part => part.type === "image_url").length > 3) {
        throw Object.assign(new Error("invalid_message"), { statusCode: 400 });
      }
      return { role: message.role, content: parts };
    });

    if (!messages.some(message => message.role === "user")) {
      return sendJSON(res, 400, { error: "missing_user_message" }, FRONTEND_ORIGIN);
    }

    if (cohere) {
      const apiKey = process.env.COHERE_API_KEY;
      if (!apiKey) {
        console.error("[AUTUMN AI] Cohere API key is missing");
        return sendJSON(res, 503, { error: "cohere_not_configured" }, FRONTEND_ORIGIN);
      }
      if (messages.some(message => typeof message.content !== "string")) {
        return sendJSON(res, 400, { error: "cohere_text_messages_only" }, FRONTEND_ORIGIN);
      }

      console.log("[AUTUMN AI] Request:", cohere.name, cohere.model);
      let upstream;
      try {
        upstream = await fetch("https://api.cohere.com/v2/chat", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: cohere.model,
            messages: [{ role: "system", content: cohere.system }, ...messages],
            max_tokens: 1200,
            stream: true
          }),
          signal: AbortSignal.timeout(90000)
        });
      } catch (error) {
        return sendJSON(res, 502, {
          error: "cohere_connection_error",
          details: String(error?.message || error).slice(0, 240)
        }, FRONTEND_ORIGIN);
      }

      if (!upstream.ok) {
        const failure = await upstream.json().catch(() => ({}));
        const detail = failure?.message || failure?.error?.message ||
          failure?.error || "Cohere API request failed.";
        console.error("[AUTUMN AI] Cohere HTTP status:", upstream.status, String(detail).slice(0, 300));
        return sendJSON(res, 502, {
          error: "cohere_provider_error",
          provider_status: upstream.status,
          details: String(detail).slice(0, 400)
        }, FRONTEND_ORIGIN);
      }
      if (!upstream.body) {
        return sendJSON(res, 502, { error: "cohere_stream_unavailable" }, FRONTEND_ORIGIN);
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
        "Vary": "Origin",
        "X-Accel-Buffering": "no"
      });
      res.flushHeaders?.();

      const sendStreamEvent = event => {
        if (!res.destroyed && !res.writableEnded) {
          res.write("data: " + JSON.stringify(event) + "\n\n");
        }
      };
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamedText = "";
      let messageEnded = false;

      const processBlock = block => {
        const data = block.split(/\r?\n/)
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trim())
          .join("\n");
        if (!data || data === "[DONE]") return;
        let event;
        try { event = JSON.parse(data); } catch { return; }

        if (event.type === "content-delta") {
          const text = event?.delta?.message?.content?.text;
          if (typeof text === "string" && text) {
            streamedText += text;
            sendStreamEvent({ type: "delta", text });
          }
        } else if (event.type === "message-end") {
          messageEnded = true;
        } else if (event.type === "error") {
          const detail = event.message || event.error?.message || JSON.stringify(event);
          sendStreamEvent({ type: "error", error: "cohere_stream_error", details: String(detail).slice(0, 300) });
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() || "";
          for (const block of blocks) processBlock(block);
          if (res.destroyed) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) processBlock(buffer);
      } catch (error) {
        console.error("[AUTUMN AI] Cohere stream failed:", error?.message || error);
        sendStreamEvent({
          type: "error",
          error: "cohere_stream_failed",
          details: String(error?.message || error).slice(0, 240)
        });
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }

      if (!streamedText.trim() || !messageEnded) {
        sendStreamEvent({
          type: "error",
          error: "empty_ai_response",
          details: "Cohere returned an empty or incomplete response."
        });
      } else {
        console.log("[AUTUMN AI] Cohere stream completed:", cohere.name);
        sendStreamEvent({
          type: "done",
          text: streamedText,
          model: assistantId,
          model_id: cohere.model,
          assistant: assistantId,
          model_label: "Autumn AP · Cohere",
          provider: "cohere"
        });
      }
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }

    if (gemini) {
      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        console.error("[AUTUMN AI] Gemini API key is missing");
        return sendJSON(res, 503, { error: "gemini_not_configured" }, FRONTEND_ORIGIN);
      }
      if (messages.some(message => typeof message.content !== "string")) {
        return sendJSON(res, 400, { error: "gemini_text_messages_only" }, FRONTEND_ORIGIN);
      }

      const input = messages.map(message => ({
        type: message.role === "user" ? "user_input" : "model_output",
        content: [{ type: "text", text: message.content }]
      }));


      // Autumn AP streams Gemini. After 15 seconds without text, the user
      // is offered a backup; Gemini continues running unless it has failed.
      if (assistantId === "gemini-ap") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
          "Vary": "Origin",
          "X-Accel-Buffering": "no"
        });
        res.flushHeaders?.();

        const sendStreamEvent = event => {
          if (!res.destroyed && !res.writableEnded) {
            res.write("data: " + JSON.stringify(event) + "\n\n");
          }
        };
        const requestStartedAt = Date.now();
        let buffer = "";
        let streamedText = "";
        let completed = false;
        let switchOffered = false;
        let firstTextTimer;

        const offerSwitch = (reason, retryable = true) => {
          if (switchOffered) return;
          switchOffered = true;
          console.log("[AUTUMN AI] Offering Gemma backup:", reason);
          sendStreamEvent({
            type: "offer_switch",
            reason: String(reason || "Gemini is taking longer than expected.").slice(0, 240),
            retryable
          });
        };

        const processSSEBlock = block => {
          const data = block.split(/\r?\n/)
            .filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trim())
            .join("\n");
          if (!data || data === "[DONE]") return;
          let event;
          try { event = JSON.parse(data); } catch { return; }
          if (event.event_type === "step.delta" &&
              event.delta?.type === "text" &&
              typeof event.delta.text === "string") {
            if (!streamedText) clearTimeout(firstTextTimer);
            streamedText += event.delta.text;
            sendStreamEvent({ type: "delta", text: event.delta.text });
          } else if (event.event_type === "interaction.completed") {
            completed = event.interaction?.status === "completed";
          }
        };

        console.log("[AUTUMN AI] Request:", gemini.name, gemini.model);
        firstTextTimer = setTimeout(() => {
          if (!streamedText && !completed) {
            offerSwitch("Gemini has not started responding after 15 seconds.");
          }
        }, 15000);

        let upstream;
        try {
          upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
            method: "POST",
            headers: {
              "x-goog-api-key": geminiKey,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              model: gemini.model,
              system_instruction: gemini.system,
              input,
              store: false,
              stream: true,
              generation_config: {
                max_output_tokens: 1200,
                thinking_level: "low"
              }
            }),
            signal: AbortSignal.timeout(90000)
          });
        } catch (error) {
          clearTimeout(firstTextTimer);
          offerSwitch(error?.name === "TimeoutError"
            ? "Gemini timed out before responding."
            : (error?.message || "Gemini request failed."), false);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }

        if (!upstream.ok) {
          clearTimeout(firstTextTimer);
          const failure = await upstream.json().catch(() => ({}));
          const providerMessage = failure?.error?.message || failure?.message || "Gemini API request failed";
          offerSwitch(`Gemini HTTP ${upstream.status}: ${String(providerMessage).slice(0, 180)}`, false);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        if (!upstream.body) {
          clearTimeout(firstTextTimer);
          offerSwitch("Gemini did not provide a response stream.", false);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() || "";
            for (const block of blocks) processSSEBlock(block);
            if (res.destroyed) {
              clearTimeout(firstTextTimer);
              await reader.cancel().catch(() => {});
              return;
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) processSSEBlock(buffer);
        } catch (streamError) {
          clearTimeout(firstTextTimer);
          console.error("[AUTUMN AI] Gemini stream failed:", streamError?.message || streamError);
          offerSwitch(streamError?.message || "Gemini's response stream failed.", false);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }

        clearTimeout(firstTextTimer);
        if (!streamedText.trim() || !completed) {
          offerSwitch("Gemini returned an empty or incomplete response.", false);
        } else {
          console.log("[AUTUMN AI] Gemini stream completed in", Date.now() - requestStartedAt, "ms");
          sendStreamEvent({
            type: "done",
            text: streamedText,
            model: assistantId,
            model_id: gemini.model,
            assistant: assistantId,
            model_label: "Autumn AP",
            provider: "google"
          });
        }
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }

      const upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "x-goog-api-key": geminiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: gemini.model,
          system_instruction: gemini.system,
          input,
          store: false,
          stream: false,
          generation_config: {
            max_output_tokens: 1200,
            thinking_level: "low"
          }
        }),
        signal: AbortSignal.timeout(90000)
      });

      const result = await upstream.json().catch(() => ({}));
      if (!upstream.ok || result?.status === "failed") {
        const providerMessage = result?.error?.message ||
          (Array.isArray(result?.errors) ? result.errors.map(item => item?.message || item?.code).filter(Boolean).join("; ") : "") ||
          result?.message || JSON.stringify(result).slice(0, 300) || "Gemini API request failed";
        console.error("[AUTUMN AI] Gemini HTTP status:", upstream.status);
        console.error("[AUTUMN AI] Gemini error:", String(providerMessage).slice(0, 500));
        return sendJSON(res, 502, {
          error: "gemini_provider_error",
          provider_status: upstream.status,
          details: String(providerMessage).slice(0, 400)
        }, FRONTEND_ORIGIN);
      }

      // Raw Interactions REST responses expose model output in steps[].content[].
      const stepText = Array.isArray(result?.steps)
        ? result.steps
            .filter(step => step?.type === "model_output")
            .flatMap(step => Array.isArray(step?.content) ? step.content : [])
            .filter(part => part?.type === "text" && typeof part.text === "string")
            .map(part => part.text)
            .join("\n")
        : "";
      const legacyText = Array.isArray(result?.output)
        ? result.output.flatMap(step => Array.isArray(step?.content) ? step.content : [])
            .filter(part => part?.type === "text" && typeof part.text === "string")
            .map(part => part.text).join("\n")
        : "";
      const answer = result?.output_text || stepText || legacyText;

      if (typeof answer !== "string" || !answer.trim()) {
        const responseStatus = result?.status || "unknown";
        const responseErrors = Array.isArray(result?.errors)
          ? result.errors.map(item => item?.message || item?.code).filter(Boolean).join("; ")
          : (result?.error?.message || result?.message || "No text was present in the completed interaction.");
        console.error("[AUTUMN AI] Gemini returned no text. Status:", responseStatus);
        console.error("[AUTUMN AI] Gemini response shape:", JSON.stringify({
          status: result?.status,
          keys: Object.keys(result || {}),
          stepTypes: Array.isArray(result?.steps) ? result.steps.map(step => step?.type) : []
        }).slice(0, 1000));
        return sendJSON(res, 502, {
          error: "empty_ai_response",
          details: String(responseErrors).slice(0, 240),
          interaction_status: responseStatus
        }, FRONTEND_ORIGIN);
      }

      console.log("[AUTUMN AI] Response completed:", gemini.name);
      return sendJSON(res, 200, {
        text: answer,
        model: assistantId,
        model_id: gemini.model,
        assistant: assistantId,
        provider: "google"
      }, FRONTEND_ORIGIN);
    }


    if (assistantId === "coder") {
      console.log("[AUTUMN AI] Request:", assistant.name, "baidu/ernie-5.5-flash-preview:free");
      const answer = await requestOpenRouterCompletion(
        "baidu/ernie-5.5-flash-preview:free",
        assistant.system,
        messages
      );
      console.log("[AUTUMN AI] Response completed:", assistant.name, "via OpenRouter");
      return sendJSON(res, 200, {
        text: answer,
        model: assistantId,
        model_id: "baidu/ernie-5.5-flash-preview:free",
        assistant: assistantId,
        provider: "openrouter"
      }, FRONTEND_ORIGIN);
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !apiToken) {
      console.error("[AUTUMN AI] Cloudflare account ID or API token is missing");
      return sendJSON(res, 503, { error: "ai_not_configured" }, FRONTEND_ORIGIN);
    }

    console.log("[AUTUMN AI] Request:", assistant.name, assistant.model);
    const upstream = await fetch(
      CLOUDFLARE_AI_URL + "/" + encodeURIComponent(accountId) + "/ai/run/" + assistant.model,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages: [{ role: "system", content: assistant.system }, ...messages],
          max_tokens: 1200
        }),
        signal: AbortSignal.timeout(90000)
      }
    );

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok || result?.success === false) {
      const providerMessage = Array.isArray(result?.errors)
        ? result.errors.map(item => item.message).filter(Boolean).join("; ").slice(0, 300)
        : "Cloudflare Workers AI request failed";
      console.error("[AUTUMN AI] Cloudflare HTTP status:", upstream.status);
      console.error("[AUTUMN AI] Cloudflare error:", providerMessage);
      return sendJSON(res, 502, { error: "ai_provider_error", provider_status: upstream.status }, FRONTEND_ORIGIN);
    }

    const answer = result?.result?.response || result?.result?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      console.error("[AUTUMN AI] Cloudflare returned no message content");
      return sendJSON(res, 502, { error: "empty_ai_response" }, FRONTEND_ORIGIN);
    }

    console.log("[AUTUMN AI] Response completed:", assistant.name);
    return sendJSON(res, 200, {
      text: answer,
      model: assistantId,
      model_id: assistant.model,
      assistant: assistantId
    }, FRONTEND_ORIGIN);
  } catch (error) {
    console.error("[AUTUMN AI] Request failed:", error?.message || error);
    return sendJSON(res, error.statusCode || 502, {
      error: error.statusCode ? error.message : "ai_request_failed"
    }, FRONTEND_ORIGIN);
  }
}


async function handleAIDiagnostic(req, res) {
  if (req.headers.origin !== FRONTEND_ORIGIN) {
    return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
  }

  // Autumn can use several independent AI providers. Do not report the whole
  // AI gateway offline just because Cloudflare Workers AI is not configured.
  const providers = {
    cloudflare: Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN),
    cohere: Boolean(process.env.COHERE_API_KEY),
    gemini: Boolean(process.env.GEMINI_API_KEY),
    openrouter: Boolean(process.env.OPENROUTER_API_KEY)
  };
  const configured = Object.values(providers).some(Boolean);

  return sendJSON(res, 200, {
    ok: configured,
    gateway_status: configured ? 200 : null,
    diagnostic_error: configured ? null : "no_ai_provider_credentials_configured",
    provider: "autumn-ai-gateway",
    providers
  }, FRONTEND_ORIGIN);
}

// Server announcements are delivered to connected Autumn pages with a lightweight SSE stream.
const announcementClients = new Set();
function broadcastAnnouncement(title, message) {
  const payload = "data: " + JSON.stringify({ title, message, at: Date.now() }) + "\n\n";
  for (const client of announcementClients) {
    if (client.destroyed || client.writableEnded) announcementClients.delete(client);
    else client.write(payload);
  }
  console.log("[AUTUMN NOTIFY] Sent:", title);
}

// HTTP server
const server = http.createServer(async (req, res) => {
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

  // Server-wide announcement stream. Only the Autumn frontend origin may subscribe.
  if (url.pathname === "/announcements" && req.method === "GET") {
    if (origin !== FRONTEND_ORIGIN) return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Vary": "Origin"
    });
    res.write(": autumn announcements connected\n\n");
    announcementClients.add(res);
    res.on("close", () => announcementClients.delete(res));
    return;
  }

  // Kahoot controller routes. Only the Autumn Pages origin may use them.
  if (url.pathname.startsWith("/kahoot/") && req.method === "OPTIONS") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
    }
    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    });
    return res.end();
  }

  if (url.pathname.startsWith("/kahoot/") && origin !== FRONTEND_ORIGIN) {
    return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
  }

  if (url.pathname === "/kahoot/config" && req.method === "GET") {
    return sendJSON(res, 200, { maxClients: MAX_CLIENTS }, FRONTEND_ORIGIN);
  }

  if (url.pathname === "/kahoot/status" && req.method === "GET") {
    return sendJSON(res, 200, autumnKahoot.getStatus(), FRONTEND_ORIGIN);
  }

  if (url.pathname === "/kahoot/join" && req.method === "POST") {
    const ip = req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const lastAttempt = kahootJoinAttempts.get(ip) || 0;
    if (now - lastAttempt < 15_000) {
      return sendJSON(res, 429, { error: "Please wait before trying another join." }, FRONTEND_ORIGIN);
    }
    kahootJoinAttempts.set(ip, now);
    if (kahootJoinAttempts.size > 2000) {
      for (const [key, timestamp] of kahootJoinAttempts) {
        if (now - timestamp > 60_000) kahootJoinAttempts.delete(key);
      }
    }

    try {
      const payload = await readAIRequest(req, 2048);
      const status = await autumnKahoot.join({
        pin: payload?.pin,
        nickname: payload?.nickname,
        count: payload?.count
      });
      return sendJSON(res, 200, status, FRONTEND_ORIGIN);
    } catch (error) {
      const message = String(error?.message || error || "Kahoot join failed.").slice(0, 240);
      const conflict = /already active|already connected/i.test(message);
      return sendJSON(res, conflict ? 409 : 400, {
        error: message,
        status: autumnKahoot.getStatus()
      }, FRONTEND_ORIGIN);
    }
  }

  if (url.pathname === "/kahoot/leave" && req.method === "POST") {
    return sendJSON(res, 200, autumnKahoot.leave(), FRONTEND_ORIGIN);
  }

  // Chat routes are isolated from Wisp and AI request handling.
  if (url.pathname.startsWith("/chat/")) {
    void chatService.handle(req, res, url);
    return;
  }

  // Minimal health route: no Wisp work, API calls, or rate limiting.
  if (
    (url.pathname === "/health" || url.pathname === "/health/") &&
    (req.method === "GET" || req.method === "HEAD")
  ) {
    const memory = process.memoryUsage();
    const body = JSON.stringify({
      status: "online",
      service: "autumn-wisp",
      port: PORT,
      uptime_seconds: Math.round(process.uptime()),
      memory_mb: {
        rss: Math.round(memory.rss / 1048576),
        heap_used: Math.round(memory.heapUsed / 1048576),
        external: Math.round(memory.external / 1048576)
      },
      event_loop_delay_ms: Number.isFinite(eventLoopDelay.mean)
        ? Number((eventLoopDelay.mean / 1e6).toFixed(1))
        : 0,
      ai_configured: Boolean((process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN) || process.env.GEMINI_API_KEY || process.env.COHERE_API_KEY || process.env.OPENROUTER_API_KEY),
      cohere_configured: Boolean(process.env.COHERE_API_KEY),
      gemini_configured: Boolean(process.env.GEMINI_API_KEY),
      openrouter_configured: Boolean(process.env.OPENROUTER_API_KEY)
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

  // Session activity heartbeat: extend the current Wisp session lease.
  // The client only sends this while there has been activity within 10 minutes.
  // text/plain keeps this tiny POST a CORS simple request (no preflight needed).
  if (url.pathname === "/ticket/heartbeat" && req.method === "POST") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, { error: "origin_not_allowed" }, FRONTEND_ORIGIN);
    }

    const ip = req.socket.remoteAddress || "unknown";
    if (!allowRequest(ip, "ticket-heartbeat")) {
      return sendJSON(res, 429, { error: "rate_limit_exceeded" }, FRONTEND_ORIGIN);
    }

    let body = "";
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 2048) {
        tooLarge = true;
        req.destroy();
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      let payload;
      try { payload = JSON.parse(body); } catch {
        return sendJSON(res, 400, { error: "invalid_json" }, FRONTEND_ORIGIN);
      }
      const ticket = typeof payload?.ticket === "string" ? payload.ticket : "";
      if (!/^[a-f0-9]{64}$/.test(ticket)) {
        return sendJSON(res, 400, { error: "invalid_ticket" }, FRONTEND_ORIGIN);
      }

      const now = Date.now();
      const activityAt = Number(payload?.activity_at);
      const ticketData = tickets.get(ticket);
      const usedTicket = usedTickets.get(ticket);
      const entry = ticketData || usedTicket;
      if (!entry || entry.ip !== ip || entry.expires <= now) {
        return sendJSON(res, 401, { error: "ticket_not_active" }, FRONTEND_ORIGIN);
      }
      if (!Number.isFinite(activityAt) || activityAt > now + 5000 ||
          now - activityAt >= TICKET_LIFETIME) {
        return sendJSON(res, 401, { error: "session_inactive" }, FRONTEND_ORIGIN);
      }

      // Lease expiry is anchored to actual reported activity, not heartbeat
      // receipt time, so a heartbeat cannot add another 10 minutes of idle time.
      entry.expires = activityAt + TICKET_LIFETIME;
      if (entry.expires <= now) {
        return sendJSON(res, 401, { error: "session_inactive" }, FRONTEND_ORIGIN);
      }
      console.log("[AUTUMN WISP] Session activity; lease refreshed:", ticket.slice(0, 8));
      return sendJSON(res, 200, {
        ok: true,
        expires_in: TICKET_LIFETIME / 1000
      }, FRONTEND_ORIGIN);
    });
    req.on("error", () => {
      if (!res.headersSent && !res.destroyed) {
        sendJSON(res, 400, { error: "invalid_request" }, FRONTEND_ORIGIN);
      }
    });
    return;
  }

  // Issue one-time Wisp ticket
  if (url.pathname === "/ticket" && req.method === "POST") {
    if (origin !== FRONTEND_ORIGIN) {
      return sendJSON(res, 403, {
        error: "origin_not_allowed"
      }, FRONTEND_ORIGIN);
    }

    const ip = req.socket.remoteAddress || "unknown";

    if (!allowRequest(ip, "ticket")) {
      return sendJSON(res, 429, {
        error: "rate_limit_exceeded"
      }, FRONTEND_ORIGIN);
    }

    cleanTickets();

    const ticket = randomBytes(32).toString("hex");

    const issuedAt = Date.now();
    tickets.set(ticket, {
      issuedAt,
      expires: issuedAt + TICKET_LIFETIME,
      ip
    });

    console.log(
      "[AUTUMN WISP] Temporary ticket issued:",
      ticket.slice(0, 8),
      "lifetime=" + TICKET_LIFETIME / 1000 + "s",
      "active=" + tickets.size
    );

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

const chatService = createChatService(server, FRONTEND_ORIGIN);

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

  if (parsed.pathname === "/chat/ws") return;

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
  const usedTicket = ticket ? usedTickets.get(ticket) : null;
  const ticketId = ticket ? ticket.slice(0, 8) : "missing";
  const clientIp = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let reconnect = false;

  // libcurl-transport may retry its WebSocket after a temporary disconnect.
  // Its configured Wisp URL is fixed for the lifetime of the controller, so
  // those retries reuse the original session ticket. Permit reconnects from
  // the same client IP for as long as the 10-minute activity lease is renewed.
  if (
    !ticketData &&
    usedTicket &&
    usedTicket.expires > now &&
    usedTicket.ip === clientIp
  ) {
    usedTicket.reconnects++;
    reconnect = true;
  }

  if ((!ticketData || ticketData.expires <= now) && !reconnect) {
    if (ticketData && ticketData.expires <= now) {
      tickets.delete(ticket);
      expiredTickets.set(ticket, now + 300_000);
    }

    const reason = !ticket
      ? "missing"
      : expiredTickets.has(ticket)
        ? "expired"
        : usedTicket
          ? "already-used"
          : "unknown-or-not-issued";

    console.log(
      "[AUTUMN WS] Rejected:",
      reason,
      "ticket=" + ticketId,
      "active=" + tickets.size
    );
    socket.destroy();
    return;
  }

  if (ticketData && ticketData.expires > now) {
    tickets.delete(ticket);
    usedTickets.set(ticket, {
      expires: ticketData.expires,
      ip: clientIp,
      reconnects: 0
    });
    console.log(
      "[AUTUMN WS] Ticket accepted:",
      ticketId,
      "age=" + (now - ticketData.issuedAt) + "ms"
    );
  } else {
    console.log(
      "[AUTUMN WS] Reconnect accepted:",
      ticketId,
      "attempt=" + usedTicket.reconnects
    );
  }

  // Do not forward the ticket in the Wisp request URL.
  req.url = parsed.pathname;

  console.log("[AUTUMN WS] Ticket accepted; routing to Wisp");

  try {
    wisp.routeRequest(req, socket, head, { ping_interval: 15 });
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

// Wispbyte console command: /notify <heading> <message>
// Quote a multi-word heading, e.g. /notify "Testing update" The server is restarting.
if (process.stdin && !process.stdin.destroyed) {
  const consoleInput = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  console.log("[AUTUMN NOTIFY] Console command listener ready.");
  consoleInput.on("line", line => {
    const input = line.trim();
    if (!input.startsWith("/notify")) return;
    const args = input.slice(7).trim();
    let title = "", message = "";
    const quoted = args.match(/^"([^"]+)"\s+([\s\S]+)$/);
    if (quoted) [, title, message] = quoted;
    else {
      const split = args.match(/^(\S+)\s+([\s\S]+)$/);
      if (split) [, title, message] = split;
    }
    title = String(title || "").trim().slice(0, 100);
    message = String(message || "").trim().slice(0, 500);
    if (!title || !message) {
      console.log('Usage: /notify <heading> <message>  |  /notify "multi-word heading" <message>');
      return;
    }
    broadcastAnnouncement(title, message);
  });
}

server.listen(PORT, "0.0.0.0", () => {
  console.log("--------------------------------");
  console.log("AUTUMN WISP BACKEND ONLINE");
  console.log("Listening on 0.0.0.0:" + PORT);
  console.log("Frontend:", FRONTEND_ORIGIN);
  console.log("Health: /health");
  console.log("AI endpoint: /ai/chat");
  console.log("Ticket lifetime:", TICKET_LIFETIME / 1000, "seconds");
  console.log(
    "Cloudflare Workers AI:",
    process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN ? "CONFIGURED" : "MISSING"
  );
  console.log("Cohere API:", process.env.COHERE_API_KEY ? "CONFIGURED" : "MISSING");
  console.log("Google Gemini API:", process.env.GEMINI_API_KEY ? "CONFIGURED" : "MISSING");
  console.log("OpenRouter API:", process.env.OPENROUTER_API_KEY ? "CONFIGURED" : "MISSING");
  console.log("--------------------------------");
});
