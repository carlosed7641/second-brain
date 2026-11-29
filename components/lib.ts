import type { ChatError, Citation, TokenUsage } from "@/lib/types";

/**
 * Id de un chat nuevo que aún no existe en la BD: se crea en el servidor al
 * enviar el primer mensaje, así nunca se guardan chats vacíos.
 */
export const DRAFT_SESSION = "draft";

export const fetcher = async (url: string) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};

export interface KeyStatusDTO {
  configured: boolean;
  source: "settings" | "env" | null;
  hint: string | null;
}

export interface SettingsDTO {
  anthropic: KeyStatusDTO;
  voyage: KeyStatusDTO;
}

export interface SessionDTO {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageDTO {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: Citation[] | null;
  usage: TokenUsage | null;
  error: ChatError | null;
  created_at: string;
}

export interface FileDTO {
  id: string;
  original_name: string;
  category: string;
  status:
    | "pending"
    | "extracting"
    | "chunking"
    | "embedding"
    | "metadata"
    | "indexed"
    | "error";
  status_detail: string | null;
  error: string | null;
  page_count: number | null;
  chunk_count: number;
  ocr: 0 | 1;
  size_bytes: number;
  ext: string;
  created_at: string;
  indexed_at: string | null;
}

export const STATUS_LABEL: Record<FileDTO["status"], string> = {
  pending: "En cola",
  extracting: "Extrayendo texto",
  chunking: "Troceando",
  embedding: "Generando embeddings",
  metadata: "Extrayendo metadatos",
  indexed: "Indexado",
  error: "Error",
};

export interface MetadataDTO {
  id: string;
  file_id: string;
  file_name: string;
  category: string;
  key: string;
  label: string | null;
  value: string;
  value_date: string | null;
  value_num: number | null;
  page: number | null;
}

export function fmtDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(`${iso}T00:00:00`);
  return d.toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
}

export function daysUntil(iso: string | null): number | null {
  if (!iso) return null;
  const ms = new Date(`${iso}T00:00:00`).getTime() - Date.now();
  return Math.ceil(ms / 86_400_000);
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Coste estimado del turno (precios de Claude Opus 5; la caché se cobra al 10%). */
export function estimateCostUSD(u: TokenUsage): number {
  const IN = 5,
    OUT = 25; // $/1M tokens
  const cached = u.cache_read_input_tokens ?? 0;
  const fresh = Math.max(0, u.input_tokens - cached);
  return (fresh * IN + cached * IN * 0.1 + u.output_tokens * OUT) / 1_000_000;
}

export function fmtUSD(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

export function rawUrl(fileId: string, page?: number | null): string {
  return `/api/files/${fileId}/raw${page ? `#page=${page}` : ""}`;
}
