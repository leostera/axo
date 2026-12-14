import {
  ASSET_LIMITS,
  assetHexSchema,
  assetNameSchema,
  assetTypeOf,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  type Asset,
  type AssetList,
} from "@axo/protocol";
import type { AxoAssetsDO } from "../assets/assets-do";
import { assetKey, assetsDOName } from "../assets/keys";
import type { Removal } from "../assets/reservation";

/**
 * Standard MCP Resources (`resources/list`, `resources/templates/list`, `resources/read`),
 * MCP Apps (`io.modelcontextprotocol/ui` `ui://axo/widget/<sha256>`), and out-of-band
 * content-addressed file uploads (`dev.leostera.mcp/file-uploads`) backed by `AxoAssetsDO` + R2.
 */

export const FILE_UPLOADS_EXTENSION_ID = "dev.leostera.mcp/file-uploads" as const;
export const MCP_UI_EXTENSION_ID = MCP_APPS_EXTENSION_ID;

export const FILE_UPLOADS_CAPABILITIES = {
  version: "2026-12-13",
  hashAlgorithm: "sha256",
  maxAssetBytes: ASSET_LIMITS.assetBytes,
  singlePutBytes: ASSET_LIMITS.singlePutBytes,
  uploadPartBytes: ASSET_LIMITS.uploadPartBytes,
  uriTemplate: "axo://assets/{sha256}",
  uiUriTemplate: "ui://axo/widget/{sha256}",
} as const;

export const MCP_UI_CAPABILITIES = {
  mimeTypes: [MCP_APPS_MIME_TYPE],
} as const;

export const FILE_TOOL_NAMES = new Set([
  "files_upload_prepare",
  "files_list",
  "files_delete",
]);

/** Max inline bytes returned by `resources/read` to stay well inside JSON-RPC payload bounds. */
const MAX_INLINE_READ_BYTES = 4 * 1024 * 1024;

const TEXT_MIME_PREFIXES = ["text/", "application/json"];

export type AssetsMcpEnv = {
  AXO_ASSETS?: R2Bucket;
};

type AssetsStub = Pick<AxoAssetsDO, "head" | "list" | "remove">;

function assetsStub(ctx: ExecutionContext, accountId: string): AssetsStub | null {
  const exports = ctx.exports as unknown as {
    AxoAssetsDO?: { getByName(name: string): AssetsStub };
  };
  return exports.AxoAssetsDO ? exports.AxoAssetsDO.getByName(assetsDOName(accountId)) : null;
}

