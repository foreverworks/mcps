import { describe, expect, it } from "vitest";

import { makeSseReader } from "../src/sseReader.js";

describe("the stream reader", () => {
  it("reads events however the text is cut, and keeps the id, the event name and several data lines", () => {
    const text = ': hello\n\nretry: 3000\nid: 7\nevent: change\ndata: {"a":1}\n\nevent: ready\nid: 9\ndata: {"cursor":9}\n\n';
    for (const size of [1, 2, 3, 5, 11, 1000]) {
      const reader = makeSseReader();
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...reader.push(text.slice(i, i + size)));
      expect(got, `cut every ${size}`).toEqual([
        { id: "7", event: "change", data: '{"a":1}' },
        { id: "9", event: "ready", data: '{"cursor":9}' },
      ]);
      expect(reader.lastId()).toBe("9");
    }
    expect(makeSseReader().push("data: a\r\ndata: b\r\n\r\n")).toEqual([{ id: undefined, event: "message", data: "a\nb" }]);
  });
});

