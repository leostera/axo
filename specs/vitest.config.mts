import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["specs/**/*.spock.test.ts"], setupFiles: ["./specs/spock.setup.ts"] },
});
