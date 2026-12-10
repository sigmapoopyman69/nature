import { EventEmitter } from "node:events";
import Kahoot from "kahoot.js-latest";

const PIN_PATTERN = /^\d{5,10}$/;
const MAX_NICKNAME_LENGTH = 20;

/**
 * Owns exactly one Kahoot client for the Autumn backend process.
 * This module deliberately has no retry loop, bulk-join API, or answer handler.
 */
export class AutumnKahootController extends EventEmitter {
  constructor() {
    super();
    this.client = null;
    this.state = "disconnected";
    this.nickname = null;
    this.pin = null;
    this.lastError = null;
    this.joinPromise = null;
    this.leaveTimer = null;
  }

  getStatus() {
    return {
      state: this.state,
      connected: this.state === "joined",
      nickname: this.nickname,
      pin: this.pin ? this.pin.replace(/\d(?=\d{2})/g, "•") : null,
      error: this.lastError
    };
  }

  publish() {
    this.emit("status", this.getStatus());
  }

  async join({ pin, nickname } = {}) {
    const cleanPin = String(pin ?? "").trim();
    const cleanNickname = String(nickname ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();

    if (!PIN_PATTERN.test(cleanPin)) {
      throw new Error("Enter a valid numeric Kahoot game PIN.");
    }
    if (!cleanNickname || cleanNickname.length > MAX_NICKNAME_LENGTH) {
      throw new Error("Nickname must contain 1–20 characters.");
    }
    if (this.state !== "disconnected" || this.client) {
      throw new Error("A Kahoot client is already active. Leave it before joining another game.");
    }

    this.state = "connecting";
    this.nickname = cleanNickname;
    this.pin = cleanPin;
    this.lastError = null;

    // Disable the answer-related module; this controller only joins and leaves.
    const client = new Kahoot({ modules: { answer: false } });
    this.client = client;

    client.on("Disconnect", reason => {
      if (this.client !== client) return;
      this.clearLeaveTimer();
      this.client = null;
      this.state = "disconnected";
      this.nickname = null;
      this.pin = null;
      this.lastError = reason ? String(reason).slice(0, 180) : null;
      this.publish();
    });

    client.on("Joined", () => {
      if (this.client !== client) return;
      this.state = "joined";
      this.publish();
    });

    client.on("NameAccept", () => {
      if (this.client !== client) return;
      this.emit("nameAccepted", this.getStatus());
    });

    this.publish();

    this.joinPromise = (async () => {
      try {
        // false disables automatic team-member names.
        await client.join(cleanPin, cleanNickname, false);
        if (this.client === client && this.state === "connecting") {
          this.state = "joined";
          this.publish();
        }
        return this.getStatus();
      } catch (error) {
        if (this.client === client) {
          this.lastError = String(error?.description || error?.message || error || "Kahoot join failed.").slice(0, 240);
          try { client.leave(); } catch {}
          this.client = null;
          this.state = "disconnected";
          this.nickname = null;
          this.pin = null;
          this.publish();
        }
        throw new Error(this.lastError || "Kahoot join failed.");
      } finally {
        this.joinPromise = null;
      }
    })();

    return this.joinPromise;
  }

  leave() {
    if (!this.client) {
      this.state = "disconnected";
      this.publish();
      return this.getStatus();
    }

    const client = this.client;
    this.state = "disconnecting";
    this.publish();

    try {
      client.leave();
    } catch (error) {
      this.lastError = String(error?.message || error).slice(0, 180);
    }

    // The library closes its socket shortly after sending the leave packet.
    // This fallback clears local state if its Disconnect event is not emitted.
    this.clearLeaveTimer();
    this.leaveTimer = setTimeout(() => {
      if (this.client !== client) return;
      this.client = null;
      this.state = "disconnected";
      this.nickname = null;
      this.pin = null;
      this.publish();
    }, 1500);
    this.leaveTimer.unref?.();

    return this.getStatus();
  }

  clearLeaveTimer() {
    if (this.leaveTimer) clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
  }
}

export const autumnKahoot = new AutumnKahootController();
