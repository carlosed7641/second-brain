import { NextRequest } from "next/server";
import type Anthropic from "@anthropic-ai/sdk";
import {
  addMessage,
  answeredCount,
  createSession,
  getPromptContext,
  getSession,
  renameSession,
} from "@/lib/chat";
import { findFilesByKeyword, hybridSearch } from "@/lib/retrieve";
import { assembleContext, assembleMetadataContext, buildUserTurn } from "@/lib/context";
import { classifyQuestion } from "@/lib/classify";
import { queryMetadata } from "@/lib/metadata";
import { generateTitle, streamAnswer } from "@/lib/claude";
import { friendlyError } from "@/lib/errors";
import type { Citation, TokenUsage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/chat  { sessionId?, message, fileId? }
 * Sin sessionId la sesión se crea aquí, junto con el primer mensaje: así nunca
 * quedan chats vacíos en la BD. Devuelve NDJSON en streaming:
 *   {"type":"session","id":"..."}  (solo si la sesión se acaba de crear)
 *   {"type":"citations","citations":[...]}
 *   {"type":"delta","text":"..."}   (repetido)
 *   {"type":"done","usage":{...}}
 *   {"type":"error","message":"...","detail":"..."}  (message en lenguaje natural)
 */
export async function POST(req: NextRequest) {
  let body: { sessionId?: string; message?: string; fileId?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "JSON inválido" }, { status: 400 });
  }

  const message = body.message?.trim();
  if (!message) {
    return Response.json({ error: "Falta message" }, { status: 400 });
  }
  const requestedId = body.sessionId?.trim();
  if (requestedId && !getSession(requestedId)) {
    return Response.json({ error: "Sesión no encontrada" }, { status: 404 });
  }
  const created = !requestedId;
  const sessionId = requestedId || createSession().id;

  const encoder = new TextEncoder();
  const json = (obj: unknown) => JSON.stringify(obj) + "\n";
  const line = (obj: unknown) => encoder.encode(json(obj));
  // Primer evento cuando la sesión es nueva, para que el cliente sepa su id.
  const sessionEvent = created ? json({ type: "session", id: sessionId }) : "";

  // "Primer turno" = aún no hay ninguna respuesta con texto: así un chat cuyo
  // primer intento falló también recibe título cuando por fin responde.
  const isFirstTurn = answeredCount(sessionId) === 0;
  let ctx: Awaited<ReturnType<typeof getPromptContext>>;
  try {
    ctx = await getPromptContext(sessionId);
  } catch (err) {
    // Resumir turnos viejos usa el modelo barato: si falla (p. ej. clave inválida)
    // se avisa al usuario por el mismo canal NDJSON en vez de un 500 opaco.
    console.error("[api/chat] contexto:", err);
    const error = friendlyError(err);
    addMessage({ session_id: sessionId, role: "user", content: message });
    addMessage({ session_id: sessionId, role: "assistant", content: "", error });
    return new Response(sessionEvent + json({ type: "error", ...error }), {
      headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const { summary, recent } = ctx;
  addMessage({ session_id: sessionId, role: "user", content: message });

  // Ruta: metadatos (SQL directo, sin embeddings) vs contenido (RAG híbrido).
  let route: "metadata" | "content" = "content";
  let citations: Citation[] = [];
  let contextText = "";

  try {
    const cls = await classifyQuestion(message);
    if (cls.route === "metadata") {
      // No filtramos por cls.keys: es una intuición de un modelo barato sobre 9
      // categorías fijas que no cubren todo (p. ej. "cita médica" no encaja
      // limpiamente en ninguna) — usarlo como filtro duro puede excluir en
      // silencio el dato correcto. Mejor traer todo lo relevante del archivo y
      // que el modelo grande, con el cuadro completo, elija.
      //
      // Sí acotamos por ARCHIVO: con muchos documentos, una consulta global
      // puede llenar el límite con metadatos de archivos sin relación y dejar
      // fuera el dato que sí hacía falta (pasó con un importe). findFilesByKeyword
      // usa FTS — sin coste de embeddings — para encontrar los archivos que de
      // verdad mencionan las palabras de la pregunta.
      const scopeFileIds = body.fileId ? undefined : findFilesByKeyword(message);
      const hits = queryMetadata({
        fileId: body.fileId,
        fileIds: scopeFileIds?.length ? scopeFileIds : undefined,
        limit: 20,
      });
      if (hits.length > 0) {
        route = "metadata";
        const a = assembleMetadataContext(hits);
        citations = a.citations;
        contextText = a.contextText;
      }
    }
  } catch (e) {
    console.warn("[api/chat] clasificación:", e);
  }

  if (route === "content") {
    try {
      const chunks = await hybridSearch(message, { fileId: body.fileId });
      const assembled = assembleContext(chunks);
      citations = assembled.citations;
      contextText = assembled.contextText;
    } catch (e) {
      console.error("[api/chat] retrieval:", e);
    }
  }
  console.log(`[api/chat] route=${route} fuentes=${citations.length}`);

  // Historia reciente en claro; breakpoint de caché en el último turno para que el
  // prefijo (system + historia) se sirva de la caché en los siguientes turnos.
  const history: Anthropic.MessageParam[] = recent.map((m) => ({
    role: m.role as "user" | "assistant",
    content: m.content,
  }));
  if (history.length > 0) {
    const last = history[history.length - 1];
    history[history.length - 1] = {
      role: last.role,
      content: [
        { type: "text", text: last.content as string, cache_control: { type: "ephemeral" } },
      ],
    };
  }

  const messages: Anthropic.MessageParam[] = [
    ...(summary
      ? [{ role: "user" as const, content: `[Contexto de la conversación previa]\n${summary}` }]
      : []),
    ...history,
    { role: "user", content: buildUserTurn(message, contextText) },
  ];

  const stream = new ReadableStream({
    async start(controller) {
      if (sessionEvent) controller.enqueue(encoder.encode(sessionEvent));
      controller.enqueue(line({ type: "citations", citations }));
      let full = "";
      try {
        const anthropicStream = streamAnswer({ messages });
        for await (const ev of anthropicStream) {
          if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            full += ev.delta.text;
            controller.enqueue(line({ type: "delta", text: ev.delta.text }));
          }
        }
        const finalMsg = await anthropicStream.finalMessage();
        const usage = mapUsage(finalMsg.usage);

        addMessage({
          session_id: sessionId,
          role: "assistant",
          content: full,
          citations,
          usage,
        });
        // Se espera ANTES de mandar "done": si no, el cliente cierra el stream y
        // refresca la lista de sesiones antes de que el título nuevo llegue a la
        // BD -> "a veces no se actualiza" (carrera, no fallo consistente).
        if (isFirstTurn) {
          try {
            const title = await generateTitle(message, full);
            renameSession(sessionId, title);
          } catch (e) {
            console.warn("[api/chat] título:", e);
          }
        }
        controller.enqueue(line({ type: "done", usage, route }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[api/chat] stream:", msg);
        // Se guarda siempre (aunque no haya texto) para que el error siga
        // visible al recargar; el texto parcial, si lo hay, se conserva.
        const error = friendlyError(err);
        addMessage({
          session_id: sessionId,
          role: "assistant",
          content: full,
          citations: full ? citations : null,
          error,
        });
        controller.enqueue(line({ type: "error", ...error }));
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

function mapUsage(u: Anthropic.Usage): TokenUsage {
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens ?? undefined,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? undefined,
  };
}
