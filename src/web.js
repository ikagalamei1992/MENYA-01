require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const Joi = require("joi");
const path = require("path");
const db = require("./database");
const config = require("./config");
const { sign, requireAuth } = require("./web/auth");
const mpesa = require("./web/mpesa");

const app = express();
app.set("trust proxy", 1);
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"], connectSrc: ["'self'"], objectSrc: ["'none'"],
      baseUri: ["'self'"], formAction: ["'self'"], frameAncestors: ["'none'"]
    }
  }
}));
app.use(express.json({ limit: "32kb" }));
app.use("/api", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts. Please wait 15 minutes and try again." } });
const paymentLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { error: "Too many payment requests. Please wait and try again." } });
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Administrator access required." });
    next();
  });
}
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/health", (_req, res) => res.json({ ok: true, service: "MENYA-Web", time: new Date().toISOString() }));

app.post("/api/register", authLimiter, async (req, res) => {
  try {
    const schema = Joi.object({
      email: Joi.string().email().max(190).required(),
      password: Joi.string().min(10).max(100).required(),
      phone: Joi.string().pattern(/^[0-9+ ]{9,16}$/).required()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.message });
    const existing = await db("users").where({ email: value.email.toLowerCase() }).first();
    if (existing) return res.status(409).json({ error: "An account with that email already exists." });
    const [user] = await db("users").insert({
      email: value.email.toLowerCase(),
      password_hash: await bcrypt.hash(value.password, 12),
      phone: value.phone
    }).returning(["id", "email", "role"]);
    await db("subscriptions").insert({ user_id: user.id, status: "inactive" });
    res.status(201).json({ token: sign(user), user: { id: user.id, email: user.email }, message: "Account created. Subscribe to unlock WhatsApp connection." });
  } catch (e) {
    res.status(500).json({ error: "Registration failed." });
  }
});

app.post("/api/login", authLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || "").toLowerCase();
    const user = await db("users").where({ email }).first();
    if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.password_hash))) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    res.json({ token: sign(user), user: { id: user.id, email: user.email } });
  } catch {
    res.status(500).json({ error: "Login failed." });
  }
});

app.post("/api/payments/mpesa/stk", requireAuth, paymentLimiter, async (req, res) => {
  try {
    const amount = config.subscriptionPrice;
    const result = await mpesa.initiate(req.body.phone, amount);
    const [payment] = await db("payments").insert({
      user_id: req.user.sub,
      checkout_request_id: result.CheckoutRequestID,
      merchant_request_id: result.MerchantRequestID,
      phone: result.phone,
      amount,
      status: "pending"
    }).returning(["id", "checkout_request_id", "status", "amount"]);
    res.status(202).json({ message: "STK Push sent. Complete the prompt on your phone.", payment });
  } catch (e) {
    res.status(400).json({ error: e.message || "Unable to start payment." });
  }
});

