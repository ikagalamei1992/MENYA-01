const fs = require("fs");
const path = require("path");
const knex = require("knex");
const configs = require("../../knexfile");
if (process.env.DATABASE_TYPE !== "postgres") {
  const filename = process.env.SQLITE_FILENAME || (process.env.NODE_ENV === "production" ? "/var/data/menya.sqlite" : "./data/menya.sqlite");
  fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
}
const env = process.env.NODE_ENV === "production" ? "production" : "development";
const db = knex(configs[env]);
module.exports = db;
