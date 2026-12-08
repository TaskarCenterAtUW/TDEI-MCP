import { basename, extname } from "node:path";

import type { TdeiOperations } from "../intents/operations.js";
import type {
  ClientUploadInstruction,
  DataType,
  DatasetAsset,
  DatasetMetadata,
  RequestContext,
} from "../intents/types.js";
import {
  contentTypeForPath,
  renderTransferCurl,
  TRANSFER_NOTE,
  uploadTransfer,
  type TransferSpec,
} from "../tdei-shared/transfer-spec.js";
import { assertSafeShellPath } from "./binary-tdei-downloads.js";
import { TdeiHttpError } from "./tdei-http-error.js";

type DatasetMutations = Required<Pick<TdeiOperations, "validateDataset" | "uploadDataset">>;

export type { TransferSpec };

const ALLOWED_UPLOAD_EXTENSIONS = new Set([".zip", ".json", ".geojson", ".osm", ".osc", ".xml"]);
const ACCEPTED_EXTENSIONS = [...ALLOWED_UPLOAD_EXTENSIONS];

/** Multipart file field and extra form fields for each file-based job (POST) the backend exposes. */
const JOB_UPLOAD_FILE_FIELDS: Record<string, string> = {
  sanitizeOswFile: "dataset",
  oswOnDemandFormat: "file",
  convertGtfsPathways: "dataset",
  oswConfidenceCalculate: "file",
  oswQualityCalculate: "file",
  qualityMetricTag: "file",
};

export type MultipartFieldValue = string | DatasetAsset | { json: unknown; filename: string };

function fieldToFormValue(value: MultipartFieldValue): { value: string | Blob; filename?: string } {
  if (typeof value === "string") return { value };
  if ("json" in value) {
    return {
      value: new Blob([JSON.stringify(value.json)], { type: "application/json" }),
      filename: value.filename,
    };
  }
  throw new Error(
    "MCP never accepts file bytes — execute the bytes via hands-free curl from the client machine directly against the TDEI backend (single hop, any size) then poll with tdei_list_jobs. Do not retry bytes through MCP.",
  );
}

export interface DirectMultipartOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  tokenProvider?: () => Promise<string>;
  timeoutMs?: number;
}

/**
 * Builds client-side curl upload instructions. File bytes never flow through
 * the MCP server: the returned curl command reads the dataset straight from
 * the CLIENT machine and posts it directly to the TDEI backend in a single
 * hop (the gateway is never a relay). No bearer is ever embedded: the
 * command embeds only the calling user's own bearer ($TDEI_TOKEN is the fallback).
 */
export class DirectMultipartTdeiMutations implements DatasetMutations {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly tokenProvider?: () => Promise<string>;

  constructor(options: DirectMultipartOptions) {
    this.baseUrl = options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    if (options.tokenProvider !== undefined) this.tokenProvider = options.tokenProvider;
  }

  async validateDataset(
    input: Parameters<DatasetMutations["validateDataset"]>[0],
    context: RequestContext,
  ): Promise<ClientUploadInstruction> {
    const datasetPath = clientAssetPath(input.asset, "asset");
    const path = `api/v1/${this.dataTypePath(input.dataType)}/validate`;
    const url = new URL(path, this.baseUrl).toString();
    const bearer = await this.resolveCurlToken(context);
    const auth = bearer ?? "$TDEI_TOKEN";
    const curlCommand = `curl -X POST "${url}" -H "Authorization: Bearer ${auth}" -F "dataset=@${datasetPath}" -sS --fail-with-body -w "\\nHTTP_STATUS:%{http_code}\\n"`;
    const transfer = uploadTransfer({
      url,
      fileField: "dataset",
      filePath: datasetPath,
      acceptedExtensions: ACCEPTED_EXTENSIONS,
    });
    return {
      dataType: input.dataType,
      datasetPath,
      apiOperation: "validateDataset",
      method: "POST",
      path: `/${path}`,
      curlCommand,
      transfer,
      instruction:
        `Execute this now with your shell tool on the CLIENT machine (no human step, do not ask the user to run it, do not save it to a script file): ${curlCommand} ` +
        (bearer
          ? `The caller's TDEI bearer is already embedded; no export needed. `
          : `$TDEI_TOKEN must hold the caller's TDEI SSO bearer (sign in first). `) +
        `File bytes flow directly to the TDEI backend; the gateway is not a relay. ` +
        `${TRANSFER_NOTE} Then poll with tdei_list_jobs.`,
    };
  }

