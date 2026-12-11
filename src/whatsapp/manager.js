const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");
const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;
const db = require("../database");
const config = require("../config");
const { handleMessage, handleStatus, handleGroupUpdate } = require("./messages");

// One Baileys socket per customer account, owned by this single worker process.
const sessions = new Map();
const starting = new Map();
const reconnectTimers = new Map();
const stopping = new Set();
const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });

function safeSessionPath(sessionKey) {
  if (!/^user-[0-9]+$/.test(String(sessionKey))) throw new Error("Invalid session key.");
  return path.join(config.sessionPath, sessionKey);
}

async function setRequest(requestId, values) {
  if (!requestId) return;
  await db("connection_requests").where({ id: requestId }).update({ ...values, updated_at: new Date() });
}

async function startSession({ userId, requestId, sessionKey = `user-${userId}`, phone }) {
  stopping.delete(sessionKey);
  if (sessions.has(sessionKey)) return sessions.get(sessionKey);
  if (starting.has(sessionKey)) return starting.get(sessionKey);

  const task = (async () => {
    const authDir = safeSessionPath(sessionKey);
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger,
      browser: [config.botName, "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 25_000
    });

    sessions.set(sessionKey, sock);
    let closed = false;
    sock.ev.on("creds.update", () => saveCreds().catch(err => console.error("Credential save failed:", err.message)));

    sock.ev.on("connection.update", async update => {
      try {
        if (update.qr) {
          const qr = await QRCode.toDataURL(update.qr, { errorCorrectionLevel: "M", margin: 2, scale: 6 });
          await setRequest(requestId, { qr_data: qr, pairing_code: null, status: "awaiting_scan", error: null });
        }
        if (update.connection === "open") {
          const jid = sock.user?.id || null;
          const existing = await db("whatsapp_accounts").where({ user_id: userId }).first();
          if (existing) {
            await db("whatsapp_accounts").where({ id: existing.id }).update({
              jid, status: "connected", session_key: sessionKey, connected_at: new Date(), updated_at: new Date()
            });
          } else {
            await db("whatsapp_accounts").insert({
              user_id: userId, jid, status: "connected", session_key: sessionKey,
              connected_at: new Date(), updated_at: new Date()
            });
          }
          await setRequest(requestId, { status: "connected", qr_data: null, pairing_code: null, error: null });
          console.log(`MENYA connected WhatsApp for customer ${userId}`);
        }
        if (update.connection === "close" && !closed) {
          closed = true;
          if (sessions.get(sessionKey) === sock) sessions.delete(sessionKey);
          const code = update.lastDisconnect?.error?.output?.statusCode;
          if (stopping.has(sessionKey)) {
            stopping.delete(sessionKey);
            await db("whatsapp_accounts").where({ session_key: sessionKey }).update({ status: "disconnected", updated_at: new Date() });
            return;
          }
          if (code === DisconnectReason.loggedOut) {
            await db("whatsapp_accounts").where({ session_key: sessionKey }).update({ status: "disconnected", updated_at: new Date() });
            await setRequest(requestId, { status: "failed", error: "WhatsApp logged this device out. Start a new connection." });
            return;
          }
          await db("whatsapp_accounts").where({ session_key: sessionKey }).update({ status: "reconnecting", updated_at: new Date() });
          if (!reconnectTimers.has(sessionKey)) {
            const timer = setTimeout(() => {
              reconnectTimers.delete(sessionKey);
              startSession({ userId, requestId, sessionKey, phone: null }).catch(err => {
                console.error("Reconnect failed:", err.message);
                setRequest(requestId, { status: "failed", error: "Reconnect failed. Please reconnect from your dashboard." }).catch(() => {});
              });
            }, 5000);
            reconnectTimers.set(sessionKey, timer);
          }
        }
      } catch (err) {
        console.error("Connection update failed:", err.message);
      }
    });

    sock.ev.on("group-participants.update", update => {
      handleGroupUpdate(sock, userId, update).catch(err => console.error("Group participant update failed:", err.message));
    });
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages || []) {
        try {
          if (message.key?.remoteJid === "status@broadcast") {
            await handleStatus(sock, userId, message);
          } else {
            await handleMessage(sock, userId, message);
          }
        } catch (err) {
          console.error("Message handler error:", err.message);
        }
      }
    });

    if (phone && !state.creds.registered) {
      const normalized = String(phone).replace(/\D/g, "");
      if (!/^254[17]\d{8}$/.test(normalized)) throw new Error("Use a Kenyan number in format 07XXXXXXXX or 2547XXXXXXXX.");
      const code = await sock.requestPairingCode(normalized);
      await setRequest(requestId, { pairing_code: code, qr_data: null, status: "awaiting_pairing", error: null });
    }
    return sock;
  })();

  starting.set(sessionKey, task);
  try { return await task; }
  catch (err) {
    if (sessions.has(sessionKey)) sessions.delete(sessionKey);
    await setRequest(requestId, { status: "failed", error: err.message }).catch(() => {});
    throw err;
  } finally {
    starting.delete(sessionKey);
  }
}

async function stopSession(sessionKey) {
  stopping.add(sessionKey);
  const timer = reconnectTimers.get(sessionKey);
  if (timer) clearTimeout(timer);
  reconnectTimers.delete(sessionKey);
  const sock = sessions.get(sessionKey);
  if (sock) {
    sessions.delete(sessionKey);
    try { sock.end(new Error("MENYA session stopped")); } catch (err) { console.warn("Socket close warning:", err.message); }
  } else {
    stopping.delete(sessionKey);
  }
}

async function stopAllSessions() {
  for (const key of [...sessions.keys()]) await stopSession(key);
}

module.exports = { startSession, stopSession, stopAllSessions, sessions };
