import { analyticsConfig } from "../src/analytics/config.js";
import { closeAnalyticsDb, getPool, runMigrations } from "../src/analytics/db.js";

const { databaseUrl, dbSsl } = analyticsConfig();
if (!databaseUrl) {
  console.error("Set DB_HOST, DB_USER, DB_PASSWORD and DB_NAME first (DB_PORT is optional).");
  process.exit(1);
}
await runMigrations(getPool(databaseUrl, dbSsl));
await closeAnalyticsDb();
console.log("Analytics migrations are up to date.");
