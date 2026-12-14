import { describe, expect, it } from "vitest";

import { cnp, iban, romanianCif } from "../src/identifiers.js";

/** A valid code for a body, computed the way the check computes it, so the tests carry no real person's or company's id. */
const cifWith = (body: string): string => {
  const padded = body.padStart(9, "0");
  const sum = [...padded].reduce((s, d, i) => s + Number(d) * Number("753217532"[i]), 0);
  return `${body}${((sum * 10) % 11) % 10}`;
};

describe("romanianCif", () => {
  it("accepts a code whose control digit holds, with or without RO, and gives the digits", () => {
    const code = cifWith("1234567");
    expect(romanianCif(code)).toEqual({ ok: true, value: code });
    expect(romanianCif(`RO${code}`)).toEqual({ ok: true, value: code });
    expect(romanianCif(` ro ${code} `)).toEqual({ ok: true, value: code });
  });

  it("refuses a swapped or changed digit, and anything not shaped like one", () => {
    const code = cifWith("1234567");
    const swapped = `${code.slice(0, 2)}${code[3]}${code[2]}${code.slice(4)}`;
    expect(romanianCif(swapped).ok).toBe(false);
    expect(romanianCif(`${code.slice(0, -1)}${(Number(code.at(-1)) + 1) % 10}`).ok).toBe(false);
    expect(romanianCif("RO-123").ok).toBe(false);
    expect(romanianCif("01234567").ok).toBe(false);
  });
});

describe("cnp", () => {
  const withControl = (twelve: string): string => {
    const r = [...twelve].reduce((s, d, i) => s + Number(d) * Number("279146358279"[i]), 0) % 11;
    return `${twelve}${r === 10 ? 1 : r}`;
  };
  /** A code with a valid control digit for the given sex, date (YYMMDD) and county, serial fixed. */
  const make = (sex: string, date: string, county: string): string => withControl(`${sex}${date}${county}001`);
  const refused = (code: string) => expect(cnp(code).ok).toBe(false);
  const accepted = (code: string) => expect(cnp(code)).toEqual({ ok: true, value: code });

  it("accepts a valid made-up code, with surrounding spaces trimmed", () => {
    const code = make("1", "900101", "40");
    accepted(code);
    expect(cnp(` ${code} `)).toEqual({ ok: true, value: code });
  });

  it("refuses a wrong control digit or length", () => {
    const code = make("1", "900101", "40");
    refused(`${code.slice(0, -1)}${(Number(code.at(-1)) + 1) % 10}`);
    refused("19001010000");
    refused(`${code}0`);
  });

  it("refuses a run whose control digit holds but whose month, day or county is not real", () => {
    refused("1026011458095"); // month 60
    refused(make("1", "901301", "40")); // month 13
    refused(make("1", "900001", "40")); // month 00
    refused(make("1", "900100", "40")); // day 00
    refused(make("1", "900132", "40")); // day 32
    refused(make("1", "900431", "40")); // 31 April
    refused(make("1", "900101", "00")); // county 00
    refused(make("1", "900101", "49")); // county 49
    refused(make("1", "900101", "50")); // county 50
    refused(make("1", "900101", "53")); // county 53
    refused(make("1", "900101", "99")); // county 99
  });

  it("honours leap years for each century", () => {
    refused(make("1", "910229", "40")); // 1991
    refused(make("5", "230229", "40")); // 2023
    refused(make("3", "910229", "40")); // 1891
    refused(make("1", "000229", "40")); // 1900 is not a leap year
    accepted(make("1", "960229", "40")); // 1996
    accepted(make("5", "000229", "40")); // 2000 is
    accepted(make("5", "240229", "40")); // 2024
    accepted(make("3", "960229", "40")); // 1896
  });

  it("reads the century from digit 1", () => {
    accepted(make("2", "900101", "40"));
    accepted(make("3", "900101", "40"));
    accepted(make("4", "900101", "40"));
    accepted(make("5", "050101", "40"));
    accepted(make("6", "050101", "40"));
    accepted(make("7", "900101", "40")); // a resident: either century
    accepted(make("8", "050101", "40"));
    refused(make("7", "900230", "40"));
  });

  it("accepts the county codes 01, 46, 47, 48, 51, 52 and 70", () => {
    for (const county of ["01", "46", "47", "48", "51", "52", "70"]) accepted(make("1", "900101", county));
  });

  it("checks a code starting with 9 (a NIF) by its control digit alone, as before", () => {
    accepted(withControl("900000000000"));
    refused(`${withControl("900000000000").slice(0, -1)}${(Number(withControl("900000000000").at(-1)) + 1) % 10}`);
  });
});

describe("iban", () => {
  it("accepts the standard examples, with spaces and in lower case", () => {
    expect(iban("RO49 AAAA 1B31 0075 9384 0000")).toEqual({ ok: true, value: "RO49AAAA1B31007593840000" });
    expect(iban("gb82west12345698765432")).toEqual({ ok: true, value: "GB82WEST12345698765432" });
  });

  it("refuses a changed or swapped character", () => {
    expect(iban("RO49AAAA1B31007593840001").ok).toBe(false);
    expect(iban("RO49AAAA1B31007539840000").ok).toBe(false);
    expect(iban("RO49").ok).toBe(false);
  });
});
