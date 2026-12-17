import { maxMessageBytes, type ChatWorkbench } from "./workbench.ts";
import { decodeVoiceRecording } from "./voice-recording.ts";
import { assistantPrompt } from "./assistant.ts";
import { assistantPath } from "./route.ts";

type Delivery = "waiting" | "busy" | "draft" | "sent" | "failed";
type Receive = (id: string, text: string, wav?: string) => Promise<Delivery>;
declare global {
  interface Window { axoAssistantVoice?: Receive }
}

/** Native dictation enters only the signed-in assistant in the dedicated Mac window.
 * No page receives permission to operate the Mac or its microphone. */
export function installAssistantVoice(workbench: ChatWorkbench, base: string, blocked: () => boolean) {
  const here = () => window.top === window && location.pathname === assistantPath(base)
    && new URLSearchParams(location.search).get("surface") === "bubble";
  if (!here()) return;
  const attempts = new Map<string, Promise<Delivery>>();
  const receive: Receive = async (id, text, wav = "") => {
    if (!here() || !workbench.isAssistant || !workbench.assistantReady) return "waiting";
    if (typeof id !== "string" || !id || typeof text !== "string" || !text.trim()) return "failed";
    const previous = attempts.get(id);
    if (previous) return previous;
    const selection = workbench.selection;
    if (!selection || workbench.isSending || workbench.hostFork || workbench.readOnly || blocked()
      || workbench.draft() || workbench.attachments().length || workbench.draftSkill) return "busy";
    const fresh = selection.kind === "new";
    if (fresh && workbench.assistantSession) return "waiting";
    if (!fresh && workbench.questions(selection.sessionId).length) return "busy";
    const words = text.trim();
    const recording = wav ? decodeVoiceRecording(wav) : null;
    if (wav && !recording) return "failed";
    const deliver = async (): Promise<Delivery> => {
      workbench.setDraft(words);
      const retained = (): Delivery => workbench.isAssistant && workbench.draft().trim() === words ? "draft" : "failed";
      if (recording && !await workbench.attachVoice(recording)) return retained();
      const outgoing = fresh ? assistantPrompt(words) : words;
      if (!here() || blocked() || !workbench.isAssistant || !workbench.canSendToSelection || !workbench.canSendDraft
        || new TextEncoder().encode(outgoing).length > maxMessageBytes) return retained();
      // An uncertain outcome already owns a command ID and the normal chat retry path.
      const outcome = await workbench.send("followUp");
      return outcome.kind === "failed" ? retained() : "sent";
    };
    const result = deliver().catch((): Delivery => "failed");
    attempts.set(id, result);
    if (attempts.size > 32) attempts.delete(attempts.keys().next().value!);
    return result;
  };
  window.axoAssistantVoice = receive;
  return () => {
    if (window.axoAssistantVoice === receive) delete window.axoAssistantVoice;
  };
}
