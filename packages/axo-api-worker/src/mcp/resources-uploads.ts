import {
  ASSET_LIMITS,
  assetHexSchema,
  assetNameSchema,
  assetTypeOf,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  WEBVIEW_LIMITS,
  type Asset,
  type AssetList,
} from "@axo/protocol";
import type { AxoAssetsDO } from "../assets/assets-do";
import { assetKey, assetsDOName } from "../assets/keys";
import type { Commit, Removal, Reservation, ReserveInput } from "../assets/reservation";
import { publicWidgetKey } from "../assets/widgets";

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

export const WIDGET_CREATE_TOOL_NAME = "widget_create" as const;

export const FILE_TOOL_NAMES = new Set([
  "files_upload_prepare",
  "files_list",
  "files_delete",
  WIDGET_CREATE_TOOL_NAME,
]);

/** Max inline bytes returned by `resources/read` to stay well inside JSON-RPC payload bounds. */
const MAX_INLINE_READ_BYTES = 4 * 1024 * 1024;

const TEXT_MIME_PREFIXES = ["text/", "application/json"];

const WIDGET_CREATE_DESCRIPTION = [
  "Create and store a sandboxed interactive HTML widget (MCP App, text/html;profile=mcp-app) in this Axo account.",
  "By default (public: true), publishes an unlisted standalone link at /w/<sha256> readable by anyone with the link; never put private secrets in public widgets (pass public: false to keep a widget private to this account).",
  "Design for phone, tablet and desktop with visible keyboard focus, usable touch controls, and responsive container layout.",
  "Use host CSS variables (--fg, --bg, --muted, --accent, --border, --font, --mono, --radius) and MCP Apps --color-* tokens, keeping >=4.5:1 text contrast in light and dark themes and respecting reduced motion.",
  "Inline your own code; load external libraries only from https://cdn.jsdelivr.net. Returns ui://axo/widget/<sha256> and _meta.ui.resourceUri.",
].join(" ");

export type AssetsMcpEnv = {
  AXO_ASSETS?: R2Bucket;
};

type AssetsStub = Pick<AxoAssetsDO, "head" | "list" | "remove"> & {
  reserve?(accountId: string, input: ReserveInput): Promise<Reservation>;
  commit?(accountId: string, hash: string, version: number, stored: boolean): Promise<Commit>;
  publishWidget?(accountId: string, hostId: string, hash: string): Promise<"published" | "missing" | "quota">;
};

export type FileToolCallResult = {
  content?: Array<Record<string, unknown>>;
  structuredContent: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
};

