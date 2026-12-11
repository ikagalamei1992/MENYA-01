require("dotenv").config();
const fs = require("fs");
const db = require("./database");
const config = require("./config");
const { startSession, stopSession, stopAllSessions } = require("./whatsapp/manager");
const mpesa = require("./web/mpesa");

let polling = false;
let shuttingDown = false;
let lastPaymentReconcile = 0;

async function waitForSchema() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if (await db.schema.hasTable("users") && await db.schema.hasTable("status_events") && await db.schema.hasTable("group_settings")) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error("Database schema is not ready. Check that the web service completed migrations.");
}

async function restoreSessions() {
  const active = await db("whatsapp_accounts").whereIn("status", ["connected", "connecting", "reconnecting"]);
  for (const account of active) {
    const subscription = await db("subscriptions").where({ user_id: account.user_id }).first();
    if (subscription?.status !== "active" || !subscription.expires_at || new Date(subscription.expires_at) <= new Date()) {
      await db("whatsapp_accounts").where({ id: account.id }).update({ status: "disconnected", updated_at: new Date() });
      continue;
    }
    try {
      await startSession({ userId: account.user_id, requestId: null, sessionKey: account.session_key, phone: null });
    } catch (err) {
      console.error(`Restore failed for customer ${account.user_id}:`, err.message);
    }
  }
  // Resume requests interrupted while the worker was restarting.
  const cutoff = new Date(Date.now() - 15 * 60 * 1000);
  const interrupted = await db("connection_requests").whereIn("status", ["connecting", "awaiting_scan", "awaiting_pairing"]).where("created_at", ">", cutoff);
  for (const request of interrupted) {
    const account = await db("whatsapp_accounts").where({ user_id: request.user_id }).first();
    if (account) continue;
    const subscription = await db("subscriptions").where({ user_id: request.user_id }).first();
    if (subscription?.status !== "active" || !subscription.expires_at || new Date(subscription.expires_at) <= new Date()) continue;
    try {
      await startSession({ userId: request.user_id, requestId: request.id, sessionKey: `user-${request.user_id}`, phone: request.phone });
    } catch (err) {
      await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: err.message, updated_at: new Date() });
    }
  }
}

async function reconcilePendingPayments() {
  const nowMs = Date.now();
  if (nowMs - lastPaymentReconcile < 30_000) return;
  lastPaymentReconcile = nowMs;
  const pending = await db("payments").where({ status: "pending" }).whereNotNull("callback_json").orderBy("id").limit(10);
  for (const payment of pending) {
    try {
      const callback = JSON.parse(payment.callback_json);
      const stk = callback?.Body?.stkCallback;
      const items = stk?.CallbackMetadata?.Item || [];
      const meta = Object.fromEntries(items.map(item => [item.Name, item.Value]));
      const receipt = String(meta.MpesaReceiptNumber || "");
      if (Number(meta.Amount) !== Number(payment.amount) || !receipt || (meta.PhoneNumber && String(meta.PhoneNumber) !== String(payment.phone))) continue;
      const result = await mpesa.query(payment.checkout_request_id);
      if (String(result.ResultCode) !== "0") {
        await db("payments").where({ id: payment.id, status: "pending" }).update({ query_result_code: String(result.ResultCode ?? "unknown") });
        continue;
      }
      await db.transaction(async trx => {
        const current = await trx("payments").where({ id: payment.id }).forUpdate().first();
        if (!current || current.status !== "pending") return;
        const now = new Date();
        const changed = await trx("payments").where({ id: payment.id, status: "pending" }).update({
          status: "paid", mpesa_receipt: receipt, query_result_code: "0", verified_at: now, paid_at: now
        });
        if (Number(changed) > 0) {
          const sub = await trx("subscriptions").where({ user_id: payment.user_id }).forUpdate().first();
          const expiry = sub?.expires_at && new Date(sub.expires_at) > now ? new Date(sub.expires_at) : now;
          expiry.setDate(expiry.getDate() + config.subscriptionDays);
          await trx("subscriptions").where({ user_id: payment.user_id }).update({ status: "active", expires_at: expiry, updated_at: now });
        }
      });
    } catch (err) {
      console.error(`Pending M-Pesa reconciliation for payment ${payment.id}:`, err.message);
    }
  }
}