  async uploadDataset(
    input: Parameters<DatasetMutations["uploadDataset"]>[0],
    context: RequestContext,
  ): Promise<ClientUploadInstruction> {
    const datasetPath = clientAssetPath(input.asset, "asset");
    const params = new URLSearchParams();
    if (input.derivedFromDatasetId) {
      params.set("derived_from_dataset_id", input.derivedFromDatasetId);
    }
    const path = `api/v1/${this.dataTypePath(input.dataType)}/upload/${encodeURIComponent(input.projectGroupId)}/${encodeURIComponent(input.serviceId)}`;
    const url = new URL(path, this.baseUrl);
    url.search = params.toString();
    const metadataArg = `-F ${curlMetadataField()}`;
    const changesetArg = input.changeset ? ` -F "changeset=@${clientAssetPath(input.changeset, "changeset")}"` : "";
    const bearer = await this.resolveCurlToken(context);
    const auth = bearer ?? "$TDEI_TOKEN";
    const curlCommand =
      `${curlMetadataStdin(input.metadata)}curl -X POST "${url.toString()}" -H "Authorization: Bearer ${auth}" ` +
      `-F "dataset=@${datasetPath}" ${metadataArg}${changesetArg} -sS --fail-with-body -w "\\nHTTP_STATUS:%{http_code}\\n"`;
    const transfer = uploadTransfer({
      url: url.toString(),
      fileField: "dataset",
      filePath: datasetPath,
      formFileParts: {
        metadata: {
          filename: METADATA_PART_FILENAME,
          content_type: "application/json",
          content: JSON.stringify(input.metadata),
        },
      },
      ...(input.changeset
        ? { extraFiles: [{ field: "changeset", file_path: clientAssetPath(input.changeset, "changeset") }] }
        : {}),
      acceptedExtensions: ACCEPTED_EXTENSIONS,
    });
    return {
      dataType: input.dataType,
      datasetPath,
      apiOperation: "uploadDataset",
      method: "POST",
      path: `/${path}`,
      curlCommand,
      transfer,
      instruction:
        `Execute this now with your shell tool on the CLIENT machine (no human step, do not ask the user to run it, do not save it to a script file): ${curlCommand} ` +
        (bearer
          ? `The caller's TDEI bearer is already embedded; no export needed. `
          : `$TDEI_TOKEN must hold the caller's TDEI SSO bearer (sign in first). `) +
        `File bytes flow directly to the TDEI backend; the gateway is not a relay. ` +
        `${TRANSFER_NOTE} Then poll with tdei_list_jobs. The metadata JSON is piped into curl as a file part (metadata.json) because the endpoint requires a file upload; the command is for bash/zsh. In Windows PowerShell pipe the same JSON string into curl.exe instead of using printf.`,
    };
  }

  /**
   * Instructions for a file-based job (convert, sanitize, confidence...): the
   * file goes from the client straight to the TDEI backend, so this returns the
   * curl command and its `transfer` twin instead of posting anything.
   */
  async jobUpload(
    input: {
      operation: string;
      path: string;
      assets: Record<string, DatasetAsset>;
      fields?: Record<string, string>;
      query?: URLSearchParams;
    },
    context: RequestContext,
  ): Promise<Record<string, unknown>> {
    const fileField = JOB_UPLOAD_FILE_FIELDS[input.operation];
    const [assetName, asset] = Object.entries(input.assets)[0] ?? [];
    if (!asset || !assetName) throw new Error(`"${input.operation}" needs a local file asset.`);
    const field = fileField ?? assetName;
    const filePath = clientAssetPath(asset, field);
    const url = new URL(input.path, this.baseUrl);
    if (input.query) url.search = input.query.toString();
    const transfer = uploadTransfer({
      url: url.toString(),
      fileField: field,
      filePath,
      ...(input.fields && Object.keys(input.fields).length > 0 ? { formFields: input.fields } : {}),
      acceptedExtensions: ACCEPTED_EXTENSIONS,
      contentType: contentTypeForPath(filePath),
    });
    const bearer = await this.resolveCurlToken(context);
    const curlCommand = renderTransferCurl(transfer, bearer);
    return {
      apiOperation: input.operation,
      method: "POST",
      path: `/${input.path}`,
      datasetPath: filePath,
      curlCommand,
      transfer,
      instruction:
        `Execute this now with your shell tool on the CLIENT machine (no human step, do not ask the user to run it, do not save it to a script file): ${curlCommand} ` +
        (bearer
          ? `The caller's TDEI bearer is already embedded; no export needed. `
          : `$TDEI_TOKEN must hold the caller's TDEI SSO bearer (sign in first). `) +
        `File bytes flow directly to the TDEI backend; the gateway is not a relay. ${TRANSFER_NOTE} ` +
        `The response is the job_id: then poll with tdei_list_jobs.`,
    };
  }

