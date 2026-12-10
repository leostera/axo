#!/usr/bin/env -S node --import tsx
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildJsonSchema } from "./schema.ts";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "managed-agents.schema.json");
const rendered = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
writeFileSync(outPath, rendered, "utf8");
console.log(`wrote ${outPath}`);
