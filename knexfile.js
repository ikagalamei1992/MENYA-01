require("dotenv").config();

const client = process.env.DATABASE_TYPE === "postgres" ? "pg" : "better-sqlite3";

module.exports = {
  development: {
    client,
    connection: client === "pg"
      ? process.env.DATABASE_URL
      : { filename: process.env.SQLITE_FILENAME || "./data/menya.sqlite" },
    useNullAsDefault: client !== "pg",
    pool: client === "pg" ? { min: 0, max: 5 } : undefined,
    migrations: { directory: "./src/database/migrations" },
    ...(client === "better-sqlite3" ? { useNullAsDefault: true } : {})
  },
  production: {
    client: process.env.DATABASE_TYPE === "postgres" ? "pg" : "better-sqlite3",
    connection: process.env.DATABASE_TYPE === "postgres"
      ? { connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false } }
      : { filename: process.env.SQLITE_FILENAME || "/var/data/menya.sqlite" },
    useNullAsDefault: process.env.DATABASE_TYPE !== "postgres",
    pool: process.env.DATABASE_TYPE === "postgres" ? { min: 0, max: 10 } : undefined,
    migrations: { directory: "./src/database/migrations" }
  }
};
