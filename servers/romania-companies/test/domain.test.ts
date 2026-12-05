/**
 * The pure parts: identifiers, text, the indicators of a statement and the
 * catalogue's reading of file names. The names come from the real catalogue
 * (test/fixtures/mf-resource-names.txt: every file name data.gov.ro listed for
 * the Ministry of Finance's statements); every figure and number is invented.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { KIND_NAMES } from "../src/app/usecases/statements.js";
import { asAppError } from "../src/domain/errors.js";
import { companyRefOf, cuiOf, registrationKey } from "../src/domain/identifiers.js";
import { changeOf, cleanLabel, integerText, keysOf, netResult } from "../src/domain/indicators.js";
import { fold, ftsQuery, isoFromRomanian, wordsOf } from "../src/domain/text.js";
import { cellOf, dataHeader, specOf } from "../src/infra/build/mf.js";
import { dateOfDatasetName, kindOf, yearOfFile } from "../src/infra/catalogue.js";

const read = (name: string): Buffer => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

/** What a throw carries: this server's tagged error. */
const failure = (run: () => unknown): { kind: string; message: string } => {
  try {
    run();
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error !== undefined) return error;
    throw thrown;
  }
  throw new Error("did not throw");
};

describe("fiscal codes", () => {
  it("reads a code with or without RO, spaces and case", () => {
    expect(cuiOf("30000002")).toBe(30000002);
    expect(cuiOf("RO30000002")).toBe(30000002);
    expect(cuiOf(" ro 30000002 ")).toBe(30000002);
    expect(cuiOf("124")).toBe(124);
  });

  it("refuses a code whose control digit is wrong, naming the problem as an input error", () => {
    const error = failure(() => cuiOf("30000003"));
    expect(error.kind).toBe("input");
    expect(error.message).toContain("control digit");
    expect(failure(() => cuiOf("RO12AB")).kind).toBe("input");
    expect(failure(() => cuiOf("0")).kind).toBe("input");
    expect(failure(() => cuiOf("12345678901")).kind).toBe("input");
  });
});

describe("register numbers", () => {
  it("maps the old and the new form of a number to one key", () => {
    expect(registrationKey("J40/372/2002")).toBe("J40/372/2002");
    expect(registrationKey("J2002000372404")).toBe("J40/372/2002");
    expect(registrationKey("F06/12/2010")).toBe(registrationKey("F6/12/2010"));
    expect(registrationKey("F6/12/2010")).toBe("F06/12/2010");
    expect(registrationKey("C2010000012063")).toBe("C06/12/2010");
  });

  it("keeps the national register's county 00 and does not take the control digit for part of the number", () => {
    expect(registrationKey("J2025019638000")).toBe("J00/19638/2025");
    expect(registrationKey("J2025019638007")).toBe("J00/19638/2025");
  });

  it("reads an EUID, spaces and lower case", () => {
    expect(registrationKey("ROONRC.J2002000372404")).toBe("J40/372/2002");
    expect(registrationKey("roonrc.j40/372/2002")).toBe("J40/372/2002");
    expect(registrationKey("  J 40 / 372 / 2002 ")).toBe("J40/372/2002");
  });

  it("says nothing for what is not a register number", () => {
    for (const text of ["", "X40/1/2000", "J40/372", "J2002000372", "40/372/2002", "J40/372/02", "J40-372-2002"]) expect(registrationKey(text)).toBeUndefined();
  });

  it("tells a fiscal code from a register number by its first letter", () => {
    expect(companyRefOf("RO30000002")).toEqual({ kind: "cui", cui: 30000002 });
    expect(companyRefOf("j40/372/2002")).toEqual({ kind: "registration", key: "J40/372/2002", text: "j40/372/2002" });
    expect(companyRefOf("ROONRC.J2002000372404")).toMatchObject({ kind: "registration", key: "J40/372/2002" });
    expect(failure(() => companyRefOf("J40/372")).kind).toBe("input");
    expect(failure(() => companyRefOf("30000003")).kind).toBe("input");
  });
});

