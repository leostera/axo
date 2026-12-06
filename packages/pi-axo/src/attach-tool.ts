import { isAbsolute, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { attachmentLine, parseAttachments } from "./attachments.js";
import { callAxod } from "./axod-client.js";

/** The agent's `attach` tool (RFD0095). Kept apart from attachments.ts, which the Worker's share
 * tests import without Pi's runtime. */
export function registerAttachTool(pi: ExtensionAPI, socket: string, sessionId: string): void {
  pi.registerTool({
    name: "attach",
    label: "Attach file",
    description: "Attach a file from this Session's folder to the conversation as a private asset. Attaching never publishes it.",
    parameters: Type.Object({ path: Type.String({ minLength: 1, description: "A file path relative to the Session folder, or an absolute path inside it. Up to 5 GiB." }) }),
    async execute(_id, { path }, signal, _onUpdate, context) {
      // Don't lexically collapse '..' before the daemon resolves symlinks.
      const absolute = isAbsolute(path) ? path : `${context.cwd}${sep}${path}`;
      if (/[\p{Cc}\u2028\u2029]/u.test(absolute)) throw new Error("The attachment path must fit on one line.");
      const reply = await callAxod(socket, "axo.session.attachment.store", { sessionId, path }, 0, signal);
      const stored = reply && typeof reply === "object" ? parseAttachments([{ ...reply, path: absolute }])?.[0] : null;
      if (!stored) throw new Error("Axo did not return a valid attachment.");
      return { content: [{ type: "text", text: attachmentLine(stored) }], details: {} };
    },
  });
}
