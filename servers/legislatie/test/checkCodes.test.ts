/** The heading reader of scripts/check-codes.ts, which the live check compares with the table. */
import { describe, expect, it } from "vitest";

import { headingOf } from "../scripts/check-codes.js";

describe("headingOf", () => {
  it("reads the act's heading from the page, tags and whitespace gone", () => {
    const html = `<html><title>COD FISCAL 08/09/2015 - Portal Legislativ</title><body><div><span class="S_DEN">CODUL   FISCAL
      din 8 septembrie 2015</span><table><tr><td>EMITENT</td></tr></table></div></body></html>`;
    expect(headingOf(html)).toBe("CODUL FISCAL din 8 septembrie 2015");
  });

  it("strips markup inside the heading", () => {
    expect(headingOf('<span class="S_DEN">CODUL CIVIL <i>din</i> 17 iulie 2009 (**republicat**)</span>')).toBe("CODUL CIVIL din 17 iulie 2009 (**republicat**)");
  });

  it("finds none on a page that has no heading", () => {
    expect(headingOf("<html><title>Error</title></html>")).toBeUndefined();
  });
});
