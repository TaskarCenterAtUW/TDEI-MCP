import type { ChildProcess } from "node:child_process";

export interface SupervisorOptions {
  /** Starts a replacement for the named child. */
  restart: (name: string) => ChildProcess;
  isClosing: () => boolean;
  /** Called when a child keeps exiting; the caller should shut everything down. */
  onGiveUp: (name: string, code: number | null) => void;
  maxRestarts?: number;
  windowMs?: number;
  delayMs?: number;
}

/**
 * Restarts only the child that exited, so one crash does not take the other
 * servers down. A child that exits more than `maxRestarts` times within
 * `windowMs` is treated as broken and handed to `onGiveUp`.
 */
export function superviseChildren(children: Map<string, ChildProcess>, options: SupervisorOptions): void {
  const { restart, isClosing, onGiveUp, maxRestarts = 5, windowMs = 600_000, delayMs = 1000 } = options;
  const exits = new Map<string, number[]>();

  const watch = (name: string, child: ChildProcess): void => {
    child.once("exit", (code, signal) => {
      if (isClosing()) return;
      const now = Date.now();
      const recent = [...(exits.get(name) ?? []).filter((at) => now - at < windowMs), now];
      exits.set(name, recent);
      console.error(`[multi-mcp] ${name} exited (code=${code} signal=${signal})`);
      if (recent.length > maxRestarts) {
        console.error(`[multi-mcp] ${name} exited ${recent.length} times, giving up`);
        onGiveUp(name, code);
        return;
      }
      setTimeout(() => {
        if (isClosing()) return;
        console.error(`[multi-mcp] restarting ${name}`);
        const replacement = restart(name);
        children.set(name, replacement);
        watch(name, replacement);
      }, delayMs);
    });
  };

  for (const [name, child] of children) watch(name, child);
}
