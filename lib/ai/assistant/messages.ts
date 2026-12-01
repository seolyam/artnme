import type { UIMessage } from "ai";

export const MAX_MESSAGES = 10;
export const MAX_CHARS = 1000;
/** Earlier turns carry tool results (report rows); cap the whole history. */
const MAX_HISTORY_CHARS = 200_000;

type Part = UIMessage["parts"][number];
export type CleanResult = { ok: true; messages: UIMessage[] } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Parts an earlier assistant turn may carry back: its words, its steps and
 *  the read-only tool calls it made. Never files or sources. */
function keepAssistantPart(p: Record<string, unknown>) {
  const type = typeof p.type === "string" ? p.type : "";
  if (type === "text") return typeof p.text === "string";
  if (type.startsWith("tool-")) return typeof p.toolCallId === "string" && typeof p.state === "string";
  return type === "step-start";
}

/**
 * The client's chat history, checked before it reaches the model. The
 * history comes from the browser, so: only user and assistant turns (a
 * client "system" message would rewrite the rules), questions are plain text
 * under MAX_CHARS, and no file parts anywhere (the SDK would download the URL).
 */
export function cleanAssistantMessages(body: unknown): CleanResult {
  const raw = isObject(body) && Array.isArray(body.messages) ? body.messages.slice(-MAX_MESSAGES) : [];
  if (raw.length === 0) return { ok: false, error: "Ask a question." };
  if (JSON.stringify(raw).length > MAX_HISTORY_CHARS) return { ok: false, error: "This chat is too long. Start a new one." };

  const messages: UIMessage[] = [];
  for (const m of raw) {
    if (!isObject(m) || !Array.isArray(m.parts)) return { ok: false, error: "Ask a question." };
    const id = typeof m.id === "string" ? m.id : crypto.randomUUID();
    const parts = m.parts.filter(isObject);

    if (m.role === "user") {
      const typed = parts.length > 0 && parts.length === m.parts.length && parts.every((p) => p.type === "text" && typeof p.text === "string");
      if (!typed) return { ok: false, error: "Only typed questions can be sent." };
      const chars = parts.reduce((n, p) => n + (p.text as string).length, 0);
      if (chars > MAX_CHARS) return { ok: false, error: `Keep questions under ${MAX_CHARS} characters.` };
      // Rebuilt, so nothing but the words (no provider metadata) reaches the model.
      messages.push({ id, role: "user", parts: parts.map((p) => ({ type: "text" as const, text: p.text as string })) });
    } else if (m.role === "assistant") {
      messages.push({ id, role: "assistant", parts: parts.filter(keepAssistantPart) as unknown as Part[] });
    } else {
      return { ok: false, error: "Ask a question." };
    }
  }
  if (messages.at(-1)?.role !== "user") return { ok: false, error: "Ask a question." };
  return { ok: true, messages };
}
