import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { WebSocketServer, WebSocket } from "ws";

const scrypt = promisify(scryptCallback);
const CHANNELS = new Set(["general", "off-topic"]);
const SESSION_DAYS = 30;
const MAX_MESSAGE = 1200;
const ONLINE_TIMEOUT = 75_000;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function json(res, status, data, origin) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin"
  });
  res.end(body);
}
function getRows(payload) {
  return payload?.result?.[0]?.results || payload?.result?.results || [];
}

export function createChatService(server, frontendOrigin) {
  const accountId = () => process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = () => process.env.CLOUDFLARE_D1_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
  const databaseId = () => process.env.AUTUMN_D1_DATABASE_ID;
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const socketTickets = new Map();
  const socketsByUser = new Map();
  const lastSeen = new Map();
  const lastMessageAt = new Map();

  async function query(sql, params = []) {
    if (!accountId() || !apiToken() || !databaseId()) {
      throw new Error("chat_database_not_configured");
    }
    const response = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId()) +
      "/d1/database/" + encodeURIComponent(databaseId()) + "/query",
      {
        method: "POST",
        headers: { "Authorization": "Bearer " + apiToken(), "Content-Type": "application/json" },
        body: JSON.stringify({ sql, params: params.map(value => value === null ? null : String(value)) }),
        signal: AbortSignal.timeout(12000)
      }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      const detail = Array.isArray(data.errors) ? data.errors.map(item => item.message).join("; ") : "Unknown D1 error";
      console.error("[AUTUMN CHAT] D1 query failed:", response.status, detail);
      throw new Error("chat_database_error");
    }
    return getRows(data);
  }

  let moderationSchemaReady = null;
  async function ensureModerationSchema() {
    if (!moderationSchemaReady) {
      moderationSchemaReady = (async () => {
        const columns = await query("PRAGMA table_info(users)");
        if (!columns.some(column => column.name === "role")) {
          await query("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','admin'))");
        }
        await query(`CREATE TABLE IF NOT EXISTS user_timeouts (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL,
          reason TEXT,
          moderator_id INTEGER NOT NULL REFERENCES users(id),
          created_at INTEGER NOT NULL
        )`);
        await query("CREATE INDEX IF NOT EXISTS user_timeouts_expiry_idx ON user_timeouts(expires_at)");
        let userColumns = await query("PRAGMA table_info(users)");
        if (!userColumns.some(column => column.name === "avatar_media_id")) await query("ALTER TABLE users ADD COLUMN avatar_media_id INTEGER");
        userColumns = await query("PRAGMA table_info(users)");
        if (!userColumns.some(column => column.name === "banned_at")) await query("ALTER TABLE users ADD COLUMN banned_at INTEGER");
        userColumns = await query("PRAGMA table_info(users)");
        if (!userColumns.some(column => column.name === "ban_reason")) await query("ALTER TABLE users ADD COLUMN ban_reason TEXT");
        let messageColumns = await query("PRAGMA table_info(messages)");
        if (!messageColumns.some(column => column.name === "media_id")) await query("ALTER TABLE messages ADD COLUMN media_id INTEGER");
        messageColumns = await query("PRAGMA table_info(messages)");
        if (!messageColumns.some(column => column.name === "gif_url")) await query("ALTER TABLE messages ADD COLUMN gif_url TEXT");
        if (!messageColumns.some(column => column.name === "gif_provider")) await query("ALTER TABLE messages ADD COLUMN gif_provider TEXT");
        await query(`CREATE TABLE IF NOT EXISTS chat_media (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          mime TEXT NOT NULL,
          data TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'message' CHECK(kind IN ('message','avatar')),
          created_at INTEGER NOT NULL
        )`);
        await query("CREATE INDEX IF NOT EXISTS chat_media_owner_idx ON chat_media(owner_id)");
        await query("UPDATE users SET role='admin' WHERE username='ebert_autumndev' COLLATE NOCASE");
      })().catch(error => {
        moderationSchemaReady = null;
        throw error;
      });
    }
    return moderationSchemaReady;
  }

  async function userForToken(token) {
    if (!token || token.length > 200) return null;
    const rows = await query(
      "SELECT u.id, u.username, CASE WHEN lower(u.username)='ebert_autumndev' THEN 'owner' ELSE u.role END AS role, u.avatar_media_id AS avatarMediaId FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.banned_at IS NULL",
      [hash(token), Date.now()]
    );
    return rows[0] || null;
  }

  async function auth(req) {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) return null;
    return userForToken(header.slice(7));
  }

  function issueSession(userId) {
    const token = randomBytes(32).toString("base64url");
    return query(
      "INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)",
      [hash(token), userId, Date.now() + SESSION_DAYS * 86400000, Date.now()]
    ).then(() => token);
  }

  async function sendMessage(sender, body) {
    const timeoutRows = await query("SELECT expires_at FROM user_timeouts WHERE user_id=? AND expires_at>?", [sender.id, Date.now()]);
    if (timeoutRows.length) throw new Error("user_timed_out");
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const mediaId = body.mediaId == null ? null : Number(body.mediaId);
    let gifUrl = null;
    let gifProvider = null;
    if (body.gifUrl != null) {
      try {
        const parsed = new URL(String(body.gifUrl));
        const allowedHosts = new Set(["media.giphy.com","media0.giphy.com","media1.giphy.com","media2.giphy.com","media3.giphy.com","media4.giphy.com","media5.giphy.com","media6.giphy.com","media7.giphy.com","media8.giphy.com","media9.giphy.com","i.giphy.com"]);
        if (parsed.protocol !== "https:" || !allowedHosts.has(parsed.hostname) || parsed.href.length > 2048) throw new Error();
        gifUrl = parsed.href;
        gifProvider = "giphy";
      } catch { throw new Error("invalid_gif_url"); }
    }
    if ((!content && !mediaId && !gifUrl) || content.length > MAX_MESSAGE ||
        (mediaId !== null && (!Number.isSafeInteger(mediaId) || mediaId < 1)) || (mediaId !== null && gifUrl)) throw new Error("invalid_message");
    if (mediaId !== null) {
      const owned = await query("SELECT id FROM chat_media WHERE id=? AND owner_id=? AND kind='message'", [mediaId, sender.id]);
      if (!owned.length) throw new Error("media_not_found");
    }
    const now = Date.now();
    const previous = lastMessageAt.get(sender.id) || 0;
    if (now - previous < 650) throw new Error("message_rate_limited");
    lastMessageAt.set(sender.id, now);
    let channel = null;
    let recipientId = null;
    if (body.channel) {
      if (!CHANNELS.has(body.channel)) throw new Error("invalid_channel");
      channel = body.channel;
    } else {
      recipientId = Number(body.recipientId);
      if (!Number.isSafeInteger(recipientId) || recipientId === sender.id) throw new Error("invalid_recipient");
      const friendship = await query(
        "SELECT id FROM friendships WHERE status='accepted' AND ((requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)) LIMIT 1",
        [sender.id, recipientId, recipientId, sender.id]
      );
      if (!friendship.length) throw new Error("not_friends");
    }
    const result = await query(
      "INSERT INTO messages (channel, sender_id, recipient_id, content, created_at, media_id, gif_url, gif_provider) VALUES (?,?,?,?,?,?,?,?) RETURNING id",
      [channel, sender.id, recipientId, content || " ", now, mediaId, gifUrl, gifProvider]
    );
    const message = {
      id: result?.[0]?.id || null,
      channel, senderId: sender.id, sender: sender.username, avatarMediaId: sender.avatarMediaId || null,
      recipientId, content, mediaId, gifUrl, gifProvider, createdAt: now
    };
    if (channel) broadcast({ type: "message", message });
    else {
      deliver(sender.id, { type: "message", message });
      deliver(recipientId, { type: "message", message });
    }
    return message;
  }

  function chatBroadcastProfile(userId, avatarMediaId) {
    deliver(userId, { type: "profile", userId, avatarMediaId });
    broadcast({ type: "profile", userId, avatarMediaId });
  }

  function deliver(userId, data) {
    const sockets = socketsByUser.get(userId);
    if (!sockets) return;
    const serialized = JSON.stringify(data);
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.send(serialized);
    }
  }
  function broadcast(data) {
    const serialized = JSON.stringify(data);
    for (const sockets of socketsByUser.values()) {
      for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(serialized);
    }
  }
  function publishPresence() {
    const now = Date.now();
    for (const [id, seen] of lastSeen) if (now - seen > ONLINE_TIMEOUT) lastSeen.delete(id);
    broadcast({ type: "presence", onlineCount: lastSeen.size });
  }

  wsServer.on("connection", (socket, request, user) => {
    if (!socketsByUser.has(user.id)) socketsByUser.set(user.id, new Set());
    socketsByUser.get(user.id).add(socket);
    lastSeen.set(user.id, Date.now());
    publishPresence();
    socket.send(JSON.stringify({ type: "ready", user: { id: user.id, username: user.username }, onlineCount: lastSeen.size }));
    socket.on("message", async raw => {
      try {
        const data = JSON.parse(raw.toString());
        if (data.type === "ping") {
          lastSeen.set(user.id, Date.now());
          socket.send(JSON.stringify({ type: "pong", onlineCount: lastSeen.size }));
        } else if (data.type === "message") {
          const message = await sendMessage(user, data);
          socket.send(JSON.stringify({ type: "sent", message }));
        }
      } catch (error) {
        socket.send(JSON.stringify({ type: "error", error: error.message || "message_failed" }));
      }
    });
    socket.on("close", () => {
      const set = socketsByUser.get(user.id);
      set?.delete(socket);
      if (!set?.size) {
        socketsByUser.delete(user.id);
        lastSeen.delete(user.id);
      }
      publishPresence();
    });
  });

  server.on("upgrade", async (req, socket, head) => {
    let url;
    try { url = new URL(req.url || "/", "http://localhost"); }
    catch { return; }
    if (url.pathname !== "/chat/ws") return;
    if (req.headers.origin !== frontendOrigin) {
      socket.destroy();
      return;
    }
    const ticket = url.searchParams.get("ticket");
    const user = ticket ? socketTickets.get(ticket) : null;
    if (ticket) socketTickets.delete(ticket);
    if (!user || user.expiresAt < Date.now()) {
      socket.destroy();
      return;
    }
    wsServer.handleUpgrade(req, socket, head, ws => wsServer.emit("connection", ws, req, user));
  });

  async function handle(req, res, url) {
    if (!url.pathname.startsWith("/chat/")) return false;
    const origin = req.headers.origin;
    if (origin !== frontendOrigin) {
      json(res, 403, { error: "origin_not_allowed" }, frontendOrigin);
      return true;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": frontendOrigin,
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin"
      });
      res.end();
      return true;
    }
    try {
      if (!databaseId() || !apiToken() || !accountId()) {
        json(res, 503, { error: "chat_database_not_configured" }, frontendOrigin);
        return true;
      }
      await ensureModerationSchema();
      const path = url.pathname;
      if (path === "/chat/register" && req.method === "POST") {
        const body = await readBody(req);
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
          json(res, 400, { error: "username_format" }, frontendOrigin); return true;
        }
        if (password.length < 10 || password.length > 128) {
          json(res, 400, { error: "password_length" }, frontendOrigin); return true;
        }
        const salt = randomBytes(16).toString("hex");
        const derived = await scrypt(password, salt, 64);
        try {
          const result = await query(
            "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES (?,?,?,?) RETURNING id",
            [username, Buffer.from(derived).toString("hex"), salt, Date.now()]
          );
          const userId = result?.[0]?.id;
          if (!userId) throw new Error("account_create_failed");
          const token = await issueSession(userId);
          json(res, 201, { token, user: { id: userId, username, role: "member" } }, frontendOrigin);
        } catch (error) {
          if (error.message === "chat_database_error") throw error;
          json(res, 409, { error: "username_taken" }, frontendOrigin);
        }
        return true;
      }
      if (path === "/chat/login" && req.method === "POST") {
        const body = await readBody(req);
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        const rows = await query("SELECT id, username, role, banned_at AS bannedAt, avatar_media_id AS avatarMediaId, password_hash, password_salt FROM users WHERE username=? COLLATE NOCASE", [username]);
        const record = rows[0];
        if (!record || password.length > 128) {
          json(res, 401, { error: "invalid_credentials" }, frontendOrigin); return true;
        }
        if (record.bannedAt) {
          json(res, 403, { error: "account_banned" }, frontendOrigin); return true;
        }
        const derived = Buffer.from(await scrypt(password, record.password_salt, 64));
        const expected = Buffer.from(record.password_hash, "hex");
        if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) {
          json(res, 401, { error: "invalid_credentials" }, frontendOrigin); return true;
        }
        const token = await issueSession(record.id);
        json(res, 200, { token, user: { id: record.id, username: record.username, role: record.username.toLowerCase() === "ebert_autumndev" ? "owner" : (record.role || "member"), avatarMediaId: record.avatarMediaId || null } }, frontendOrigin);
        return true;
      }

      if (path === "/chat/count" && req.method === "GET") {
        json(res, 200, { onlineCount: lastSeen.size }, frontendOrigin); return true;
      }
      const user = await auth(req);
      if (!user) {
        json(res, 401, { error: "not_authenticated" }, frontendOrigin);
        return true;
      }
      if (path === "/chat/media" && req.method === "POST") {
        const body = await readBody(req, 1_100_000);
        const mime = String(body.mime || "").toLowerCase();
        const encoded = String(body.data || "");
        if (!new Set(["image/jpeg","image/png","image/webp","image/gif"]).has(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          json(res, 400, { error: "invalid_media" }, frontendOrigin); return true;
        }
        const bytes = Buffer.from(encoded, "base64");
        if (!bytes.length || bytes.length > 750 * 1024) { json(res, 413, { error: "media_too_large" }, frontendOrigin); return true; }
        const result = await query("INSERT INTO chat_media (owner_id,mime,data,kind,created_at) VALUES (?,?,?,?,?) RETURNING id",
          [user.id,mime,bytes.toString("base64"),"message",Date.now()]);
        json(res,201,{mediaId:result?.[0]?.id},frontendOrigin); return true;
      }
      if (path === "/chat/avatar" && req.method === "POST") {
        const body = await readBody(req, 1_100_000);
        const mime = String(body.mime || "").toLowerCase();
        const encoded = String(body.data || "");
        if (!new Set(["image/jpeg","image/png","image/webp"]).has(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          json(res,400,{error:"invalid_media"},frontendOrigin); return true;
        }
        const bytes = Buffer.from(encoded,"base64");
        if (!bytes.length || bytes.length > 500*1024) { json(res,413,{error:"media_too_large"},frontendOrigin); return true; }
        const result = await query("INSERT INTO chat_media (owner_id,mime,data,kind,created_at) VALUES (?,?,?,?,?) RETURNING id",
          [user.id,mime,bytes.toString("base64"),"avatar",Date.now()]);
        const mediaId=result?.[0]?.id;
        await query("UPDATE users SET avatar_media_id=? WHERE id=?",[mediaId,user.id]);
        chatBroadcastProfile(user.id,mediaId);
        json(res,200,{mediaId},frontendOrigin); return true;
      }
      if (path.startsWith("/chat/media/") && req.method === "GET") {
        const mediaId=Number(path.split("/").pop());
        if (!Number.isSafeInteger(mediaId)||mediaId<1) { json(res,404,{error:"media_not_found"},frontendOrigin); return true; }
        const rows=await query("SELECT id,owner_id,mime,data,kind FROM chat_media WHERE id=?",[mediaId]);
        const media=rows[0];
        if (!media) { json(res,404,{error:"media_not_found"},frontendOrigin); return true; }
        if (media.kind!=="avatar" && media.owner_id!==user.id) {
          const access=await query("SELECT id FROM messages WHERE media_id=? AND (channel IS NOT NULL OR sender_id=? OR recipient_id=?) LIMIT 1",[mediaId,user.id,user.id]);
          if (!access.length) { json(res,403,{error:"media_forbidden"},frontendOrigin); return true; }
        }
        json(res,200,{mime:media.mime,data:media.data},frontendOrigin); return true;
      }
      if (path === "/chat/gifs" && req.method === "GET") {
        const key=process.env.GIPHY_API_KEY;
        if (!key) { json(res,503,{error:"gif_search_not_configured"},frontendOrigin); return true; }
        const q=(url.searchParams.get("q")||"autumn").trim().slice(0,80);
        const endpoint=new URL("https://api.giphy.com/v1/gifs/search");
        endpoint.search=new URLSearchParams({q,api_key:key,limit:"16",rating:"pg"}).toString();
        const response=await fetch(endpoint,{signal:AbortSignal.timeout(12000)});
        if (!response.ok) throw new Error("gif_search_failed");
        const payload=await response.json();
        const gifs=(payload.data||[]).map(item=>({id:String(item.id),title:String(item.title||"GIF").slice(0,80),url:item.images?.downsized?.url||item.images?.original?.url||"",preview:item.images?.fixed_width_small?.url||item.images?.preview_gif?.url||item.images?.downsized?.url||""})).filter(item=>item.url&&item.preview);
        json(res,200,{gifs},frontendOrigin); return true;
      }
      if (path === "/chat/gifs/import" && req.method === "POST") {
        const body=await readBody(req,4096);
        let remote; try { remote=new URL(String(body.url||"")); } catch { remote=null; }
        if (!remote||remote.protocol!=="https:"||!(remote.hostname==="giphy.com"||remote.hostname.endsWith(".giphy.com"))) { json(res,400,{error:"invalid_gif_source"},frontendOrigin); return true; }
        const response=await fetch(remote,{signal:AbortSignal.timeout(12000),headers:{Accept:"image/gif"},redirect:"error"});
        if (!response.ok) throw new Error("gif_download_failed");
        if (Number(response.headers.get("content-length")||0)>750*1024) { json(res,413,{error:"media_too_large"},frontendOrigin); return true; }
        const reader=response.body.getReader(), chunks=[]; let size=0;
        while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>750*1024){await reader.cancel();json(res,413,{error:"media_too_large"},frontendOrigin);return true;}chunks.push(Buffer.from(value));}
        const bytes=Buffer.concat(chunks), mime=(response.headers.get("content-type")||"").split(";")[0].toLowerCase();
        if(mime!=="image/gif"||!bytes.length){json(res,400,{error:"invalid_gif"},frontendOrigin);return true;}
        const result=await query("INSERT INTO chat_media (owner_id,mime,data,kind,created_at) VALUES (?,?,?,?,?) RETURNING id",[user.id,mime,bytes.toString("base64"),"message",Date.now()]);
        json(res,201,{mediaId:result?.[0]?.id},frontendOrigin); return true;
      }
      if (path === "/chat/members" && req.method === "GET") {
        const rows=await query("SELECT id,username,CASE WHEN lower(username)='ebert_autumndev' THEN 'owner' ELSE role END AS role,avatar_media_id AS avatarMediaId FROM users WHERE banned_at IS NULL ORDER BY username COLLATE NOCASE LIMIT 200");
        const now=Date.now();
        const members=rows.map(member=>({...member,online:now-(lastSeen.get(member.id)||0)<ONLINE_TIMEOUT}));
        members.sort((a,b)=>Number(b.online)-Number(a.online)||a.username.localeCompare(b.username));
        json(res,200,{members},frontendOrigin); return true;
      }
      if (path === "/chat/logout" && req.method === "POST") {
        const token = (req.headers.authorization || "").slice(7);
        await query("DELETE FROM sessions WHERE token_hash=?", [hash(token)]);
        json(res, 200, { ok: true }, frontendOrigin); return true;
      }
      if (path === "/chat/me" && req.method === "GET") {
        const activeTimeout = await query("SELECT expires_at, reason FROM user_timeouts WHERE user_id=? AND expires_at>?", [user.id, Date.now()]);
        json(res, 200, { user, timeout: activeTimeout[0] || null }, frontendOrigin); return true;
      }
      if (path === "/chat/admin/timeout" && req.method === "POST") {
        if (!["admin", "owner"].includes(user.role)) {
          json(res, 403, { error: "admin_required" }, frontendOrigin); return true;
        }
        const body = await readBody(req);
        const targetName = String(body.username || "").trim();
        const durationMinutes = Number(body.durationMinutes);
        if (!/^[A-Za-z0-9_]{3,20}$/.test(targetName) ||
            !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 43200) {
          json(res, 400, { error: "invalid_timeout" }, frontendOrigin); return true;
        }
        const targets = await query("SELECT id, username, role FROM users WHERE username=? COLLATE NOCASE", [targetName]);
        const target = targets[0];
        if (!target) {
          json(res, 404, { error: "user_not_found" }, frontendOrigin); return true;
        }
        if (target.id === user.id || target.role === "admin" || target.username.toLowerCase() === "ebert_autumndev") {
          json(res, 403, { error: "cannot_timeout_admin" }, frontendOrigin); return true;
        }
        const now = Date.now();
        const expiresAt = now + durationMinutes * 60000;
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 200) : "";
        await query(
          "INSERT INTO user_timeouts (user_id,expires_at,reason,moderator_id,created_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET expires_at=excluded.expires_at,reason=excluded.reason,moderator_id=excluded.moderator_id,created_at=excluded.created_at",
          [target.id, expiresAt, reason || null, user.id, now]
        );
        deliver(target.id, { type: "timeout", expiresAt, reason: reason || null });
        json(res, 200, { ok: true, username: target.username, expiresAt }, frontendOrigin); return true;
      }
      if (path === "/chat/admin/ban" && req.method === "POST") {
        if (!["admin", "owner"].includes(user.role)) {
          json(res, 403, { error: "admin_required" }, frontendOrigin); return true;
        }
        const body = await readBody(req);
        const targetName = String(body.username || "").trim();
        if (!/^[A-Za-z0-9_]{3,20}$/.test(targetName)) {
          json(res, 400, { error: "invalid_username" }, frontendOrigin); return true;
        }
        const targets = await query("SELECT id, username, role FROM users WHERE username=? COLLATE NOCASE AND banned_at IS NULL", [targetName]);
        const target = targets[0];
        if (!target) { json(res, 404, { error: "user_not_found" }, frontendOrigin); return true; }
        if (target.id === user.id || target.role === "admin" || target.username.toLowerCase() === "ebert_autumndev") {
          json(res, 403, { error: "cannot_ban_owner_or_admin" }, frontendOrigin); return true;
        }
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 200) : "";
        const now = Date.now();
        await query("UPDATE users SET banned_at=?, ban_reason=? WHERE id=?", [now, reason || null, target.id]);
        await query("DELETE FROM sessions WHERE user_id=?", [target.id]);
        deliver(target.id, { type: "banned", reason: reason || null });
        const sockets = socketsByUser.get(target.id);
        if (sockets) for (const socket of sockets) socket.close(4003, "Account banned");
        socketsByUser.delete(target.id);
        lastSeen.delete(target.id);
        publishPresence();
        json(res, 200, { ok: true, username: target.username, bannedAt: now }, frontendOrigin); return true;
      }
      if (path === "/chat/socket-ticket" && req.method === "POST") {
        const ticket = randomBytes(24).toString("hex");
        socketTickets.set(ticket, { ...user, expiresAt: Date.now() + 30000 });
        json(res, 200, { ticket, expiresIn: 30 }, frontendOrigin); return true;
      }
      if (path === "/chat/presence" && req.method === "GET") {
        json(res, 200, { onlineCount: lastSeen.size }, frontendOrigin); return true;
      }
      if (path === "/chat/friends" && req.method === "GET") {
        const rows = await query(
          "SELECT f.id AS requestId, f.status, f.requester_id AS requesterId, f.addressee_id AS addresseeId, u.username AS otherUsername, u.id AS otherId FROM friendships f JOIN users u ON u.id=CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END WHERE f.requester_id=? OR f.addressee_id=? ORDER BY f.created_at DESC LIMIT 200",
          [user.id, user.id, user.id]
        );
        json(res, 200, { friends: rows }, frontendOrigin); return true;
      }
      if (path === "/chat/friends/request" && req.method === "POST") {
        const body = await readBody(req);
        const targetName = String(body.username || "").trim();
        const targets = await query("SELECT id FROM users WHERE username=? COLLATE NOCASE", [targetName]);
        const target = targets[0];
        if (!target || target.id === user.id) {
          json(res, 404, { error: "user_not_found" }, frontendOrigin); return true;
        }
        const existing = await query(
          "SELECT id,status FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)",
          [user.id, target.id, target.id, user.id]
        );
        if (existing.length) {
          if (existing[0].status !== "declined") {
            json(res, 409, { error: "friendship_exists" }, frontendOrigin); return true;
          }
          await query(
            "UPDATE friendships SET requester_id=?,addressee_id=?,status='pending',created_at=? WHERE id=?",
            [user.id, target.id, Date.now(), existing[0].id]
          );
          json(res, 201, { ok: true }, frontendOrigin); return true;
        }
        await query("INSERT INTO friendships (requester_id,addressee_id,status,created_at) VALUES (?,?,?,?)",
          [user.id, target.id, "pending", Date.now()]);
        json(res, 201, { ok: true }, frontendOrigin); return true;
      }
      if (path === "/chat/friends/respond" && req.method === "POST") {
        const body = await readBody(req);
        const requestId = Number(body.requestId);
        const accept = body.accept === true;
        const changed = await query(
          "UPDATE friendships SET status=? WHERE id=? AND addressee_id=? AND status='pending'",
          [accept ? "accepted" : "declined", requestId, user.id]
        );
        json(res, 200, { ok: true, changes: changed?.meta?.changes || 0 }, frontendOrigin); return true;
      }
      if (path === "/chat/messages" && req.method === "GET") {
        const channel = url.searchParams.get("channel");
        const friendId = Number(url.searchParams.get("friendId"));
        let rows;
        if (channel) {
          if (!CHANNELS.has(channel)) { json(res, 400, { error: "invalid_channel" }, frontendOrigin); return true; }
          rows = await query(
            "SELECT m.id,m.channel,m.sender_id AS senderId,u.username AS sender,u.avatar_media_id AS avatarMediaId,m.content,m.media_id AS mediaId,m.gif_url AS gifUrl,m.gif_provider AS gifProvider,m.created_at AS createdAt FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.channel=? ORDER BY m.id DESC LIMIT 80",
            [channel]
          );
        } else if (Number.isSafeInteger(friendId) && friendId > 0) {
          const friendship = await query(
            "SELECT id FROM friendships WHERE status='accepted' AND ((requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?))",
            [user.id, friendId, friendId, user.id]
          );
          if (!friendship.length) { json(res, 403, { error: "not_friends" }, frontendOrigin); return true; }
          rows = await query(
            "SELECT m.id,m.sender_id AS senderId,u.username AS sender,u.avatar_media_id AS avatarMediaId,m.recipient_id AS recipientId,m.content,m.media_id AS mediaId,m.gif_url AS gifUrl,m.gif_provider AS gifProvider,m.created_at AS createdAt FROM messages m JOIN users u ON u.id=m.sender_id WHERE (m.sender_id=? AND m.recipient_id=?) OR (m.sender_id=? AND m.recipient_id=?) ORDER BY m.id DESC LIMIT 80",
            [user.id, friendId, friendId, user.id]
          );
        } else {
          json(res, 400, { error: "missing_conversation" }, frontendOrigin); return true;
        }
        json(res, 200, { messages: rows.reverse() }, frontendOrigin); return true;
      }
      if (path === "/chat/messages" && req.method === "POST") {
        const body = await readBody(req);
        const message = await sendMessage(user, body);
        json(res, 201, { message }, frontendOrigin); return true;
      }
      json(res, 404, { error: "not_found" }, frontendOrigin);
      return true;
    } catch (error) {
      console.error("[AUTUMN CHAT] Request failed:", error.message || error);
      const status = error.message === "invalid_message" ? 400 : 500;
      json(res, status, { error: error.message || "chat_error" }, frontendOrigin);
      return true;
    }
  }

  return { handle };
}

async function readBody(req, maxBytes = 16_384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("request_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_json"); }
}
