/**
 * The bindings this Worker uses, for its own typecheck. The site that deploys it declares them in
 * its cloudflare.config.ts, and the site's typecheck reads this Worker's source with the Env
 * inferred from that file, so a binding used here and missing there fails it.
 */
interface Env {
  /** Every account's assets, under accounts/<accountId>/<sha256> (RFD0030). */
  AXO_ASSETS: R2Bucket;
  /** Shared conversations' snapshots. */
  PUBLIC_SESSIONS: R2Bucket;
  /** Runs scripts in Dynamic Workers (RFD0016). */
  LOADER: WorkerLoader;
  /** Private KeystoneDB Worker for per-account durable agent inboxes and read receipts. */
  KEYSTONE?: {
    open(table: string, options?: { readonly colocationDepth?: number }): import("./mcp/inbox").KeystoneInboxTable;
  };
  OAUTH_CLIENT_ID: string;
  OAUTH_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  /** The current key and the one being rotated out (RFD0076); without it, SESSION_SECRET is the only key. */
  SECRET_KEYS?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

// The Worker runs on workerd, but the combined Worker/Node test typecheck also includes DOM Crypto.
interface Crypto {
  DigestStream: typeof DigestStream;
}

declare namespace Cloudflare {
  /** `ctx.exports`: this Worker's module is the site's main module, which re-exports it. */
  interface GlobalProps {
    mainModule: typeof import("./index");
    durableNamespaces:
      | "AxoAccountDirectory"
      | "AxoAssetsDO"
      | "AxoClientDO"
      | "AxoHostDO"
      | "AxoIdentityIndex"
      | "AxoPairingIndex"
      | "AxoPairingRateLimit"
      | "AxoPushRegistry"
      | "AxoSessionDO"
      | "AxoWhatsAppDO";
  }
}
