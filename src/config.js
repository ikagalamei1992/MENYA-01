require("dotenv").config();

const config = {
  botName: process.env.BOT_NAME || "MENYA",
  prefix: process.env.BOT_PREFIX || ".",
  port: Number(process.env.PORT || 3000),
  jwtSecret: process.env.JWT_SECRET,
  databaseType: process.env.DATABASE_TYPE || "sqlite",
  sessionPath: process.env.SESSION_PATH || "./data/sessions",
  workerPollMs: Number(process.env.WORKER_POLL_MS || 3000),
  maxConnectedAccounts: Number(process.env.MAX_CONNECTED_ACCOUNTS || 5),
  autoViewStatus: process.env.AUTO_VIEW_STATUS === "true",
  subscriptionPrice: Number(process.env.SUBSCRIPTION_PRICE_KES || 50),
  subscriptionDays: Number(process.env.SUBSCRIPTION_DAYS || 7),
  mpesa: {
    env: process.env.MPESA_ENV || "sandbox",
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_SHORTCODE,
    passkey: process.env.MPESA_PASSKEY,
    transactionType: process.env.MPESA_TRANSACTION_TYPE || "CustomerPayBillOnline",
    callbackUrl: process.env.MPESA_CALLBACK_URL,
    accountReference: process.env.MPESA_ACCOUNT_REFERENCE || "MENYA",
    transactionDesc: process.env.MPESA_TRANSACTION_DESC || "MENYA weekly subscription"
  }
};

if (!config.jwtSecret && process.env.NODE_ENV === "production") {
  throw new Error("JWT_SECRET must be set in production");
}
module.exports = config;