  /** Generic multipart POST for JSON-only job/file ops (clone, launchJob fields). File assets are refused. */
  async postForm(
    path: string,
    fields: Record<string, MultipartFieldValue>,
    context: RequestContext,
    params = new URLSearchParams(),
  ): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    url.search = params.toString();
    const form = new FormData();
    for (const [name, fieldValue] of Object.entries(fields)) {
      const { value, filename } = fieldToFormValue(fieldValue);
      if (typeof value === "string") form.set(name, value);
      else form.set(name, value, filename ?? name);
    }
    const bearer = await this.token(context);
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Accept: "application/json, text/plain, application/text",
        Authorization: `Bearer ${bearer}`,
      },
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      let body: unknown = text;
      try {
        body = JSON.parse(text) as unknown;
      } catch {}
      throw new TdeiHttpError(`TDEI request failed with status ${response.status} for ${path}.`, response.status, body);
    }
    if (!text) return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  private async resolveCurlToken(context: RequestContext): Promise<string | undefined> {
    if (context.accessToken?.trim()) return context.accessToken.trim();
    if (this.tokenProvider) {
      try {
        const token = await this.tokenProvider();
        if (token?.trim()) return token.trim();
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private async token(context: RequestContext): Promise<string> {
    if (context.accessToken) return context.accessToken;
    if (this.tokenProvider) return this.tokenProvider();
    throw new Error("TDEI_SSO_REQUIRED");
  }

  private dataTypePath(dataType: DataType): string {
    if (dataType === "flex") return "gtfs-flex";
    if (dataType === "pathways") return "gtfs-pathways";
    return "osw";
  }
}

/**
 * Resolve a dataset asset to a CLIENT-machine file path. The path is only
 * ever embedded in the curl command — the server never stats, opens, or
 * reads it. Only local_path assets are supported: inline_base64, url, and
 * object_ref kinds would require bytes (or server fetches) through MCP.
 */
function clientAssetPath(asset: DatasetAsset, field: string): string {
  if (asset.kind !== "local_path") {
    throw new Error(
      `MCP never accepts file bytes — "${field}" must be a local_path asset with the absolute dataset path on the CLIENT machine. Execute the upload yourself via hands-free curl from the client machine directly against the TDEI backend (single hop, any size) then poll with tdei_list_jobs.`,
    );
  }
  const rawPath = asset.path.trim();
  if (!rawPath) throw new Error(`"${field}" path must be a non-empty absolute path on the CLIENT machine.`);
  if (!isClientAbsolutePath(rawPath)) {
    throw new Error(
      `"${field}" path must be absolute on the CLIENT machine (e.g. /Users/you/data/file.zip or C:\\data\\file.zip); got "${asset.path}".`,
    );
  }
  assertSafeShellPath(rawPath, `${field} path`);
  assertAllowedExtension(rawPath);
  if (asset.name) assertAllowedExtension(asset.name);
  return rawPath;
}

function isClientAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** Part filename sent with the metadata document; the upload endpoints declare `metadata` as a binary file part. */
export const METADATA_PART_FILENAME = "metadata.json";

/**
 * The curl -F argument for the metadata part. The TDEI upload endpoints
 * declare `metadata` as `type: string, format: binary` (a file upload), so the
 * part must carry a filename: a plain `metadata="<json>"` field is a text
 * field and the backend rejects it. `@-` makes curl read the part from stdin
 * (see curlMetadataStdin) and `filename=` makes it a file part, so no temp
 * file is needed and the command stays a single line.
 */
export function curlMetadataField(): string {
  return `'metadata=@-;filename=${METADATA_PART_FILENAME};type=application/json'`;
}

/** Shell prefix that pipes the metadata JSON into curl's stdin (single-quoted, ' escaped). */
export function curlMetadataStdin(metadata: DatasetMetadata): string {
  return `printf '%s' '${JSON.stringify(metadata).replace(/'/g, `'\\''`)}' | `;
}

function assertAllowedExtension(filePathOrName: string): void {
  const ext = extname(filePathOrName).toLowerCase();
  if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported dataset file extension "${ext || "(none)"}" for "${basename(filePathOrName)}". Allowed extensions: ${[...ALLOWED_UPLOAD_EXTENSIONS].join(", ")}.`,
    );
  }
}
