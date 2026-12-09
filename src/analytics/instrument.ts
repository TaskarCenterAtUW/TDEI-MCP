import { currentAnalyticsContext } from "./context.js";
import { getRecorder } from "./recorder.js";

function sizeOf(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : Buffer.byteLength(text);
  } catch {
    return 0;
  }
}

/**
 * Wraps a tool handler so each call is counted once it settles. Only the tool name,
 * the outcome and the JSON sizes are kept; argument and result values are measured, never stored.
 */
export function instrumentToolHandler<A extends unknown[], R>(
  toolName: string,
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const ctx = currentAnalyticsContext();
    const recorder = ctx ? getRecorder() : undefined;
    if (!ctx || !recorder) return handler(...args);
    const reqBytes = sizeOf(args[0]);
    try {
      const result = await handler(...args);
      const isError =
        typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
      recorder.recordCall({
        env: ctx.env,
        profile: ctx.profile,
        email: ctx.email,
        client: ctx.client,
        tool: toolName,
        isError,
        reqBytes,
        respBytes: sizeOf(result),
      });
      return result;
    } catch (error) {
      recorder.recordCall({
        env: ctx.env,
        profile: ctx.profile,
        email: ctx.email,
        client: ctx.client,
        tool: toolName,
        isError: true,
        reqBytes,
        respBytes: 0,
      });
      throw error;
    }
  };
}
