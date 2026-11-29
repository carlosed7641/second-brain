"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { BrainIcon, ExternalIcon, SendIcon, SpinnerIcon, UploadIcon } from "./icons";
import { CategoryIcon } from "./icons";
import InboxLink from "./InboxLink";
import {
  DRAFT_SESSION,
  estimateCostUSD,
  fetcher,
  fmtUSD,
  rawUrl,
  type ChatMessageDTO,
  type SessionDTO,
} from "./lib";
import type { Citation, TokenUsage } from "@/lib/types";

interface Props {
  /** undefined = la página aún no sabe qué sesión abrir (se muestra skeleton). */
  sessionId: string | null | undefined;
  onExchange: () => void; // refrescar la lista de sesiones (título nuevo)
  onOpenFiles: () => void;
  /** La sesión guardada ya no existe (p. ej. se borró): volver a la bienvenida. */
  onMissing: () => void;
  /** El borrador se convirtió en un chat real al enviar el primer mensaje. */
  onCreated: (id: string) => void;
}

interface Pending {
  question: string;
  answer: string;
  citations: Citation[];
  error: string | null;
  streaming: boolean;
  usage: TokenUsage | null;
  route: "metadata" | "content" | null;
}

/**
 * Fallo que el servidor NO llegó a guardar (p. ej. la app no responde). Los
 * errores normales se guardan como mensaje y vienen del historial.
 */
interface Failure {
  message: string; // en lenguaje natural, para el usuario
  detail?: string; // texto técnico original
  question: string | null; // pregunta a mostrar si el servidor no llegó a guardarla
}

type SessionData = { session: SessionDTO; messages: ChatMessageDTO[] };

