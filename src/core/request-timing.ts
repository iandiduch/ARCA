import { getRequestContext, type RequestContext } from './request-context.js';

/**
 * Tiempos por etapa del pedido HTTP en curso (WSAA, WSFE, base, esperas de lock). Se acumulan en el contexto del
 * pedido (AsyncLocalStorage) y salen en el header `Server-Timing` y en una línea de log `timing` al responder
 * (ver server.ts). Fuera de un pedido (cron de conciliación, scripts) no se registra nada.
 * La misma etapa repetida (p. ej. dos llamadas a WSFE del mismo método) se suma.
 */
export type TimingEntry = { name: string; ms: number; count: number };

const safeName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function addTiming(name: string, ms: number, ctx: RequestContext | undefined = getRequestContext()): void {
  if (!ctx) return;
  const timings = (ctx.timings ??= []);
  const key = safeName(name);
  const existing = timings.find((t) => t.name === key);
  if (existing) {
    existing.ms += ms;
    existing.count += 1;
  } else {
    timings.push({ name: key, ms, count: 1 });
  }
}

/** Mide `fn` como la etapa `name` del pedido en curso (también si falla). */
export async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const ctx = getRequestContext();
  if (!ctx) return fn();
  const started = performance.now();
  try {
    return await fn();
  } finally {
    addTiming(name, performance.now() - started, ctx);
  }
}

const round = (ms: number) => Math.round(ms * 10) / 10;

export function serverTimingHeader(timings: TimingEntry[]): string {
  return timings.map((t) => `${t.name};dur=${round(t.ms)}`).join(', ');
}

export function timingsForLog(timings: TimingEntry[]): Record<string, number> {
  return Object.fromEntries(
    timings.map((t) => [t.count > 1 ? `${t.name}(x${t.count})` : t.name, round(t.ms)])
  );
}