export function fleetFileToolDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      name: "files_upload_prepare",
      description:
        "Prepare an out-of-band SHA-256 content-addressed file upload (up to 5 GiB) to this Axo account. Returns status='exists' if already stored (deduplicated), or upload endpoint metadata for direct PUT (<= 100 MiB) or multipart upload using the caller's Bearer token.",
      inputSchema: {
        type: "object",
        properties: {
          sha256: {
            type: "string",
            pattern: "^[0-9a-f]{64}$",
            description: "Lowercase hex SHA-256 digest of the file bytes.",
          },
          size: {
            type: "integer",
            minimum: 1,
            maximum: ASSET_LIMITS.assetBytes,
            description: "Exact byte length of the file.",
          },
          mimeType: {
            type: "string",
            description: "MIME type (e.g. image/png, application/pdf, text/html, text/plain).",
          },
          name: {
            type: "string",
            minLength: 1,
            maxLength: ASSET_LIMITS.nameBytes,
            description: "Display file name (no slashes or control characters).",
          },
        },
        required: ["sha256", "size", "name"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: "files_list",
      description: "List uploaded files and widgets on this Axo account, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          before: { type: "integer", minimum: 1, description: "Pagination cursor (createdAt Unix ms)." },
          limit: { type: "integer", minimum: 1, maximum: ASSET_LIMITS.pageSize },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: "files_delete",
      description: "Delete an uploaded account file by its SHA-256 digest and optimistic version.",
      inputSchema: {
        type: "object",
        properties: {
          sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
          version: { type: "integer", minimum: 1 },
        },
        required: ["sha256", "version"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
  ];
}

export function resourceTemplatesResult(): { resourceTemplates: Array<Record<string, unknown>> } {
  return {
    resourceTemplates: [
      {
        uriTemplate: "axo://assets/{sha256}",
        name: "Axo account file",
        description: "Content-addressed file stored in this Axo account (R2 CAS).",
      },
      {
        uriTemplate: "ui://axo/widget/{sha256}",
        name: "Axo MCP App widget",
        description: "Sandboxed interactive HTML MCP App resource (`io.modelcontextprotocol/ui`).",
        mimeType: MCP_APPS_MIME_TYPE,
      },
    ],
  };
}

function assetHex(asset: Asset): string {
  return asset.asset.startsWith("sha256:") ? asset.asset.slice(7) : asset.asset;
}

function assetToResource(asset: Asset): Record<string, unknown> {
  const hash = assetHex(asset);
  const isWidget = asset.mimeType === "text/html";
  return {
    uri: isWidget ? `ui://axo/widget/${hash}` : `axo://assets/${hash}`,
    name: asset.name,
    description: `${asset.mimeType} (${asset.size} bytes)`,
    mimeType: isWidget ? MCP_APPS_MIME_TYPE : asset.mimeType,
    size: asset.size,
  };
}

export async function handleResourcesList(
  accountId: string,
  params: Record<string, unknown>,
  ctx: ExecutionContext,
): Promise<{ resources: Array<Record<string, unknown>>; nextCursor?: string }> {
  const stub = assetsStub(ctx, accountId);
  if (!stub) return { resources: [] };
  const rawCursor = typeof params.cursor === "string" ? Number(params.cursor) : null;
  const before = rawCursor !== null && Number.isSafeInteger(rawCursor) && rawCursor > 0 ? rawCursor : null;
  const list: AssetList = await stub.list(accountId, before, ASSET_LIMITS.pageSize);
  return {
    resources: list.assets.map(assetToResource),
    ...(list.next ? { nextCursor: list.next } : {}),
  };
}

export type ResourceReadOutcome =
  | { ok: true; contents: Array<Record<string, unknown>> }
  | { ok: false; code: number; message: string };

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function handleResourceRead(
  env: AssetsMcpEnv,
  accountId: string,
  uri: string,
  ctx: ExecutionContext,
): Promise<ResourceReadOutcome> {
  const assetMatch = /^axo:\/\/assets\/([0-9a-f]{64})$/.exec(uri);
  const widgetMatch = /^ui:\/\/axo\/widget\/([0-9a-f]{64})$/.exec(uri);
  const hash = assetMatch?.[1] ?? widgetMatch?.[1];
  const isUiResource = Boolean(widgetMatch);
  if (!hash) {
    return { ok: false, code: -32602, message: `Unsupported or malformed resource URI: ${uri}` };
  }
  const stub = assetsStub(ctx, accountId);
  if (!stub || !env.AXO_ASSETS) {
    return { ok: false, code: -32603, message: "Account asset storage is unavailable" };
  }
  const asset = await stub.head(accountId, hash);
  if (!asset) {
    return { ok: false, code: -32002, message: `Resource not found: ${uri}` };
  }
  if (isUiResource && asset.mimeType !== "text/html") {
    return { ok: false, code: -32602, message: `Resource ${uri} is not an HTML MCP App widget` };
  }
  if (asset.size > MAX_INLINE_READ_BYTES) {
    return {
      ok: false,
      code: -32602,
      message: `Resource exceeds ${MAX_INLINE_READ_BYTES} bytes inline limit; download via /api/v1/account/assets/${hash}`,
    };
  }
  const object = await env.AXO_ASSETS.get(assetKey(accountId, hash));
  if (!object) {
    return { ok: false, code: -32002, message: `Resource bytes missing: ${uri}` };
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (isUiResource) {
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: MCP_APPS_MIME_TYPE,
          text: new TextDecoder().decode(bytes),
          _meta: {
            ui: {
              csp: {
                resourceDomains: ["https://cdn.jsdelivr.net"],
                connectDomains: ["https://cdn.jsdelivr.net"],
              },
              prefersBorder: true,
            },
          },
        },
      ],
    };
  }
  const isText = TEXT_MIME_PREFIXES.some((prefix) => asset.mimeType.startsWith(prefix));
  if (isText) {
    return {
      ok: true,
      contents: [{ uri, mimeType: asset.mimeType, text: new TextDecoder().decode(bytes) }],
    };
  }
  return {
    ok: true,
    contents: [{ uri, mimeType: asset.mimeType, blob: toBase64(bytes) }],
  };
}