describe("text", () => {
  it("folds case, diacritics of both kinds of s and t, and spacing", () => {
    expect(fold("Bucureşti  Sectorul 6")).toBe("bucuresti sectorul 6");
    expect(fold("BUCUREȘTI")).toBe("bucuresti");
    expect(fold("Ţara Făgăraşului")).toBe("tara fagarasului");
    expect(fold("Ținutul Î-ntors")).toBe("tinutul i-ntors");
    expect(fold("  a \t b\n")).toBe("a b");
  });

  it("splits into words of letters and digits", () => {
    expect(wordsOf("Dante-International S.A. 2")).toEqual(["dante", "international", "s", "a", "2"]);
    expect(wordsOf("--")).toEqual([]);
  });

  it("builds a query that needs every word, the last as a prefix, with no word read as an operator", () => {
    expect(ftsQuery("dante intern")).toBe('"dante" "intern"*');
    expect(ftsQuery("Brutăria")).toBe('"brutaria"*');
    expect(ftsQuery("AND OR NOT near")).toBe('"and" "or" "not" "near"*');
    expect(ftsQuery('a "quoted" -word*')).toBe('"a" "quoted" "word"*');
    expect(ftsQuery("  ,;  ")).toBeUndefined();
    expect(ftsQuery("one two three", 2)).toBe('"one" "two"*');
  });

  it("reads ONRC's dates", () => {
    expect(isoFromRomanian("09/02/2004")).toBe("2004-02-09");
    expect(isoFromRomanian(" 09/02/2004 ")).toBe("2004-02-09");
    expect(isoFromRomanian("2004-02-09")).toBeUndefined();
    expect(isoFromRomanian("9/2/2004")).toBeUndefined();
  });
});

describe("changes between years", () => {
  it("is the exact difference, and a percentage of last year's absolute value", () => {
    expect(changeOf("150", "100")).toEqual({ change: "50", percent: "50.0" });
    expect(changeOf("50", "100")).toEqual({ change: "-50", percent: "-50.0" });
    expect(changeOf("100", "100")).toEqual({ change: "0", percent: "0.0" });
    expect(changeOf("1", "3")).toEqual({ change: "-2", percent: "-66.7" });
    expect(changeOf("2", "3")).toEqual({ change: "-1", percent: "-33.3" });
  });

  it("rounds a half of a tenth away from zero, in both directions", () => {
    expect(changeOf("2001", "2000")).toEqual({ change: "1", percent: "0.1" });
    expect(changeOf("1999", "2000")).toEqual({ change: "-1", percent: "-0.1" });
    expect(changeOf("2000", "2000")).toEqual({ change: "0", percent: "0.0" });
    // 0.04% rounds down, 0.06% up.
    expect(changeOf("10004", "10000")).toEqual({ change: "4", percent: "0.0" });
    expect(changeOf("10006", "10000")).toEqual({ change: "6", percent: "0.1" });
    expect(changeOf("9994", "10000")).toEqual({ change: "-6", percent: "-0.1" });
  });

  it("measures a negative year against its absolute value, so a smaller loss is a positive change", () => {
    expect(changeOf("-50", "-100")).toEqual({ change: "50", percent: "50.0" });
    expect(changeOf("-150", "-100")).toEqual({ change: "-50", percent: "-50.0" });
    expect(changeOf("40", "-100")).toEqual({ change: "140", percent: "140.0" });
  });

  it("gives no percentage against zero, and no float anywhere", () => {
    expect(changeOf("10", "0")).toEqual({ change: "10" });
    expect(changeOf("0", "0")).toEqual({ change: "0" });
    // 2^53 + 1 is not a JavaScript number; the difference is still exact.
    expect(changeOf("9007199254740993", "9007199254740992")).toEqual({ change: "1", percent: "0.0" });
    expect(changeOf("-9007199254740993", "9007199254740993")).toEqual({ change: "-18014398509481986", percent: "-200.0" });
  });
});

describe("net result", () => {
  it("is the net profit, or minus the net loss, as exact text", () => {
    expect(netResult({ net_profit: "1200" })).toBe("1200");
    expect(netResult({ net_loss: "300" })).toBe("-300");
    expect(netResult({ net_profit: "0", net_loss: "0" })).toBe("0");
    expect(netResult({ net_profit: "9007199254740993", net_loss: "1" })).toBe("9007199254740992");
  });

  it("is absent when neither is reported: not reported is never zero", () => {
    expect(netResult({})).toBeUndefined();
    expect(netResult({ turnover: "10" })).toBeUndefined();
  });
});

describe("values as the Ministry publishes them", () => {
  it("keeps whole numbers as exact text and drops everything else", () => {
    expect(integerText(" -12 ")).toBe("-12");
    expect(integerText("007")).toBe("7");
    expect(integerText("0")).toBe("0");
    expect(integerText("123456789012345678")).toBe("123456789012345678");
    for (const text of [undefined, "", "  ", "1.5", "1,5", "12a", "1234567890123456789", "--1"]) expect(integerText(text)).toBeUndefined();
  });

  it("cleans a label for reading", () => {
    expect(cleanLabel("CAPITALURI - TOTAL, din care:")).toBe("CAPITALURI - TOTAL");
    expect(cleanLabel("ACTIVE CIRCULANTE - TOTAL din care:")).toBe("ACTIVE CIRCULANTE - TOTAL");
    expect(cleanLabel("Pierdere  neta")).toBe("Pierdere neta");
    expect(cleanLabel("DATORII ")).toBe("DATORII");
  });
});

