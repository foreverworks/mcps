import type { ServerResponse } from "node:http";

/** One Server-Sent Event: its text form, as the browser's EventSource and any line reader parse it. */
export const sseFrame = (event: { readonly id?: string | number; readonly event?: string; readonly data: string; readonly retryMs?: number }): string => {
  const lines: string[] = [];
  if (event.retryMs !== undefined) lines.push(`retry: ${event.retryMs}`);
  if (event.id !== undefined) lines.push(`id: ${event.id}`);
  if (event.event !== undefined) lines.push(`event: ${event.event}`);
  // A newline inside data would end the field: each line is a field of its own.
  for (const line of event.data.split(/\r\n|\r|\n/u)) lines.push(`data: ${line}`);
  return `${lines.join("\n")}\n\n`;
};

/** A comment line, which a client ignores and a proxy counts as traffic. */
export const sseComment = (text: string): string => `: ${text.replace(/[\r\n]+/gu, " ")}\n\n`;

export type EventStream = {
  /** Writes one event; false once the stream has ended (the caller hung up, or fell too far behind). */
  readonly send: (event: { readonly id?: string | number; readonly event?: string; readonly data: string }) => boolean;
  readonly end: () => void;
};

/** A client that does not read this much of what was sent is dropped; it resumes with its last event id. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * Starts a stream on a response: the headers, a reconnect delay for the client and a heartbeat comment, so an
 * idle stream is not taken for dead by a proxy. `X-Accel-Buffering: no` keeps a buffering reverse proxy from
 * holding events back. Ends when the signal aborts.
 */
export const openEventStream = (res: ServerResponse, signal: AbortSignal, options: { readonly heartbeatMs?: number; readonly retryMs?: number } = {}): EventStream => {
  // A caller that is already gone gets no headers, no heartbeat and no listener left behind: a stream that is over before it starts.
  if (signal.aborted || res.destroyed) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return { send: () => false, end: () => undefined };
  }
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  let open = true;
  let beat: NodeJS.Timeout | undefined;
  const end = (): void => {
    if (!open) return;
    open = false;
    clearInterval(beat);
    signal.removeEventListener("abort", end);
    if (!res.writableEnded) res.end();
  };
  const write = (text: string): boolean => {
    if (!open) return false;
    if (res.writableLength > MAX_BUFFERED_BYTES) {
      end();
      return false;
    }
    res.write(text);
    return true;
  };
  beat = setInterval(() => write(sseComment("keep-alive")), options.heartbeatMs ?? 15_000);
  beat.unref();
  signal.addEventListener("abort", end, { once: true });
  res.once("close", end);
  write(sseFrame({ retryMs: options.retryMs ?? 3000, event: "open", data: "{}" }));
  return { send: (event) => write(sseFrame(event)), end };
};