app.post("/api/payments/mpesa/callback", async (req, res) => {
  // Acknowledge Safaricom quickly. The worker performs STK Query verification
  // asynchronously before any subscription is activated.
  const callback = req.body?.Body?.stkCallback;
  if (!callback?.CheckoutRequestID) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  try {
    const payment = await db("payments").where({ checkout_request_id: callback.CheckoutRequestID }).first();
    if (!payment || payment.status !== "pending") return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    if (Number(callback.ResultCode) !== 0) {
      await db("payments").where({ id: payment.id, status: "pending" }).update({ status: "failed", callback_json: JSON.stringify(req.body) });
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
    const items = callback.CallbackMetadata?.Item || [];
    const meta = Object.fromEntries(items.map(item => [item.Name, item.Value]));
    const paidAmount = Number(meta.Amount);
    const receipt = String(meta.MpesaReceiptNumber || "");
    const callbackPhone = meta.PhoneNumber ? String(meta.PhoneNumber) : "";
    if (paidAmount !== Number(payment.amount) || !receipt || (callbackPhone && callbackPhone !== String(payment.phone))) {
      await db("payments").where({ id: payment.id, status: "pending" }).update({ status: "review", callback_json: JSON.stringify(req.body) });
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
    await db("payments").where({ id: payment.id, status: "pending" }).update({ callback_json: JSON.stringify(req.body) });
  } catch (err) {
    console.error("M-Pesa callback storage failed:", err.message);
  }
  return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

app.get("/api/payments/latest", requireAuth, async (req, res) => {
  const payment = await db("payments").where({ user_id: req.user.sub }).orderBy("id", "desc").first();
  if (!payment) return res.json({ payment: null });
  res.json({ payment: { id: payment.id, amount: payment.amount, status: payment.status, receipt: payment.mpesa_receipt, createdAt: payment.created_at } });
});

app.get("/api/statuses", requireAuth, async (req, res) => {
  const rows = await db("status_events").where({ user_id: req.user.sub }).orderBy("id", "desc").limit(50);
  res.json({ statuses: rows.map(row => ({ contact: row.participant_jid, type: row.message_type, timestamp: row.status_timestamp, viewed: Boolean(row.viewed_at) })) });
});

app.get("/api/me", requireAuth, async (req, res) => {
  const subscription = await db("subscriptions").where({ user_id: req.user.sub }).first();
  const account = await db("whatsapp_accounts").where({ user_id: req.user.sub }).first();
  res.json({
    email: req.user.email,
    role: req.user.role,
    subscription: subscription ? { status: subscription.status, expiresAt: subscription.expires_at } : null,
    whatsapp: account ? { status: account.status, jid: account.jid } : null
  });
});

app.post("/api/connect", requireAuth, async (req, res) => {
  let phone = null;
  if (req.body.phone) {
    try { phone = mpesa.normalizePhone(req.body.phone); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  const sub = await db("subscriptions").where({ user_id: req.user.sub }).first();
  if (!sub || sub.status !== "active" || !sub.expires_at || new Date(sub.expires_at) <= new Date()) {
    return res.status(402).json({ error: "An active KSh 50 weekly subscription is required." });
  }
  const active = await db("whatsapp_accounts").where({ user_id: req.user.sub }).whereIn("status", ["connected", "connecting", "reconnecting"]).first();
  if (active) return res.status(409).json({ error: "A WhatsApp account is already connected or connecting." });
  const pending = await db("connection_requests").where({ user_id: req.user.sub }).whereIn("status", ["queued", "connecting", "awaiting_scan", "awaiting_pairing"]).first();
  if (pending) return res.status(409).json({ error: "A connection request is already in progress. Refresh your dashboard." });
  const [request] = await db("connection_requests").insert({
    user_id: req.user.sub, phone, status: "queued"
  }).returning(["id", "status"]);
  res.status(202).json({ requestId: request.id, status: request.status, message: "Connection request queued. Pairing details will appear in your dashboard." });
});

app.get("/api/connect/:id", requireAuth, async (req, res) => {
  const item = await db("connection_requests").where({ id: req.params.id, user_id: req.user.sub }).first();
  if (!item) return res.status(404).json({ error: "Connection request not found." });
  res.json({ status: item.status, qr: item.qr_data, pairingCode: item.pairing_code, error: item.error });
});

app.post("/api/disconnect", requireAuth, async (req, res) => {
  await db("whatsapp_accounts").where({ user_id: req.user.sub }).update({ status: "disconnect_requested", updated_at: new Date() });
  res.json({ message: "Disconnect request submitted." });
});

app.get("/api/admin/overview", requireAdmin, async (_req, res) => {
  const [users, activeSubs, paidPayments, pendingPayments, accounts] = await Promise.all([
    db("users").count({ total: "*" }).first(),
    db("subscriptions").where("status", "active").where("expires_at", ">", new Date()).count({ total: "*" }).first(),
    db("payments").where({ status: "paid" }).sum({ total: "amount" }).first(),
    db("payments").where({ status: "pending" }).count({ total: "*" }).first(),
    db("whatsapp_accounts").where({ status: "connected" }).count({ total: "*" }).first()
  ]);
  res.json({ users: Number(users.total), activeSubscriptions: Number(activeSubs.total), paidKes: Number(paidPayments.total || 0), pendingPayments: Number(pendingPayments.total), connectedAccounts: Number(accounts.total) });
});

app.get("/api/admin/users", requireAdmin, async (_req, res) => {
  const rows = await db("users as u")
    .leftJoin("subscriptions as s", "s.user_id", "u.id")
    .leftJoin("whatsapp_accounts as w", "w.user_id", "u.id")
    .select("u.id", "u.email", "u.phone", "u.role", "u.created_at", "s.status as subscription_status", "s.expires_at", "w.status as whatsapp_status", "w.jid")
    .orderBy("u.id", "desc").limit(200);
  res.json({ users: rows });
});

app.get("/api/admin/payments", requireAdmin, async (_req, res) => {
  const rows = await db("payments as p").leftJoin("users as u", "u.id", "p.user_id")
    .select("p.id", "u.email", "p.phone", "p.amount", "p.status", "p.mpesa_receipt", "p.created_at", "p.paid_at")
    .orderBy("p.id", "desc").limit(200);
  res.json({ payments: rows });
});

app.post("/api/admin/users/:id/disconnect", requireAdmin, async (req, res) => {
  const account = await db("whatsapp_accounts").where({ user_id: req.params.id }).first();
  if (!account) return res.status(404).json({ error: "WhatsApp account not found." });
  await db("whatsapp_accounts").where({ id: account.id }).update({ status: "disconnect_requested", updated_at: new Date() });
  res.json({ message: "Disconnect request queued." });
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "index.html")));

async function start() {
  await db.migrate.latest();
  if (Boolean(process.env.ADMIN_EMAIL) !== Boolean(process.env.ADMIN_PASSWORD)) {
    throw new Error("Set both ADMIN_EMAIL and ADMIN_PASSWORD to provision the administrator.");
  }
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email = process.env.ADMIN_EMAIL.toLowerCase().trim();
    if (!Joi.string().email().max(190).validate(email).value || process.env.ADMIN_PASSWORD.length < 14) {
      throw new Error("ADMIN_EMAIL must be valid and ADMIN_PASSWORD must be at least 14 characters.");
    }
    const existingAdmin = await db("users").where({ email }).first();
    if (existingAdmin) {
      if (existingAdmin.role !== "admin") await db("users").where({ id: existingAdmin.id }).update({ role: "admin" });
    } else {
      await db("users").insert({ email, password_hash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12), phone: process.env.ADMIN_PHONE || null, role: "admin" });
      await db("subscriptions").insert({ user_id: (await db("users").where({ email }).first()).id, status: "inactive" });
    }
    console.log("MENYA administrator account is ready.");
  }
  const server = app.listen(config.port, "0.0.0.0", () => console.log(`MENYA-Web listening on ${config.port}`));
  const shutdown = () => server.close(async () => { await db.destroy(); process.exit(0); });
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
start().catch(err => { console.error("MENYA web startup failed:", err); process.exit(1); });
