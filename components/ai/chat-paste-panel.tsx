"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { ChevronDown, Loader2, Mic, Sparkles, Square } from "lucide-react";
import { draftOrderFromChat, transcribeOrderDictation, type ChatDraftResponse } from "@/app/actions/ai-order-draft";
import { Textarea } from "@/components/ui/textarea";
import { MAX_CHAT_CHARS, keepLatest } from "@/lib/ai/order-draft/to-form";
import { recordingToWav } from "@/lib/audio/record-wav";
import { MAX_DICTATION_SECONDS } from "@/lib/audio/wav";
import { cn } from "@/lib/utils";

type Success = Extract<ChatDraftResponse, { ok: true }>;

const READ_FAILED = "Couldn't read that chat. Fill the form as usual.";

/** Paste a Messenger chat, or type or dictate the order, and get the form filled in. */
export function ChatPastePanel({
  defaultOpen = true,
  onDraft,
  children,
}: {
  defaultOpen?: boolean;
  onDraft: (res: Success) => void;
  /** The result view, shown under the textarea once there is one. */
  children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [recordingFor, setRecordingFor] = useState<number | null>(null);
  // The recorder's stop handler runs later; it reads the box through this ref.
  const textRef = useRef(text);
  const recorder = useRef<MediaRecorder | null>(null);
  const ticker = useRef<ReturnType<typeof setInterval> | null>(null);

  function updateText(next: string) {
    textRef.current = next;
    setText(next);
  }

  async function draft(source: string) {
    const { text: kept, truncated } = keepLatest(source.trim());
    setNote(truncated ? `Long chat: only the newest ${MAX_CHAT_CHARS.toLocaleString()} characters were read.` : null);
    const res = await draftOrderFromChat(kept);
    if (res.ok) onDraft(res);
    else setError(res.message);
  }

  function read() {
    setError(null);
    startTransition(async () => {
      try {
        await draft(text);
      } catch {
        setError(READ_FAILED);
      }
    });
  }

  function stopTicker() {
    if (ticker.current) clearInterval(ticker.current);
    ticker.current = null;
    setRecordingFor(null);
  }

  // Leaving the page mid-recording releases the microphone.
  useEffect(
    () => () => {
      if (ticker.current) clearInterval(ticker.current);
      recorder.current?.stream.getTracks().forEach((t) => t.stop());
    },
    [],
  );

  /** Voice note → text in the box (editable) → the same draft as a pasted chat. */
  function submitRecording(chunks: Blob[], type: string) {
    startTransition(async () => {
      try {
        const wav = await recordingToWav(new Blob(chunks, { type }));
        const form = new FormData();
        form.append("audio", new Blob([wav.slice().buffer], { type: "audio/wav" }), "dictation.wav");
        const heard = await transcribeOrderDictation(form);
        if (!heard.ok) {
          setError(heard.message);
          return;
        }
        const before = textRef.current.trim();
        const combined = before ? `${before}\n${heard.text}` : heard.text;
        updateText(combined);
        await draft(combined);
      } catch {
        setError("Couldn't use that recording. Type the order instead.");
      }
    });
  }

  async function startDictation() {
    setError(null);
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("This browser can't record. Type the order instead.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError("Allow the microphone to dictate, or type the order.");
      return;
    }
    const rec = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      recorder.current = null;
      stopTicker();
      if (chunks.length > 0) submitRecording(chunks, rec.mimeType);
    };
    recorder.current = rec;
    rec.start();
    const started = Date.now();
    setRecordingFor(0);
    ticker.current = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      setRecordingFor(seconds);
      if (seconds >= MAX_DICTATION_SECONDS) rec.stop();
    }, 250);
  }

  function stopDictation() {
    if (recorder.current?.state === "recording") recorder.current.stop();
  }

  const recording = recordingFor !== null;

  return (
    <section className="border border-outline-variant/60 bg-surface-container-low">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left"
      >
        <span className="flex items-center gap-2 font-headline font-bold">
          <Sparkles className="h-4 w-4" />
          Paste a chat
          <span className="font-sans text-sm font-normal text-on-surface-variant">AI fills in the form for you. You can also type or dictate the order.</span>
        </span>
        <ChevronDown className={cn("h-4 w-4 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div className="space-y-3 px-5 pb-5">
          <Textarea
            value={text}
            onChange={(e) => updateText(e.target.value)}
            rows={6}
            placeholder="Paste the customer's Messenger chat, or type the order: name, items, sizes, due date (English, Tagalog or Hiligaynon)…"
            aria-label="Customer chat or order details"
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={read}
              disabled={pending || recording || text.trim().length < 10}
              className="inline-flex min-h-10 items-center gap-2 bg-on-surface px-4 text-sm font-semibold text-surface disabled:opacity-50"
            >
              {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {pending ? "Reading…" : "Read chat"}
            </button>
            <button
              type="button"
              onClick={recording ? stopDictation : startDictation}
              disabled={pending}
              aria-pressed={recording}
              className="inline-flex min-h-10 items-center gap-2 border border-on-surface px-4 text-sm font-semibold disabled:opacity-50"
            >
              {recording ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              {recording ? `Stop and fill (${recordingFor}s / ${MAX_DICTATION_SECONDS}s)` : "Dictate"}
            </button>
            <span className="text-xs text-on-surface-variant">
              Replaces the items, due date and customer below. Typed phone numbers and emails stay on our server; a
              dictated recording is sent to our AI service to be written out and is not kept.
            </span>
          </div>
          {note && <p className="text-xs text-on-surface-variant">{note}</p>}
          {error && (
            <p className="text-sm font-medium text-accent-ink" role="alert">
              {error}
            </p>
          )}
          {children}
        </div>
      )}
    </section>
  );
}
