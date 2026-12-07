import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { EXIT } from "./errors.js";
import type { Target } from "./targets.js";

/**
 * The CLI only makes request/response calls. After the handshake the SDK opens a
 * standalone GET event stream, and a gateway that holds it open without
 * answering leaves the next POST unanswered too. Answering 405 locally is the
 * protocol's way of saying "no standalone stream", so the SDK carries on.
 */
const requestResponseOnly: typeof fetch = (input, init) =>
  (init?.method ?? "GET") === "GET" ? Promise.resolve(new Response(null, { status: 405 })) : fetch(input, init);

export async function connect(target: Target, token: string | undefined): Promise<Client> {
  const client = new Client({ name: "tdei-cli", version: "0.1.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(target.mcpUrl), {
      fetch: requestResponseOnly,
      ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
    }),
  );
  return client;
}

/** The printed value and exit code for a tool result. */
export function parseToolResult(result: unknown): { value: unknown; exitCode: number } {
  const { content, isError } = result as { content?: { type: string; text?: string }[]; isError?: boolean };
  const only = content?.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
  let value: unknown = result;
  if (only !== undefined) {
    try {
      value = JSON.parse(only);
    } catch {
      value = { text: only };
    }
  }
  if (isError) return { value, exitCode: EXIT.tool };
  const status = (value as { status?: unknown } | null)?.status;
  if (status === "needs_input" || status === "ambiguous") return { value, exitCode: EXIT.usage };
  return { value, exitCode: status === "unsupported" ? EXIT.tool : EXIT.ok };
}
