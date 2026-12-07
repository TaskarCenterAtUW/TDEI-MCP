export const EXIT = { ok: 0, tool: 1, usage: 2, auth: 3, confirm: 4, server: 5, transfer: 6 } as const;

/** A failure with a fixed exit code; its message goes to stderr. */
export class CliError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
  }
}
