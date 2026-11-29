"use client";

import { useEffect, useRef } from "react";
import { SpinnerIcon } from "./icons";

interface Props {
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  /** Mientras se ejecuta la acción: deshabilita los botones y muestra spinner. */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Diálogo de confirmación para acciones destructivas (sustituye a `confirm()`
 * del navegador). Escape o clic fuera cancelan; el foco empieza en "Cancelar"
 * para que un Enter accidental no borre nada.
 */
export default function ConfirmDialog({
  title,
  message,
  confirmLabel = "Eliminar",
  busy = false,
  onConfirm,
  onCancel,
}: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(18,40,30,0.32)] p-4 motion-safe:animate-fade-in"
      onMouseDown={(e) => {
        if (!busy && e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        className="flex w-full max-w-[400px] flex-col gap-5 rounded-2xl border border-border bg-surface p-6 shadow-[0_12px_40px_rgba(20,40,30,0.18)] motion-safe:animate-modal-in"
      >
        <div className="flex flex-col gap-1">
          <h2 id="confirm-title" className="text-[15px] font-semibold text-foreground">
            {title}
          </h2>
          <p id="confirm-message" className="text-[13.5px] leading-relaxed text-muted">
            {message}
          </p>
        </div>

        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="h-10 rounded-[10px] px-4 text-sm font-medium text-muted outline-none hover:bg-mint-tint focus-visible:ring-2 focus-visible:ring-mint-border disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="flex h-10 items-center gap-2 rounded-[10px] bg-red-600 px-5 text-sm font-semibold text-white outline-none transition hover:bg-red-700 focus-visible:ring-2 focus-visible:ring-red-300 disabled:opacity-60"
          >
            {busy && <SpinnerIcon size={15} />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
