import { describe, expect, it } from "vitest";

import { withoutTrailingSlashes } from "../src/trailingSlashes.js";

describe("withoutTrailingSlashes", () => {
  it("drops the slashes at the end and no other", () => {
    expect(withoutTrailingSlashes("https://example.com/a//")).toBe("https://example.com/a");
    expect(withoutTrailingSlashes("https://example.com/a")).toBe("https://example.com/a");
    expect(withoutTrailingSlashes("///")).toBe("");
    expect(withoutTrailingSlashes("")).toBe("");
  });
});
