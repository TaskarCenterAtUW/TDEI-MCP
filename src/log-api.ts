/**
 * Read-only log API for the hosted gateway: keeps the newest gateway log lines
 * in memory and serves them on GET /logs to callers holding TDEI_LOG_API_KEY.
 * Off unless that key is a 32-character hex string.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { format } from "node:util";

export const LOG_API_PORT = 3090;
/** nginx sends its error log here as syslog over UDP. */
export const NGINX_SYSLOG_PORT = 3091;

const MAX_LINES = 5000;
const MAX_LINE_CHARS = 2000;
const DEFAULT_LINES = 500;

export interface LogStore {
  add(text: string): void;
  read(query?: { lines?: number; contains?: string; since?: string }): string[];
}

/** Strips credentials and email addresses before a line is stored. */
export function redact(line: string): string {
  return line
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[redacted-jwt]")
    .replace(/([?&](?:code|state|sig|token|key|api_key|access_token|refresh_token)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/((?:password|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',&}]+/gi, "$1[redacted]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[redacted-email]");
}

export function createLogStore(maxLines = MAX_LINES): LogStore {
  const entries: { at: string; text: string }[] = [];
  return {
    add(text) {
      const at = new Date().toISOString();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        entries.push({ at, text: redact(line).slice(0, MAX_LINE_CHARS) });
      }
      if (entries.length > maxLines) entries.splice(0, entries.length - maxLines);
    },
    read({ lines = DEFAULT_LINES, contains, since } = {}) {
      const needle = contains?.toLowerCase();
      return entries
        .filter((e) => (!since || e.at >= since) && (!needle || e.text.toLowerCase().includes(needle)))
        .slice(-lines)
        .map((e) => `${e.at} ${e.text}`);
    },
  };
}

/** Copies everything written through console.log/error into the store. Returns an undo function. */
export function captureConsole(store: LogStore): () => void {
  const { log, error } = console;
  console.log = (...args: unknown[]) => {
    store.add(format(...args));
    log(...args);
  };
  console.error = (...args: unknown[]) => {
    store.add(format(...args));
    error(...args);
  };
  return () => {
    console.log = log;
    console.error = error;
  };
}

/** Receives nginx syslog datagrams into the store. The caller binds it. */
export function createNginxLogReceiver(store: LogStore): Socket {
  const socket = createSocket("udp4");
  socket.on("message", (message) => {
    const text = message.toString().replace(/^<\d+>\w{3} [ \d]\d [\d:]{8} nginx: /, "");
    store.add(`[nginx] ${text}`);
  });
  return socket;
}

/** The configured key, or null when the API must stay off. */
export function logApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.TDEI_LOG_API_KEY?.trim();
  if (!key) return null;
  if (/^[0-9a-f]{32}$/i.test(key)) return key;
  console.error("[log-api] disabled: TDEI_LOG_API_KEY must be 32 hex characters");
  return null;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function authorized(req: IncomingMessage, key: string): boolean {
  const given = req.headers["x-api-key"];
  if (typeof given !== "string") return false;
  return timingSafeEqual(digest(given), digest(key));
}

export function createLogApiServer(store: LogStore, key: string): Server {
  return createServer((req, res) => {
    const reply = (status: number, body: string): void => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    };
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/logs") return reply(404, "Not found\n");
    if (req.method !== "GET") return reply(405, "Method not allowed\n");
    if (!authorized(req, key)) return reply(401, "Unauthorized\n");

    const requested = Number(url.searchParams.get("lines") ?? DEFAULT_LINES);
    const lines = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_LINES) : DEFAULT_LINES;
    const contains = url.searchParams.get("contains") ?? undefined;
    const since = url.searchParams.get("since") ?? undefined;
    const found = store.read({
      lines,
      ...(contains ? { contains } : {}),
      ...(since ? { since } : {}),
    });
    return reply(200, found.length ? `${found.join("\n")}\n` : "");
  });
}