/** RPC results arrive as proxies in workerd; clone to plain JSON data before returning. */
function plain<T>(value: T): T {
  return value === null || value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function sha256Hex(digest: ArrayBuffer): string {
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function widgetFileName(title: string): string {
  const cleaned = title.replace(/[\\/\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const candidate = `${cleaned || "widget"}.html`;
  return assetNameSchema.safeParse(candidate).success ? candidate : "widget.html";
}

function formatWidgetSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
    {
      name: WIDGET_CREATE_TOOL_NAME,
      description: WIDGET_CREATE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          html: {
            type: "string",
            minLength: 1,
            description: `Self-contained HTML document or fragment (1 byte to ${WEBVIEW_LIMITS.inlineBytes} bytes UTF-8).`,
          },
          title: {
            type: "string",
            minLength: 1,
            maxLength: WEBVIEW_LIMITS.titleChars,
            description: 'Caption shown above the widget (1..120 chars, default "Widget").',
          },
          alt: {
            type: "string",
            minLength: 1,
            maxLength: WEBVIEW_LIMITS.altChars,
            description: "Accessible description of what the widget shows (1..2000 chars, defaults to title).",
          },
          height: {
            type: "integer",
            minimum: WEBVIEW_LIMITS.minReservedHeight,
            maximum: WEBVIEW_LIMITS.maxReservedHeight,
            description: `Initial height in CSS pixels before the widget reports its own height (${WEBVIEW_LIMITS.minReservedHeight}..${WEBVIEW_LIMITS.maxReservedHeight}, default ${WEBVIEW_LIMITS.defaultHeight}).`,
          },
          public: {
            type: "boolean",
            description: "Publish an unlisted public standalone link at /w/<sha256> (default true). Pass false to keep private to this account.",
          },
        },
        required: ["html"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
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
  env: AssetsMcpEnv,
  accountId: string,
  clientId: string,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ExecutionContext,
): Promise<FileToolCallResult> {
  const stub = assetsStub(ctx, accountId);
  if (!stub) {
    return {
      isError: true,
      structuredContent: { error: { code: "unavailable", message: "Account asset storage is unavailable" } },
    };
  }
  const origin = new URL(requestUrl).origin;

  if (toolName === WIDGET_CREATE_TOOL_NAME) {
    return handleWidgetCreate(origin, env, stub, accountId, clientId, args);
  }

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

async function handleWidgetCreate(
  origin: string,
  env: AssetsMcpEnv,
  stub: AssetsStub,
  accountId: string,
  clientId: string,
  args: Record<string, unknown>,
): Promise<FileToolCallResult> {
  if (typeof args.html !== "string") {
    return {
      isError: true,
      structuredContent: { error: { code: "invalidInput", message: "widget_create requires html as a string" } },
    };
  }
  if (args.html.includes("\0")) {
    return {
      isError: true,
      structuredContent: { error: { code: "invalidInput", message: "widget_create html must be valid UTF-8 text without NUL bytes" } },
    };
  }
  if (args.html.trim().length === 0) {
    return {
      isError: true,
      structuredContent: { error: { code: "invalidInput", message: "widget_create html must not be empty" } },
    };
  }
  if (args.html.length > WEBVIEW_LIMITS.inlineBytes) {
    return {
      isError: true,
      structuredContent: {
        error: {
          code: "invalidInput",
          message: `widget_create html exceeds ${WEBVIEW_LIMITS.inlineBytes} bytes`,
        },
      },
    };
  }
  const bytes = new TextEncoder().encode(args.html);
  if (bytes.byteLength > WEBVIEW_LIMITS.inlineBytes) {
    return {
      isError: true,
      structuredContent: {
        error: {
          code: "invalidInput",
          message: `widget_create html exceeds ${WEBVIEW_LIMITS.inlineBytes} bytes (got ${bytes.byteLength} bytes)`,
        },
      },
    };
  }

  let title = "Widget";
  if (args.title !== undefined) {
    if (typeof args.title !== "string") {
      return {
        isError: true,
        structuredContent: { error: { code: "invalidInput", message: "widget_create title must be a string" } },
      };
    }
    const trimmed = args.title.trim();
    if (trimmed.length === 0 || trimmed.length > WEBVIEW_LIMITS.titleChars) {
      return {
        isError: true,
        structuredContent: {
          error: {
            code: "invalidInput",
            message: `widget_create title must be 1 to ${WEBVIEW_LIMITS.titleChars} characters`,
          },
        },
      };
    }
    title = trimmed;
  }

  let alt = title;
  if (args.alt !== undefined) {
    if (typeof args.alt !== "string") {
      return {
        isError: true,
        structuredContent: { error: { code: "invalidInput", message: "widget_create alt must be a string" } },
      };
    }
    const trimmed = args.alt.trim();
    if (trimmed.length === 0 || trimmed.length > WEBVIEW_LIMITS.altChars) {
      return {
        isError: true,
        structuredContent: {
          error: {
            code: "invalidInput",
            message: `widget_create alt must be 1 to ${WEBVIEW_LIMITS.altChars} characters`,
          },
        },
      };
    }
    alt = trimmed;
  }

  let height: number = WEBVIEW_LIMITS.defaultHeight;
  if (args.height !== undefined) {
    if (
      typeof args.height !== "number" ||
      !Number.isInteger(args.height) ||
      args.height < WEBVIEW_LIMITS.minReservedHeight ||
      args.height > WEBVIEW_LIMITS.maxReservedHeight
    ) {
      return {
        isError: true,
        structuredContent: {
          error: {
            code: "invalidInput",
            message: `widget_create height must be an integer from ${WEBVIEW_LIMITS.minReservedHeight} to ${WEBVIEW_LIMITS.maxReservedHeight}`,
          },
        },
      };
    }
    height = args.height;
  }

  let isPublic = true;
  if (args.public !== undefined) {
    if (typeof args.public !== "boolean") {
      return {
        isError: true,
        structuredContent: { error: { code: "invalidInput", message: "widget_create public must be a boolean" } },
      };
    }
    isPublic = args.public;
  }

  if (!env.AXO_ASSETS || typeof stub.reserve !== "function" || typeof stub.commit !== "function") {
    return {
      isError: true,
      structuredContent: { error: { code: "unavailable", message: "Account asset storage is unavailable" } },
    };
  }
  if (isPublic && typeof stub.publishWidget !== "function") {
    return {
      isError: true,
      structuredContent: { error: { code: "unavailable", message: "Widget publication is unavailable" } },
    };
  }

  const sha256 = sha256Hex(await crypto.subtle.digest("SHA-256", bytes));
  const fileName = widgetFileName(title);
  const createdBy = `mcp:${clientId || "remote"}`;
  let reservation: Reservation;
  try {
    reservation = plain(
      await stub.reserve(accountId, {
        hash: sha256,
        size: bytes.byteLength,
        type: "text/html",
        name: fileName,
        createdBy,
      }),
    );
  } catch {
    return {
      isError: true,
      structuredContent: { error: { code: "storageFailed", message: "The widget reservation could not be completed; try again" } },
    };
  }

  let storedAsset: Asset;
  if (reservation.answer === "exists") {
    if (reservation.asset.mimeType !== "text/html") {
      return {
        isError: true,
        structuredContent: {
          error: {
            code: "conflict",
            message: `Content sha256:${sha256} is already stored with MIME type ${reservation.asset.mimeType}; delete it or change the HTML content`,
          },
        },
      };
    }
    storedAsset = reservation.asset;
  } else if (reservation.answer === "busy") {
    return {
      isError: true,
      structuredContent: { error: { code: "busy", message: "The same widget is being stored or deleted right now; try again" } },
    };
  } else if (reservation.answer === "quota") {
    return {
      isError: true,
      structuredContent: { error: { code: "quota", message: "The account's assets are full" } },
    };
  } else {
    let stored = false;
    try {
      const object = await env.AXO_ASSETS.put(assetKey(accountId, sha256), bytes, {
        sha256,
        httpMetadata: { contentType: "text/html" },
      });
      stored = object !== null && object.size === bytes.byteLength;
    } catch {
      stored = false;
    }
    let commit: Commit;
    try {
      commit = plain(await stub.commit(accountId, sha256, reservation.version, stored));
    } catch {
      return {
        isError: true,
        structuredContent: { error: { code: "storageFailed", message: "The widget could not be committed; try again" } },
      };
    }
    if (!commit.ok) {
      return {
        isError: true,
        structuredContent: { error: { code: "storageFailed", message: "The widget could not be stored; try again" } },
      };
    }
    storedAsset = commit.asset;
  }

  let effectivePublic = isPublic;
  if (isPublic) {
    let published: "published" | "missing" | "quota";
    try {
      published = await stub.publishWidget!(accountId, createdBy, sha256);
    } catch {
      return {
        isError: true,
        structuredContent: { error: { code: "publishFailed", message: "The widget was stored but public publication failed" } },
      };
    }
    if (published === "quota") {
      return {
        isError: true,
        structuredContent: { error: { code: "quota", message: "The account's public widgets are full" } },
      };
    }
    if (published !== "published") {
      return {
        isError: true,
        structuredContent: { error: { code: "publishFailed", message: "The widget was stored but public publication could not be confirmed" } },
      };
    }
  } else if (typeof env.AXO_ASSETS.head === "function") {
    try {
      effectivePublic = (await env.AXO_ASSETS.head(publicWidgetKey(sha256))) !== null;
    } catch {
      effectivePublic = false;
    }
  }

  const uri = `axo://assets/${sha256}`;
  const uiUri = `ui://axo/widget/${sha256}`;
  const url = `${origin}/w/${sha256}`;
  const fetchUrl = `${origin}/api/v1/account/assets/${sha256}`;
  const publicFetchUrl = `${origin}/api/public-widgets/${sha256}`;
  const summaryNote = !isPublic && effectivePublic ? " (already published publicly)" : "";

  return {
    content: [
      {
        type: "text",
        text: `Shown "${title}" (${formatWidgetSize(storedAsset.size)}): ${url}${summaryNote}`,
      },
      {
        type: "resource_link",
        uri: uiUri,
        name: fileName,
        title,
        description: alt,
        mimeType: MCP_APPS_MIME_TYPE,
      },
    ],
    structuredContent: {
      webview: 1,
      asset: storedAsset.asset,
      sha256,
      title,
      alt,
      height,
      size: storedAsset.size,
      mimeType: MCP_APPS_MIME_TYPE,
      uri,
      uiUri,
      url,
      fetchUrl,
      ...(effectivePublic ? { publicFetchUrl } : {}),
      public: effectivePublic,
    },
    _meta: {
      ui: {
        resourceUri: uiUri,
      },
    },
  };
}
