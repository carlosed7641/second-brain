/**
 * Traduce errores técnicos (SDK de Anthropic, red, etc.) a un mensaje en
 * lenguaje natural para mostrar al usuario. El texto original se conserva
 * aparte como "detalle" para depurar.
 */
export interface FriendlyError {
  message: string;
  detail: string;
}

export function friendlyError(err: unknown): FriendlyError {
  const detail = err instanceof Error ? err.message : String(err);
  const e = err as { status?: number; name?: string; code?: string } | null;
  const status = typeof e?.status === "number" ? e.status : undefined;

  let message: string;
  if (/Falta la clave/i.test(detail)) {
    message = detail; // ya es un mensaje pensado para el usuario
  } else if (status === 401 || /invalid x-api-key|authentication/i.test(detail)) {
    message =
      "No pude conectarme con Claude porque la clave de API de Anthropic no es válida. " +
      "Revisa que esté completa (empieza por «sk-ant-») en Configuración.";
  } else if (status === 403) {
    message =
      "Tu clave de Anthropic no tiene permiso para usar este modelo. " +
      "Revisa los permisos de la clave o el modelo configurado.";
  } else if (status === 400 && /credit balance|billing/i.test(detail)) {
    message =
      "Tu cuenta de Anthropic no tiene saldo suficiente. Añade créditos en la consola de Anthropic e inténtalo de nuevo.";
  } else if (status === 404 || (status === 400 && /model/i.test(detail))) {
    message =
      "El modelo configurado no existe o no está disponible para tu cuenta. Revisa la variable CHAT_MODEL.";
  } else if (status === 429) {
    message =
      "Se ha alcanzado el límite de peticiones de Anthropic. Espera unos segundos y vuelve a preguntar.";
  } else if (status === 529 || /overloaded/i.test(detail)) {
    message = "Los servidores de Claude están saturados ahora mismo. Inténtalo de nuevo en un momento.";
  } else if (status !== undefined && status >= 500) {
    message = "Claude tuvo un problema interno al responder. Inténtalo de nuevo en un momento.";
  } else if (
    e?.name === "APIConnectionError" ||
    e?.name === "APIConnectionTimeoutError" ||
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network|Connection error/i.test(detail)
  ) {
    message = "No hay conexión con los servidores de Claude. Comprueba tu conexión a internet.";
  } else {
    message = "Algo salió mal al generar la respuesta. Inténtalo de nuevo.";
  }
  return { message, detail };
}
