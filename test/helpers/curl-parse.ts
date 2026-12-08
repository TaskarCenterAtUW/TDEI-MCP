/** Minimal parser for the curl commands this server emits, so tests can compare them with `transfer`. */
export interface ParsedCurl {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** `-F name=@path` parts. */
  files: Record<string, string>;
  /** `-F name=value` parts. */
  fields: Record<string, string>;
  /** `--data-binary @path`. */
  bodyFile?: string;
  output?: string;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^']|'\\'')*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    if (match[1] !== undefined) tokens.push(match[1].replace(/\\(["\\$`])/g, "$1"));
    else if (match[2] !== undefined) tokens.push(match[2]);
    else tokens.push(match[3] as string);
  }
  return tokens;
}

export function parseCurl(command: string): ParsedCurl {
  // Drop a leading `printf '%s' '<json>' |` stdin pipe: it only feeds the metadata part.
  const afterPipe = command.includes("| curl") ? command.slice(command.indexOf("| curl") + 2) : command;
  const tokens = tokenize(afterPipe);
  const out: ParsedCurl = { method: "GET", url: "", headers: {}, files: {}, fields: {} };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    const next = tokens[i + 1] as string;
    if (token === "-X") {
      out.method = next;
      i += 1;
    } else if (token === "-H") {
      const index = next.indexOf(":");
      out.headers[next.slice(0, index).trim()] = next.slice(index + 1).trim();
      i += 1;
    } else if (token === "-F") {
      const index = next.indexOf("=");
      const name = next.slice(0, index);
      const value = next.slice(index + 1);
      if (value.startsWith("@")) out.files[name] = value.slice(1).split(";")[0] as string;
      else out.fields[name] = value;
      i += 1;
    } else if (token === "--data-binary") {
      out.bodyFile = next.replace(/^@/, "");
      i += 1;
    } else if (token === "-o") {
      out.output = next;
      i += 1;
    } else if (token === "-w") {
      i += 1;
    } else if (/^https?:\/\//.test(token)) {
      out.url = token;
    }
  }
  return out;
}
