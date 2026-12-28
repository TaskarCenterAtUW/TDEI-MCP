/**
 * Prints the log tag of each email, to match the `user=` field in gateway logs.
 *   TDEI_LOG_API_KEY=<key> pnpm exec tsx scripts/log-user-tag.ts someone@example.com ...
 */
import { userTag } from "../src/mcp/tool-call-log.js";

const key = process.env.TDEI_LOG_API_KEY?.trim();
const emails = process.argv.slice(2);
if (!key || emails.length === 0) {
  console.error("Usage: TDEI_LOG_API_KEY=<key> pnpm exec tsx scripts/log-user-tag.ts <email>...");
  process.exit(1);
}
for (const email of emails) console.log(`${userTag(email, key)}  ${email}`);