export async function handleFileToolCall(
  requestUrl: string,
  accountId: string,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ExecutionContext,
): Promise<{ structuredContent: Record<string, unknown>; isError?: boolean }> {
  const stub = assetsStub(ctx, accountId);
  if (!stub) {
    return {
      isError: true,
      structuredContent: { error: { code: "unavailable", message: "Account asset storage is unavailable" } },
    };
  }
  const origin = new URL(requestUrl).origin;

  if (toolName === "files_upload_prepare") {
    const hashParsed = assetHexSchema.safeParse(args.sha256);
    const nameParsed = assetNameSchema.safeParse(args.name);
    const size = typeof args.size === "number" ? args.size : NaN;
    if (!hashParsed.success || !nameParsed.success || !Number.isInteger(size) || size < 1 || size > ASSET_LIMITS.assetBytes) {
      return {
        isError: true,
        structuredContent: { error: { code: "invalidInput", message: "files_upload_prepare requires valid sha256, integer size, and file name" } },
      };
    }
    const sha256 = hashParsed.data;
    const name = nameParsed.data;
    const mimeType = assetTypeOf(typeof args.mimeType === "string" ? args.mimeType : null);
    const uri = `axo://assets/${sha256}`;
    const uiUri = mimeType === "text/html" ? `ui://axo/widget/${sha256}` : undefined;
    const existing = await stub.head(accountId, sha256);
    if (existing) {
      return {
        structuredContent: {
          status: "exists",
          uri,
          ...(uiUri ? { uiUri } : {}),
          assetRef: `sha256:${sha256}`,
          asset: existing,
        },
      };
    }
    const multipart = size > ASSET_LIMITS.singlePutBytes;
    const upload = multipart
      ? {
          method: "MULTIPART" as const,
          initUrl: `${origin}/api/v1/account/assets/${sha256}/uploads`,
          partSizeBytes: ASSET_LIMITS.uploadPartBytes,
          requiredHeaders: {
            "Content-Type": mimeType,
            "X-Axo-Asset-Name": encodeURIComponent(name),
          },
          initBody: { size },
        }
      : {
          method: "PUT" as const,
          url: `${origin}/api/v1/account/assets/${sha256}`,
          requiredHeaders: {
            "Content-Type": mimeType,
            "Content-Length": String(size),
            "X-Axo-Asset-Name": encodeURIComponent(name),
          },
        };
    return {
      structuredContent: {
        status: "ready",
        uri,
        ...(uiUri ? { uiUri } : {}),
        assetRef: `sha256:${sha256}`,
        sha256,
        size,
        mimeType,
        name,
        upload,
      },
    };
  }

  if (toolName === "files_list") {
    const before = typeof args.before === "number" && Number.isSafeInteger(args.before) && args.before > 0 ? args.before : null;
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : ASSET_LIMITS.pageSize;
    const list = await stub.list(accountId, before, limit);
    return {
      structuredContent: {
        files: list.assets.map((asset) => {
          const hash = assetHex(asset);
          return {
            ...asset,
            sha256: hash,
            uri: `axo://assets/${hash}`,
            ...(asset.mimeType === "text/html" ? { uiUri: `ui://axo/widget/${hash}` } : {}),
          };
        }),
        nextCursor: list.next,
        usage: list.usage,
      },
    };
  }

  if (toolName === "files_delete") {
    const hashParsed = assetHexSchema.safeParse(args.sha256);
    const version = typeof args.version === "number" ? args.version : NaN;
    if (!hashParsed.success || !Number.isInteger(version) || version < 1) {
      return {
        isError: true,
        structuredContent: { error: { code: "invalidInput", message: "files_delete requires valid sha256 and positive integer version" } },
      };
    }
    const outcome: Removal = await stub.remove(accountId, hashParsed.data, version);
    if (outcome !== "deleted") {
      return {
        isError: true,
        structuredContent: { error: { code: outcome, message: `Unable to delete asset (${outcome})` } },
      };
    }
    return {
      structuredContent: { deleted: true, sha256: hashParsed.data, version },
    };
  }

  return {
    isError: true,
    structuredContent: { error: { code: "unknownTool", message: `Unknown file tool: ${toolName}` } },
  };
}
