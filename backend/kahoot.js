import { EventEmitter } from "node:events";
import Kahoot from "kahoot.js-latest";

const PIN_PATTERN = /^\d{5,10}$/;
const MAX_NICKNAME_LENGTH = 80;
const DEFAULT_MAX_CLIENTS = 3;
const REQUESTED_MAX_CLIENTS = Number.parseInt(process.env.KAHOOT_MAX_CLIENTS ?? String(DEFAULT_MAX_CLIENTS), 10);
// Keep a hard safety ceiling so a misconfigured environment value cannot create an unbounded join burst.
export const MAX_CLIENTS = Number.isFinite(REQUESTED_MAX_CLIENTS)
  ? Math.max(1, Math.min(REQUESTED_MAX_CLIENTS, 10))
  : DEFAULT_MAX_CLIENTS;

/**
 * Owns explicitly requested Kahoot clients up to KAHOOT_MAX_CLIENTS (default 3, capped at 10).
 * No retry loop, bulk-join endpoint, or answer automation is provided.
 */
export class AutumnKahootController extends EventEmitter {
  constructor() {
    super();
    this.clients = [];
    this.state = "disconnected";
    this.nickname = null;
    this.pin = null;
    this.lastError = null;
    this.joinPromise = null;
    this.leaveTimer = null;
  }

  getStatus() {
    const active = this.clients.filter(entry => entry.state !== "disconnected");
    const connected = this.clients.filter(entry => entry.state === "joined").length;
    return {
      state: this.state,
      connected: connected > 0,
      connectedCount: connected,
      requestedCount: this.clients.length,
      clients: this.clients.map(entry => ({
        nickname: entry.nickname,
        state: entry.state
      })),
      nickname: this.nickname,
      pin: this.pin ? this.pin.replace(/\d(?=\d{2})/g, "•") : null,
      error: this.lastError
    };
  }

  publish() {
    const active = this.clients.filter(entry => entry.state !== "disconnected");
    const connected = this.clients.filter(entry => entry.state === "joined").length;
    if (!active.length) this.state = "disconnected";
    else if (active.some(entry => entry.state === "connecting")) this.state = "connecting";
    else if (active.some(entry => entry.state === "disconnecting")) this.state = "disconnecting";
    else if (connected) this.state = "joined";
    else this.state = "connecting";
    this.emit("status", this.getStatus());
  }

  async join({ pin, nickname, count = 1 } = {}) {
    const cleanPin = String(pin ?? "").trim();
    const baseNickname = String(nickname ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    const clientCount = Number(count);

    if (!PIN_PATTERN.test(cleanPin)) throw new Error("Enter a valid numeric Kahoot game PIN.");
    if (!baseNickname || baseNickname.length > MAX_NICKNAME_LENGTH) {
      throw new Error("Nickname must contain 1–20 characters.");
    }
    if (!Number.isInteger(clientCount) || clientCount < 1 || clientCount > MAX_CLIENTS) {
      throw new Error(`Choose between 1 and ${MAX_CLIENTS} clients.`);
    }
    if (this.joinPromise || this.clients.some(entry => entry.state !== "disconnected")) {
      throw new Error("Kahoot clients are already active. Leave them before joining another game.");
    }

    const primaryNickname = clientCount > 1 ? baseNickname.slice(0, MAX_NICKNAME_LENGTH - 2) : baseNickname;
    const nicknames = Array.from({ length: clientCount }, (_, index) =>
      index === 0 ? primaryNickname : (primaryNickname + " " + (index + 1))
    );
    this.pin = cleanPin;
    this.nickname = primaryNickname;
    this.lastError = null;
    this.clients = nicknames.map(name => ({
      nickname: name,
      state: "connecting",
      client: new Kahoot({ modules: { answer: false } })
    }));
    this.publish();

    this.joinPromise = (async () => {
      try {
        // Register listeners first, then start the configured batch together.
        const joins = this.clients.map(async entry => {
          const client = entry.client;
          client.on("Disconnect", reason => {
            entry.state = "disconnected";
            if (reason) this.lastError = String(reason).slice(0, 180);
            this.publish();
          });
          client.on("Joined", () => {
            entry.state = "joined";
            this.publish();
          });
          client.on("NameAccept", () => this.emit("nameAccepted", this.getStatus()));

          await client.join(cleanPin, entry.nickname, false);
          if (entry.state !== "disconnected") entry.state = "joined";
          this.publish();
        });
        await Promise.all(joins);
        return this.getStatus();
      } catch (error) {
        this.lastError = String(error?.description || error?.message || error || "Kahoot join failed.").slice(0, 240);
        for (const entry of this.clients) {
          try { if (entry.state !== "disconnected") entry.client.leave(); } catch {}
          entry.state = "disconnected";
        }
        this.publish();
        throw new Error(this.lastError);
      } finally {
        this.joinPromise = null;
      }
    })();

    return this.joinPromise;
  }

  leave() {
    this.clearLeaveTimer();
    const active = this.clients.filter(entry => entry.state !== "disconnected");
    if (!active.length) {
      this.clients = [];
      this.pin = null;
      this.nickname = null;
      this.state = "disconnected";
      this.publish();
      return this.getStatus();
    }

    for (const entry of active) {
      entry.state = "disconnecting";
      try { entry.client.leave(); }
      catch (error) { this.lastError = String(error?.message || error).slice(0, 180); }
    }
    this.publish();

    this.leaveTimer = setTimeout(() => {
      this.clients = [];
      this.pin = null;
      this.nickname = null;
      this.state = "disconnected";
      this.publish();
    }, 1800);
    this.leaveTimer.unref?.();
    return this.getStatus();
  }

  clearLeaveTimer() {
    if (this.leaveTimer) clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
  }
}

export const autumnKahoot = new AutumnKahootController();
