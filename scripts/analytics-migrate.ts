import { analyticsConfig } from "../src/analytics/config.js";
import { closeAnalyticsDb, getPool, runMigrations } from "../src/analytics/db.js";

const { databaseUrl } = analyticsConfig();
if (!databaseUrl) {
  console.error("Set TDEI_ANALYTICS_DATABASE_URL first.");
  process.exit(1);
}
await runMigrations(getPool(databaseUrl));
await closeAnalyticsDb();
console.log("Analytics migrations are up to date.");
