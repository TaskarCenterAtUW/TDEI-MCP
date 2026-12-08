/**
 * Machine-readable description of a client-side file transfer.
 *
 * MCP never carries file bytes. Every tool that moves a file returns, next to
 * its curl command, a `transfer` object a web client can execute with its own
 * HTTP stack: the same request the curl would make, with the bearer replaced
 * by the literal `<redacted>` (the client adds its own token).
 */

/** Literal that stands in for the caller's bearer in `transfer.headers`. */
export const REDACTED_BEARER = "<redacted>";

/** Per-file upload limit enforced by the TDEI backend (1 GiB). */
export const MAX_TRANSFER_BYTES = 1_073_741_824;

/** A multipart part that carries a small JSON document as a file (for example `metadata`). */
export interface TransferFilePart {
  filename: string;
  content_type: string;
  /** The document itself (a JSON string). It is small metadata, never dataset bytes. */
  content: string;
}

export interface TransferSpec {
  direction: "upload" | "download";
  method: "GET" | "POST" | "PUT";
  url: string;
  /** `Authorization` is always `Bearer <redacted>`. */
  headers: Record<string, string>;
  /** Plain multipart text fields (uploads). */
  form_fields?: Record<string, string>;
  /** Multipart parts sent as small JSON files, by field name. */
  form_file_parts?: Record<string, TransferFilePart>;
  /** Name of the multipart field that carries the file. Absent for downloads and raw-body uploads. */
  file_field?: string;
  /** Client-side path of the file for `file_field`, when the caller named one. */
  file_path?: string;
  /** Additional multipart file fields (for example the optional upload `changeset`). */
  extra_files?: Array<{ field: string; file_path: string }>;
  /** True when the file itself is the request body (not multipart). */
  body_from_file?: true;
  content_type?: string;
  accepted_extensions?: string[];
  max_bytes?: number;
  /** What the response body is: a job id as text, JSON, CSV, or a binary file. */
  response: "json" | "text" | "csv" | "binary";
  /** Downloads: the filename to save under. */
  suggested_filename?: string;
}

/** File extensions the TDEI upload endpoints accept. */
export const UPLOAD_EXTENSIONS: readonly string[] = [".zip", ".json", ".geojson", ".osm", ".osc", ".xml"];

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  ".zip": "application/zip",
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".osm": "application/xml",
  ".xml": "application/xml",
  ".osc": "application/xml",
  ".pbf": "application/octet-stream",
};

function extensionOf(path: string): string {
  const match = /\.[A-Za-z0-9]+$/.exec(path);
  return match ? match[0].toLowerCase() : "";
}

/** Best content type for a file path; zip when unknown, since TDEI datasets are zips. */
export function contentTypeForPath(path: string | undefined, fallback = "application/zip"): string {
  return (path && EXTENSION_CONTENT_TYPES[extensionOf(path)]) || fallback;
}

const AUTH_HEADERS = { Authorization: `Bearer ${REDACTED_BEARER}` } as const;

export function uploadTransfer(input: {
  url: string;
  method?: "POST" | "PUT";
  fileField?: string;
  filePath?: string;
  formFields?: Record<string, string>;
  formFileParts?: Record<string, TransferFilePart>;
  extraFiles?: Array<{ field: string; file_path: string }>;
  bodyFromFile?: boolean;
  contentType?: string;
  acceptedExtensions: readonly string[];
  response?: TransferSpec["response"];
}): TransferSpec {
  const contentType = input.contentType ?? contentTypeForPath(input.filePath);
  return {
    direction: "upload",
    method: input.method ?? "POST",
    url: input.url,
    headers: input.bodyFromFile ? { ...AUTH_HEADERS, "Content-Type": contentType } : { ...AUTH_HEADERS },
    ...(input.formFields && Object.keys(input.formFields).length > 0 ? { form_fields: input.formFields } : {}),
    ...(input.formFileParts && Object.keys(input.formFileParts).length > 0
      ? { form_file_parts: input.formFileParts }
      : {}),
    ...(input.fileField ? { file_field: input.fileField } : {}),
    ...(input.filePath ? { file_path: input.filePath } : {}),
    ...(input.extraFiles && input.extraFiles.length > 0 ? { extra_files: input.extraFiles } : {}),
    ...(input.bodyFromFile ? { body_from_file: true as const } : {}),
    content_type: contentType,
    accepted_extensions: [...input.acceptedExtensions],
    max_bytes: MAX_TRANSFER_BYTES,
    response: input.response ?? "text",
  };
}

export function downloadTransfer(input: {
  url: string;
  suggestedFilename: string;
  response?: TransferSpec["response"];
  contentType?: string;
}): TransferSpec {
  return {
    direction: "download",
    method: "GET",
    url: input.url,
    headers: { ...AUTH_HEADERS },
    ...(input.contentType ? { content_type: input.contentType } : {}),
    response: input.response ?? "binary",
    suggested_filename: input.suggestedFilename,
  };
}

const CURL_TAIL = `-sS --fail-with-body -w "\\nHTTP_STATUS:%{http_code}\\n"`;

/**
 * Curl for a `transfer` whose file parts are plain paths (no stdin metadata
 * part). The bearer is the caller's own token, or `$TDEI_TOKEN` when unknown.
 */
export function renderTransferCurl(spec: TransferSpec, bearer: string | undefined): string {
  const auth = bearer?.trim() || "$TDEI_TOKEN";
  const parts = [`curl -X ${spec.method} "${spec.url}"`, `-H "Authorization: Bearer ${auth}"`];
  if (spec.body_from_file) {
    parts.push(`-H "Content-Type: ${spec.content_type ?? "application/json"}"`);
    parts.push(`--data-binary "@${spec.file_path ?? "<file>"}"`);
  } else {
    if (spec.file_field) parts.push(`-F "${spec.file_field}=@${spec.file_path ?? "<file>"}"`);
    for (const extra of spec.extra_files ?? []) parts.push(`-F "${extra.field}=@${extra.file_path}"`);
    for (const [name, value] of Object.entries(spec.form_fields ?? {})) {
      parts.push(`-F "${name}=${value.replace(/(["\\$`])/g, "\\$1")}"`);
    }
  }
  parts.push(CURL_TAIL);
  return parts.join(" ");
}

/** Message appended to instructions so a client knows both forms describe one request. */
export const TRANSFER_NOTE =
  "The same request is also returned as a machine-readable `transfer` object (headers carry Authorization: Bearer <redacted>; add your own token). A client that cannot run curl sends `transfer` instead.";
