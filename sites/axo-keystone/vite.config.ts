import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  plugins: [cloudflare({ types: { generate: command !== "build" } })],
  build: {
    target: "es2022",
  },
}));
