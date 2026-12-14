/** One Server-Sent Event, as a client reads it (the server side is serve/sse.ts). */
export type SseEvent = { readonly id: string | undefined; readonly event: string; readonly data: string };

/**
 * A reader of an SSE byte stream: feed it text as it arrives (a chunk may end anywhere), and it returns the
 * events completed by that text. Comment lines and `retry` are skipped; a frame with no `data` is not an event
 * (its `id` is still the last event id, which `lastId` keeps).
 */
export const makeSseReader = (): { readonly push: (text: string) => readonly SseEvent[]; readonly lastId: () => string | undefined } => {
  let buffer = "";
  let id: string | undefined;
  let lastId: string | undefined;
  let event = "";
  let data: string[] = [];
  const out: SseEvent[] = [];

  const line = (text: string): void => {
    if (text === "") {
      if (id !== undefined) lastId = id;
      if (data.length > 0) out.push({ id, event: event === "" ? "message" : event, data: data.join("\n") });
      id = undefined;
      event = "";
      data = [];
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? "" : text.slice(colon + 1).replace(/^ /u, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };

  return {
    push: (text) => {
      buffer += text;
      const lines = buffer.split(/\r\n|\r|\n/u);
      // A line ends at its newline; what follows the last one is not finished.
      buffer = lines.pop() ?? "";
      out.length = 0;
      for (const l of lines) line(l);
      return [...out];
    },
    lastId: () => lastId,
  };
};
