import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";
import { expect } from "vitest";
import { toConformTo } from "vitest-spock";
import { setupNodeSpock } from "vitest-spock/node";
// @ts-ignore JS helper
import { ensureSpock } from "../tools/spock/ensure-spock.mjs";

// Register on the test environment's expect, not just the one imported by the Node transport.
const spockBin = resolve(process.env.SPOCK_BIN ?? ensureSpock());
accessSync(spockBin, constants.X_OK); // Do not silently fall back to a different global checker.
setupNodeSpock({ spockBin, onMissingBinary: "fail" });
expect.extend({ toConformTo });