export default function ChatPane({
  sessionId,
  onExchange,
  onOpenFiles,
  onMissing,
  onCreated,
}: Props) {
  const isDraft = sessionId === DRAFT_SESSION;
  const { mutate: globalMutate } = useSWRConfig();
  const { data, error: loadError, mutate } = useSWR<SessionData>(
    sessionId && !isDraft ? `/api/sessions/${sessionId}` : null,
    fetcher,
  );
  const messages = data?.messages ?? [];
  const [pending, setPending] = useState<Pending | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, pending, failure]);

  // Al cambiar de sesión: se resetea el estado durante el render (patrón de React
  // para "ajustar estado cuando cambia una prop") y se aborta el stream en curso.
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  if (prevSessionId !== sessionId) {
    setPrevSessionId(sessionId);
    setPending(null);
    setFailure(null);
    setInput("");
  }
  useEffect(() => {
    abortRef.current?.abort();
  }, [sessionId]);

  useEffect(() => {
    if (loadError && String(loadError.message).startsWith("404")) onMissing();
  }, [loadError, onMissing]);

  const send = useCallback(async () => {
    const question = input.trim();
    if (!question || !sessionId || pending?.streaming) return;
    setInput("");
    setFailure(null);
    setPending({
      question,
      answer: "",
      citations: [],
      error: null,
      streaming: true,
      usage: null,
      route: null,
    });

    const ac = new AbortController();
    abortRef.current = ac;
    let errInfo: { message: string; detail?: string } | null = null;
    let createdId: string | null = null; // si el servidor creó el chat (borrador)
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: isDraft ? undefined : sessionId, message: question }),
        signal: ac.signal,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(
          body?.error ??
            "La app tuvo un error interno y no pudo procesar tu pregunta. Inténtalo de nuevo en un momento.",
        );
      }
      if (!res.body) throw new Error("El servidor no devolvió ninguna respuesta.");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            continue; // línea corrupta: se ignora en vez de romper todo el stream
          }
          const ev = parsed as
            | { type: "citations"; citations: Citation[] }
            | { type: "delta"; text: string }
            | { type: "done"; usage: TokenUsage; route: "metadata" | "content" }
            | { type: "error"; message: string; detail?: string }
            | { type: "session"; id: string };
          if (ev.type === "session") {
            createdId = ev.id;
          } else if (ev.type === "citations") {
            setPending((p) => (p ? { ...p, citations: ev.citations } : p));
          } else if (ev.type === "delta") {
            setPending((p) => (p ? { ...p, answer: p.answer + ev.text } : p));
          } else if (ev.type === "done") {
            setPending((p) => (p ? { ...p, usage: ev.usage, route: ev.route } : p));
          } else if (ev.type === "error") {
            errInfo = { message: ev.message, detail: ev.detail };
          }
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        const msg = (e as Error).message;
        errInfo = /failed to fetch|network/i.test(msg)
          ? { message: "No se pudo contactar con el servidor de la app. ¿Sigue en marcha?", detail: msg }
          : { message: msg };
      }
    } finally {
      setPending((p) => (p ? { ...p, streaming: false } : p));
      // Borrador recién creado: se precarga su historial en la caché de SWR
      // antes de cambiar de sesión, para que no aparezca el skeleton.
      const fresh = createdId
        ? await globalMutate<SessionData>(`/api/sessions/${createdId}`, fetcher(`/api/sessions/${createdId}`)).catch(() => undefined)
        : await mutate();
      onExchange();
      if (createdId) onCreated(createdId);
      if (errInfo && !createdId) {
        // Si el servidor guardó el error, ya llega en el historial; si no (la app
        // no respondió), se muestra en local con la pregunta para que no se pierda.
        const last = fresh?.messages.at(-1);
        if (!last?.error) {
          const saved = last?.role === "user" && last.content === question;
          setFailure({ ...errInfo, question: saved ? null : question });
        }
      }
      setTimeout(() => setPending(null), 50);
    }
  }, [input, sessionId, isDraft, pending, mutate, globalMutate, onExchange, onCreated]);

  if (sessionId === undefined) {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-[60px] shrink-0 items-center border-b border-border bg-surface px-7">
          <span className="h-4 w-40 animate-pulse rounded bg-border" />
        </header>
        <div className="flex-1 bg-background p-7">
          <MessagesSkeleton />
        </div>
      </main>
    );
  }

  if (!sessionId) {
    return (
      <Welcome onOpenFiles={onOpenFiles} />
    );
  }

  const loading = !isDraft && !data && !loadError;
  const showEmpty = !loading && messages.length === 0 && !pending && !failure;

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-[60px] shrink-0 items-center gap-3 border-b border-border bg-surface px-7">
        {loading ? (
          <span className="h-4 w-40 animate-pulse rounded bg-border" />
        ) : (
          <span className="truncate text-[15px] font-semibold">
            {isDraft ? "Nuevo chat" : (data?.session.title ?? "Chat")}
          </span>
        )}
      </header>

      <div ref={scrollRef} className="flex flex-1 flex-col gap-5 overflow-y-auto bg-background p-7">
        {loading && <MessagesSkeleton />}

        {showEmpty && (
          <div className="m-auto max-w-sm text-center text-sm text-muted">
            Pregunta lo que sea sobre tus documentos. Las respuestas citan la fuente.
          </div>
        )}

        {messages.map((m) =>
          m.role === "user" ? (
            <UserBubble key={m.id} text={m.content} />
          ) : (
            <Fragment key={m.id}>
              {m.content && (
                <AssistantBubble text={m.content} citations={m.citations ?? []} usage={m.usage} />
              )}
              {m.error && <ErrorBubble message={m.error.message} detail={m.error.detail} />}
            </Fragment>
          ),
        )}

        {pending && (
          <>
            <UserBubble text={pending.question} />
            <AssistantBubble
              text={pending.answer}
              citations={pending.citations}
              streaming={pending.streaming}
              error={pending.error}
              usage={pending.usage}
              route={pending.route}
            />
          </>
        )}

        {failure && !pending && (
          <>
            {failure.question && <UserBubble text={failure.question} />}
            <ErrorBubble message={failure.message} detail={failure.detail} />
          </>
        )}
      </div>

      <div className="flex items-end gap-3 border-t border-border bg-surface p-[18px_28px]">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          rows={1}
          placeholder="Pregunta lo que sea sobre tus documentos…"
          className="max-h-40 flex-1 resize-none rounded-xl border border-[#D8E2DC] bg-[#FBFDFC] px-3.5 py-3 text-sm outline-none focus:border-primary"
        />
        <button
          onClick={send}
          disabled={!input.trim() || pending?.streaming}
          className="flex size-[46px] shrink-0 items-center justify-center rounded-xl bg-primary text-white transition hover:bg-primary-strong disabled:bg-mint disabled:text-[#7FAF95]"
        >
          {pending?.streaming ? <SpinnerIcon size={19} /> : <SendIcon size={19} />}
        </button>
      </div>
    </main>
  );
}

