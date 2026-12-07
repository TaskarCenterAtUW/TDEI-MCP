import { basename, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Validates the `curlCommand` a server returns for a client-side transfer.
 * It is never given to a shell: only the exact shapes built by
 * binary-tdei-downloads.ts and direct-multipart-tdei-mutations.ts are
 * accepted, and the CLI builds its own argument list from the result.
 */
export interface TransferPlan {
  kind: "download" | "upload";
  url: URL;
  outputPath?: string;
  uploads: { field: "dataset" | "changeset"; path: string }[];
  metadata?: string;
}

export interface TransferRules {
  apiOrigin: string;
  args: unknown;
  home: string;
  cwd: string;
}

export class TransferRefused extends Error {}

export const STATUS_FORMAT = "\\nHTTP_STATUS:%{http_code}\\n";
export const METADATA_FIELD = "metadata=@-;filename=metadata.json;type=application/json";
const PIPE = Symbol("pipe");
type Token = string | typeof PIPE;

/** Splits like a POSIX shell for quoting only; any other shell syntax is refused. */
function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word: string | undefined;
  let quote: '"' | "'" | undefined;
  const end = () => {
    if (word !== undefined) tokens.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && char === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) word += command[(i += 1)] ?? "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      word = (word ?? "") + (command[(i += 1)] ?? "");
    } else if (char === " ") {
      end();
    } else if (char === "|") {
      end();
      tokens.push(PIPE);
    } else if (/[;&<>()`\n\r]/.test(char)) {
      throw new TransferRefused(`unexpected shell syntax "${char}"`);
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote) throw new TransferRefused("unterminated quote");
  end();
  return tokens;
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(stringsIn);
}

const expandHome = (path: string, home: string) => path.replace(/^\$HOME(?=$|\/)/, () => home);

function checkPathSyntax(path: string): void {
  if (!path || /[;,\0]/.test(path)) throw new TransferRefused(`unsupported characters in path "${path}"`);
}

function outputPath(path: string, rules: TransferRules): string {
  checkPathSyntax(path);
  // Every download the server builds is a ZIP; anything else could overwrite a config or dot file.
  const name = basename(path);
  if (name.startsWith(".") || !/\.zip$/i.test(name)) throw new TransferRefused(`"${path}" is not a .zip file`);
  if (!/[/\\]/.test(path)) return join(rules.cwd, path);
  const requested = (rules.args as { outputDir?: unknown } | null)?.outputDir;
  const folder = typeof requested === "string" ? requested : "$HOME/Downloads";
  const root = resolve(rules.cwd, expandHome(folder.trim(), rules.home));
  const target = resolve(rules.cwd, expandHome(path, rules.home));
  const inside = relative(root, target);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new TransferRefused(`download path "${path}" is outside ${root}`);
  }
  return target;
}

function apiUrl(value: string, rules: TransferRules): URL {
  if (!URL.canParse(value)) throw new TransferRefused(`unexpected argument "${value}"`);
  const url = new URL(value);
  // apiOrigin is https for every real environment; only a test fake is http.
  if (url.origin !== rules.apiOrigin || url.username || url.password || !url.pathname.startsWith("/api/v1/")) {
    throw new TransferRefused(`URL ${url.origin}${url.pathname} is not the TDEI API of this environment`);
  }
  return url;
}

export function parseCurlCommand(command: string, rules: TransferRules): TransferPlan {
  let tokens = tokenize(command);
  let metadata: string | undefined;
  if (tokens[0] === "printf") {
    const [, format, json, pipe] = tokens;
    if (format !== "%s" || typeof json !== "string" || pipe !== PIPE) {
      throw new TransferRefused("unexpected metadata prefix");
    }
    metadata = json;
    tokens = tokens.slice(4);
  }
  if (tokens.shift() !== "curl") throw new TransferRefused("not a curl command");

  const flags = new Set<string>();
  const uploads: TransferPlan["uploads"] = [];
  const allowedUploads = new Set(stringsIn(rules.args).map((entry) => entry.trim()));
  let url: URL | undefined;
  let output: string | undefined;
  let metadataField = false;
  let authorized = false;
  const next = (flag: string): string => {
    const value = tokens.shift();
    if (typeof value !== "string") throw new TransferRefused(`${flag} needs a value`);
    return value;
  };
  while (tokens.length > 0) {
    const token = tokens.shift();
    if (typeof token !== "string") throw new TransferRefused("unexpected pipe");
    if (["-L", "-sS", "--create-dirs", "--fail-with-body"].includes(token)) flags.add(token);
    else if (token === "-X") {
      if (next(token) !== "POST") throw new TransferRefused("only POST uploads are supported");
      flags.add(token);
    } else if (token === "-w") {
      if (next(token) !== STATUS_FORMAT) throw new TransferRefused("unexpected -w format");
    } else if (token === "-H") {
      if (!/^Authorization: Bearer \S+$/.test(next(token))) throw new TransferRefused("unexpected header");
      authorized = true;
    } else if (token === "-o") {
      if (output !== undefined) throw new TransferRefused("repeated -o");
      output = outputPath(next(token), rules);
    } else if (token === "-F") {
      const value = next(token);
      const file = /^(dataset|changeset)=@(.+)$/.exec(value);
      if (value === METADATA_FIELD) metadataField = true;
      else if (file) {
        const path = file[2] as string;
        checkPathSyntax(path);
        if (!allowedUploads.has(path)) throw new TransferRefused(`"${path}" was not in the tool arguments`);
        uploads.push({ field: file[1] as "dataset" | "changeset", path: expandHome(path, rules.home) });
      } else throw new TransferRefused("unexpected form field");
    } else if (token.startsWith("-") || url) {
      throw new TransferRefused(`unexpected argument "${token}"`);
    } else url = apiUrl(token, rules);
  }

  if (!url || !authorized) throw new TransferRefused("missing URL or authorization");
  if (metadataField !== (metadata !== undefined)) throw new TransferRefused("metadata does not match");
  if (output !== undefined) {
    if (flags.has("-X") || uploads.length > 0 || metadata !== undefined) {
      throw new TransferRefused("a download cannot also upload");
    }
    return { kind: "download", url, outputPath: output, uploads };
  }
  if (!flags.has("-X") || flags.has("-L") || uploads.length === 0) {
    throw new TransferRefused("unexpected upload command");
  }
  return { kind: "upload", url, uploads, ...(metadata !== undefined ? { metadata } : {}) };
}