async function poll() {
  if (polling || shuttingDown) return;
  polling = true;
  try {
    await reconcilePendingPayments();
    const expired = await db("subscriptions").where("status", "active").where("expires_at", "<=", new Date()).select("user_id");
    for (const row of expired) {
      await db.transaction(async trx => {
        await trx("subscriptions").where({ user_id: row.user_id, status: "active" }).update({ status: "expired", updated_at: new Date() });
        const account = await trx("whatsapp_accounts").where({ user_id: row.user_id }).first();
        if (account) await trx("whatsapp_accounts").where({ id: account.id }).update({ status: "disconnect_requested", updated_at: new Date() });
      });
    }

    const disconnects = await db("whatsapp_accounts").where({ status: "disconnect_requested" });
    for (const account of disconnects) {
      await stopSession(account.session_key);
      await db("whatsapp_accounts").where({ id: account.id }).update({ status: "disconnected", updated_at: new Date() });
    }

    const staleCutoff = new Date(Date.now() - 15 * 60 * 1000);
    const staleRequests = await db("connection_requests").whereIn("status", ["connecting", "awaiting_scan", "awaiting_pairing"]).where("created_at", "<=", staleCutoff);
    for (const request of staleRequests) {
      const account = await db("whatsapp_accounts").where({ user_id: request.user_id }).where({ status: "connected" }).first();
      if (!account) await stopSession(`user-${request.user_id}`);
      await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: "Connection request expired. Please start again.", qr_data: null, pairing_code: null, updated_at: new Date() });
    }

    const queued = await db("connection_requests").where({ status: "queued" }).orderBy("id").limit(10);
    for (const request of queued) {
      const subscription = await db("subscriptions").where({ user_id: request.user_id }).first();
      if (subscription?.status !== "active" || !subscription.expires_at || new Date(subscription.expires_at) <= new Date()) {
        await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: "An active subscription is required.", updated_at: new Date() });
        continue;
      }
      const existing = await db("whatsapp_accounts").where({ user_id: request.user_id }).whereIn("status", ["connected", "connecting", "reconnecting"]).first();
      if (existing) {
        await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: "This customer already has a WhatsApp account connected.", updated_at: new Date() });
        continue;
      }
      const accountCount = await db("whatsapp_accounts").whereIn("status", ["connected", "connecting", "reconnecting"]).count({ total: "*" }).first();
      const requestCount = await db("connection_requests").whereIn("status", ["connecting", "awaiting_scan", "awaiting_pairing"]).count({ total: "*" }).first();
      if (Number(accountCount.total) + Number(requestCount.total) >= config.maxConnectedAccounts) {
        await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: "Service is at account capacity. Please try later.", updated_at: new Date() });
        continue;
      }
      await db("connection_requests").where({ id: request.id, status: "queued" }).update({ status: "connecting", updated_at: new Date() });
      try {
        await startSession({ userId: request.user_id, requestId: request.id, sessionKey: `user-${request.user_id}`, phone: request.phone });
      } catch (err) {
        await db("connection_requests").where({ id: request.id }).update({ status: "failed", error: err.message, updated_at: new Date() });
      }
    }
  } finally {
    polling = false;
  }
}

async function run() {
  fs.mkdirSync(config.sessionPath, { recursive: true, mode: 0o700 });
  await waitForSchema();
  console.log("MENYA worker online; restoring customer sessions.");
  await restoreSessions();
  await poll();
  const timer = setInterval(() => poll().catch(err => console.error("Worker poll error:", err.message)), config.workerPollMs);
  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`MENYA worker received ${signal}; closing sockets.`);
    clearInterval(timer);
    await stopAllSessions();
    await db.destroy();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
run().catch(err => { console.error("MENYA worker failed:", err); process.exit(1); });
