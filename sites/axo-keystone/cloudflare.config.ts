import { defineConfig } from "cf/config";
import { keystone } from "keystonedb/cloudflare";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  accountId: "0f436d2aabf1f872be90b8dd9d5715e6",
  worker: keystone({
    name: isPreview ? "axo-keystone-preview" : "axo-keystone",
    entrypoint,
    compatibilityDate: "2026-10-16",
    observability: {
      enabled: true,
      traces: { enabled: false },
    },
  }),
}));