/** A published column list, as the server reads it. */
const columns = (name: string) => specOf(new TextDecoder("windows-1250").decode(read(`mf/columns/${name}`)).replace(/^﻿/, ""));
const keyed = (name: string) => Object.fromEntries(keysOf(columns(name)));

describe("the keys of a statement's columns", () => {
  it("reads the real column lists of 2012 to 2025, where the codes move", () => {
    expect(keyed("web_UU_2013.csv")).toMatchObject({ I12: "turnover", I13: "total_revenue", I14: "total_expenses", I15: "gross_profit", I16: "gross_loss", I17: "net_profit", I18: "net_loss", I19: "employees" });
    // 2025 added "Patrimoniul regiei" before the turnover.
    expect(keyed("WEB_UU_AN2025.csv")).toMatchObject({ I12: "state_patrimony", I13: "turnover", I14: "total_revenue", I15: "total_expenses", I18: "net_profit", I19: "net_loss", I20: "employees" });
    expect(keyed("WEB_UU_AN2025.csv")).toMatchObject({ I1: "fixed_assets", I2: "current_assets", I3: "inventories", I4: "receivables", I5: "cash", I7: "debts", I10: "equity", I11: "subscribed_capital" });
  });

  it("reads the 2014 abridged list, which calls the gross loss 'Pierdere neta' as well, by position", () => {
    const list = columns("web_uu_2014.csv");
    expect(list.filter((c) => /Pierdere +neta/.test(c.label)).map((c) => c.code)).toEqual(["I16", "I18"]);
    expect(keyed("web_uu_2014.csv")).toMatchObject({ I15: "gross_profit", I16: "gross_loss", I17: "net_profit", I18: "net_loss", I19: "employees" });
    expect(keyed("web_uu_2015.csv")).toMatchObject({ I16: "gross_loss", I18: "net_loss" });
  });

  it("makes the same quirk of a list where the first 'Pierdere neta' comes before the profits", () => {
    const labels = [
      { code: "I1", label: "Profit brut" },
      { code: "I2", label: "Pierdere neta" },
      { code: "I3", label: "Profit net" },
      { code: "I4", label: "Pierdere  neta" },
    ];
    expect([...keysOf(labels)]).toEqual([
      ["I1", "gross_profit"],
      ["I2", "gross_loss"],
      ["I3", "net_profit"],
      ["I4", "net_loss"],
    ]);
  });

  it("takes a lone 'Pierdere neta' after the net profit for the net loss, and each key only once", () => {
    const labels = [
      { code: "I1", label: "Profitul net" },
      { code: "I2", label: "Pierdere neta" },
      { code: "I3", label: "Pierdere neta" },
    ];
    expect([...keysOf(labels)]).toEqual([
      ["I1", "net_profit"],
      ["I2", "net_loss"],
    ]);
  });

  it("leaves a heading it does not know without a key", () => {
    const labels = [
      { code: "I1", label: "Rezultatul activitătii curente       - Profit" },
      { code: "I2", label: "Cifra de afaceri neta" },
    ];
    expect([...keysOf(labels)]).toEqual([["I2", "turnover"]]);
  });

  it("reads the Windows-1250 column list of a non-bank lender, letters and all", () => {
    const list = columns("WEB_IFN2015.csv");
    expect(list.find((c) => c.code === "I7")?.label).toBe("Părti în cadrul societătilor comerciale legate");
    expect(keyed("WEB_IFN2015.csv")).toMatchObject({ I13: "provisions", I19: "total_revenue", I20: "total_expenses" });
  });
});