/** Esqueleto de una conversación mientras se carga el historial. */
function MessagesSkeleton() {
  return (
    <div aria-busy="true" aria-label="Cargando conversación" className="flex flex-col gap-5">
      {[
        { user: "w-56", lines: ["w-[420px]", "w-[360px]", "w-[240px]"] },
        { user: "w-40", lines: ["w-[380px]", "w-[300px]"] },
      ].map((t, i) => (
        <div key={i} className="flex flex-col gap-5">
          <div className={`h-11 ${t.user} animate-pulse self-end rounded-[14px_14px_4px_14px] bg-mint`} />
          <div className="flex max-w-[640px] gap-3">
            <span className="size-8 shrink-0 animate-pulse rounded-[9px] bg-mint-tint" />
            <div className="flex flex-col gap-2.5 rounded-[4px_14px_14px_14px] border border-border bg-surface px-4 py-4">
              {t.lines.map((w, j) => (
                <span key={j} className={`h-3 max-w-full ${w} animate-pulse rounded bg-border`} />
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function ErrorBubble({ message, detail }: { message: string; detail?: string }) {
  return (
    <div role="alert" className="flex max-w-[640px] gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-red-50 text-red-600">
        <BrainIcon size={18} />
      </span>
      <div className="flex flex-col gap-2 rounded-[4px_14px_14px_14px] border border-red-200 bg-red-50 px-4 py-3.5 text-sm leading-[1.55] text-red-800">
        <p className="font-semibold">No pude responder a tu pregunta</p>
        <p>{message}</p>
        {detail && detail !== message && (
          <details className="text-xs text-red-700/80">
            <summary className="cursor-pointer select-none">Detalle técnico</summary>
            <code className="mt-1 block whitespace-pre-wrap break-all">{detail}</code>
          </details>
        )}
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="max-w-[520px] self-end whitespace-pre-wrap rounded-[14px_14px_4px_14px] bg-mint px-4 py-3 text-sm leading-relaxed text-primary-ink">
      {text}
    </div>
  );
}

function AssistantBubble({
  text,
  citations,
  streaming,
  error,
  usage,
  route,
}: {
  text: string;
  citations: Citation[];
  streaming?: boolean;
  error?: string | null;
  usage?: TokenUsage | null;
  route?: "metadata" | "content" | null;
}) {
  // Solo las fuentes que el texto cita de verdad (route=metadata puede traer más
  // fragmentos de los que el modelo acaba usando), y agrupadas por archivo+página:
  // varios [n] del mismo sitio son un único chip, no uno por cada dato citado.
  const cited = citedNumbers(text);
  const groupedCitations = groupCitations(citations.filter((c) => cited.has(c.n)));

  return (
    <div className="flex max-w-[640px] gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-mint-tint text-primary">
        <BrainIcon size={18} />
      </span>
      <div className="flex flex-col gap-3 rounded-[4px_14px_14px_14px] border border-border bg-surface px-4 py-3.5 text-sm leading-[1.55] shadow-[0_1px_2px_rgba(20,40,30,0.04)]">
        {text ? (
          <p className="whitespace-pre-wrap">{renderInlineCitations(text)}</p>
        ) : streaming ? (
          <span className="flex items-center gap-2 text-muted">
            <SpinnerIcon size={14} /> Buscando en tus documentos…
          </span>
        ) : null}

        {error && (
          <p className="rounded-lg bg-red-50 px-2.5 py-2 text-xs text-red-700">{error}</p>
        )}

        {(usage || route) && !streaming && (
          <div className="flex items-center gap-2 text-[11px] text-faint">
            {route == "metadata" && (
              <span className="rounded bg-mint-tint px-1.5 py-0.5 font-medium text-primary">
                respuesta directa
              </span>
            )}
            {usage && (
              <span>
                {usage.input_tokens}→{usage.output_tokens} tok
                {usage.cache_read_input_tokens
                  ? ` · caché ${usage.cache_read_input_tokens}`
                  : ""}{" "}
                · ≈ {fmtUSD(estimateCostUSD(usage))}
              </span>
            )}
          </div>
        )}

        {groupedCitations.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {groupedCitations.map((g) => (
              <a
                key={g.key}
                href={rawUrl(g.file_id, g.page)}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 rounded-full border border-[#E0EAE4] bg-[#F1F6F3] px-2.5 py-1.5 text-xs text-[#4A5A51] transition hover:border-mint-border hover:bg-mint-tint"
                title={g.snippets.join("\n")}
              >
                <span className="text-primary">
                  <CategoryIcon category={g.category} size={13} />
                </span>
                <span className="font-medium">{g.ns.map((n) => `[${n}]`).join("")}</span>
                {g.file_name}
                {g.page != null && ` · p.${g.page}`}
                <ExternalIcon size={12} className="text-faint" />
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Números [n] que el texto cita de verdad (para no mostrar chips de fuentes sin usar). */
function citedNumbers(text: string): Set<number> {
  const nums = new Set<number>();
  for (const m of text.matchAll(/\[(\d+)\]/g)) nums.add(Number(m[1]));
  return nums;
}

interface CitationGroup {
  key: string;
  ns: number[];
  file_id: string;
  file_name: string;
  category: Citation["category"];
  page: number | null;
  snippets: string[];
}

/** Junta citas del mismo archivo+página en un solo chip con todos sus [n]. */
function groupCitations(citations: Citation[]): CitationGroup[] {
  const groups = new Map<string, CitationGroup>();
  for (const c of citations) {
    const key = `${c.file_id}#${c.page ?? ""}`;
    const g = groups.get(key);
    if (g) {
      g.ns.push(c.n);
      g.snippets.push(c.snippet);
    } else {
      groups.set(key, {
        key,
        ns: [c.n],
        file_id: c.file_id,
        file_name: c.file_name,
        category: c.category,
        page: c.page,
        snippets: [c.snippet],
      });
    }
  }
  return [...groups.values()].sort((a, b) => Math.min(...a.ns) - Math.min(...b.ns));
}

/** Resalta los [n] del texto como pastillas. */
function renderInlineCitations(text: string) {
  return text.split(/(\[\d+\])/g).map((part, i) =>
    /^\[\d+\]$/.test(part) ? (
      <sup key={i} className="mx-0.5 rounded bg-mint px-1 text-[10px] font-semibold text-primary-strong">
        {part.slice(1, -1)}
      </sup>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

function Welcome({ onOpenFiles }: { onOpenFiles: () => void }) {
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-[60px] shrink-0 items-center border-b border-border bg-surface px-7 text-[15px] font-semibold">
        Second Brain
      </header>
      <div className="flex flex-1 items-center justify-center p-10">
        <div className="flex max-w-md flex-col items-center gap-5 text-center">
          <span className="flex size-[76px] items-center justify-center rounded-[22px] bg-mint-tint text-primary">
            <BrainIcon size={40} />
          </span>
          <h1 className="text-[22px] font-bold text-primary-ink">Empieza una conversación</h1>
          <p className="text-sm leading-relaxed text-muted">
            Crea un chat nuevo y pregunta sobre tus contratos, seguros o recibos. Si aún no
            has subido nada, arrástralo a <InboxLink /> o
            usa el panel de archivos.
          </p>
          <button
            onClick={onOpenFiles}
            className="flex h-11 items-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-strong"
          >
            <UploadIcon size={16} />
            Ver / subir archivos
          </button>
        </div>
      </div>
    </main>
  );
}