describe("the catalogue's names for the Ministry's files", () => {
  const names = readFileSync(new URL("./fixtures/mf-resource-names.txt", import.meta.url), "utf8").split("\n").filter((n) => n !== "");

  it("holds every file name data.gov.ro listed", () => {
    expect(names.length).toBeGreaterThan(500);
  });

  it("gives every statement file one of the known kinds, and skips only what is not a statement", () => {
    const skipped = names.filter((n) => kindOf(n) === undefined);
    expect(skipped.sort()).toEqual(["DESCRIERE FISIERE WEB BILANT.txt", "DESCRIERE FISIERE WEB.txt", "Situatii financiare test", "test.docx"]);
    const unknown = names.filter((n) => {
      const kind = kindOf(n);
      return kind !== undefined && !(kind in KIND_NAMES);
    });
    expect(unknown).toEqual([]);
  });

  it("finds every kind of filer the Ministry publishes", () => {
    const kinds = new Set(names.flatMap((n) => kindOf(n) ?? []));
    expect([...kinds].sort()).toEqual(["ASIG", "BL_BS_SL", "BROK", "FOND_GARANTARE", "GENERAL", "IFN", "INST_DE_CREDIT", "IP_IEME", "IR", "ONG", "PENSII", "SIF", "UU", "VM", "VS"]);
  });

  it("reads the spellings of one kind as that kind", () => {
    const of = (...spellings: string[]) => spellings.map((n) => kindOf(n));
    expect(of("WEB_UU_AN2025.txt", "web_UU_2011.csv", "WEB_UU_AN2023 - actualizat", "WEB_uu_an2012.txt")).toEqual(["UU", "UU", "UU", "UU"]);
    expect(of("WEB_BL_BS_SL_AN2012.csv", "web_BL_BS_SL_an2009.txt", "WEB_BL_BS_SL_AN2023 - actualizat")).toEqual(["BL_BS_SL", "BL_BS_SL", "BL_BS_SL"]);
    expect(of("web_banci_2008.txt", "WEB_Inst_de_credit_2023.csv", "WEB_Instdecredit_2023 - actualizat", "WEB_INST_DE_CREDIT_2017.txt")).toEqual(["INST_DE_CREDIT", "INST_DE_CREDIT", "INST_DE_CREDIT", "INST_DE_CREDIT"]);
    expect(of("web_2008.txt", "web_2009.txt", "WEB_an2012.txt")).toEqual(["GENERAL", "GENERAL", "GENERAL"]);
    expect(of("IND_VM_2015.csv", "web_vm_2008.txt")).toEqual(["VM", "VM"]);
  });

  it("takes the year from a file's name, else from its dataset's", () => {
    expect(yearOfFile("WEB_UU_AN2025.txt", 2025)).toBe(2025);
    // The 2021 dataset republished the years before it.
    expect(yearOfFile("WEB_UU_AN2014.txt", 2021)).toBe(2014);
    expect(yearOfFile("WEB_UU_AN2023 - actualizat", 2023)).toBe(2023);
    expect(yearOfFile("situatii", 2018)).toBe(2018);
  });

  it("takes a snapshot's date from its dataset's name", () => {
    expect(dateOfDatasetName("firme-04-11-2026")).toBe("2026-11-04");
    expect(dateOfDatasetName("nomenclatoare-19-10-2026")).toBe("2026-10-19");
    expect(dateOfDatasetName("firme")).toBeUndefined();
  });
});

describe("the Ministry's data files", () => {
  // The 2008 to 2010 non-profit files: two unquoted activity names, an indicator between them, one after.
  const header = dataHeader("CUI,CAEN,CAENO,I1,I2,DEN_CAENO,I3,DEN_CAEN,I4")!;
  const cell = (line: string, code: string): string | undefined => cellOf(header, line.split(","), header.codes.find((c) => c.code === code)!.at);

  it("reads every column of a row whose names hold no comma", () => {
    const row = "1234567,0,9499,10,20,Alte activitati,30,Fara activitate economica,40";
    expect(["I1", "I2", "I3", "I4"].map((c) => cell(row, c))).toEqual(["10", "20", "30", "40"]);
  });

  it("realigns a row whose names hold commas: from the start, from the end, and the number between them", () => {
    const row = "1234567,0,8899,10,20,Alte activitati de asistenta sociala, fara cazare,30,Activitati sportive, recreative,40";
    expect(["I1", "I2", "I3", "I4"].map((c) => cell(row, c))).toEqual(["10", "20", "30", "40"]);
  });

  it("gives a blank between the names when a cut name leaves only blanks, and nothing when it cannot tell", () => {
    expect(cell("1,0,8899,10,20,Alte activitati, fara cazare,,,Fara activitate economica,40", "I3")).toBe("");
    expect(cell("1,0,8899,10,20,Alte activitati, 12,30,Fara activitate economica,40", "I3")).toBeUndefined();
  });
});

describe("indicator labels", () => {
  it("matches a numbered heading by its name", () => {
    const keys = keysOf([
      { code: "I1", label: "A. Active imobilizate  -  total" },
      { code: "I2", label: "B. Active circulante  -  total" },
      { code: "I3", label: "D. Datorii ce trebuie platite intr-o perioada de pana la un an" },
    ]);
    expect([...keys]).toEqual([
      ["I1", "fixed_assets"],
      ["I2", "current_assets"],
      ["I3", "debts"],
    ]);
  });
});
