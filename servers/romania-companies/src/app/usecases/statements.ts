import { type Change, changeOf, cleanLabel, type IndicatorKey, INDICATORS, indicatorName, keysOf, type KeyedValues, netResult } from "../../domain/indicators.js";
import type { StatementRow } from "../../infra/registry.js";
import type { BalanceSheet } from "../ports.js";

/**
 * A company's statements, year by year, whichever source a year came from:
 * the Ministry of Finance's bulk files, or ANAF's balance-sheet service for a
 * year the bulk files do not have yet. Pure.
 */

/** What each kind of filer is, in English. */
export const KIND_NAMES: Readonly<Record<string, string>> = {
  UU: "abridged statement (most companies)",
  BL_BS_SL: "full or short balance sheet, or annual report",
  GENERAL: "company statement",
  IR: "IFRS statement",
  ONG: "non-profit statement",
  ASIG: "insurer",
  BROK: "insurance broker",
  IFN: "non-bank lender",
  INST_DE_CREDIT: "bank or credit cooperative",
  PENSII: "private pension company",
  SIF: "financial investment company",
  VM: "securities trader or investment adviser",
  VS: "financial instruments and investments sector",
  FOND_GARANTARE: "bank credit guarantee fund",
  IP_IEME: "payment or e-money institution",
};

export type Statement = {
  readonly year: number;
  /** The kind of filer: UU, BL_BS_SL, ONG, ...; "ANAF" for a year read live. */
  readonly kind: string;
  readonly kindName: string;
  readonly caen?: string;
  /** Every published value with its code and label, whole lei (employees are people). */
  readonly values: readonly { readonly code: string; readonly label: string; readonly key?: IndicatorKey; readonly value: string }[];
  /** The values that have a stable English key. */
  readonly keyed: KeyedValues;
  readonly source: string;
};

export const fromBulk = (row: StatementRow): Statement => {
  const codes = row.codes.split(",");
  const labels = JSON.parse(row.labels) as string[];
  const vals = row.vals.split(",");
  const withLabels = codes.map((code, i) => ({ code, label: cleanLabel(labels[i] ?? "") }));
  const keys = keysOf(withLabels);
  const values = withLabels.flatMap(({ code, label }, i) => {
    const value = vals[i] ?? "";
    if (value === "") return [];
    const key = keys.get(code);
    return [{ code, label, ...(key !== undefined ? { key } : {}), value }];
  });
  const keyed: Partial<Record<IndicatorKey, string>> = {};
  for (const v of values) if (v.key !== undefined) keyed[v.key] = v.value;
  return { year: row.year, kind: row.kind, kindName: KIND_NAMES[row.kind] ?? row.kind, ...(row.caen !== null ? { caen: row.caen } : {}), values, keyed, source: row.source };
};

export const fromAnaf = (sheet: BalanceSheet): Statement => {
  const withLabels = sheet.values.map((v) => ({ code: v.code, label: cleanLabel(v.label) }));
  const keys = keysOf(withLabels);
  const values = sheet.values.map((v) => {
    const key = keys.get(v.code);
    return { code: v.code, label: cleanLabel(v.label), ...(key !== undefined ? { key } : {}), value: v.value };
  });
  const keyed: Partial<Record<IndicatorKey, string>> = {};
  for (const v of values) if (v.key !== undefined) keyed[v.key] = v.value;
  return { year: sheet.year, kind: "ANAF", kindName: "read live from ANAF's balance-sheet service", ...(sheet.caen !== undefined ? { caen: sheet.caen } : {}), values, keyed, source: "https://webservicesp.anaf.ro/bilant" };
};

/** A year's headline figures, keyed in English, with the net result. */
export const headline = (s: Statement): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const { key } of INDICATORS) {
    const v = s.keyed[key];
    if (v !== undefined) out[key] = v;
  }
  const net = netResult(s.keyed);
  if (net !== undefined) out["net_result"] = net;
  return out;
};

/** The keys worth a change line, in reading order. */
const CHANGE_KEYS = ["turnover", "total_revenue", "total_expenses", "net_result", "employees", "equity", "debts", "cash", "fixed_assets", "current_assets"] as const;

/** Each year against the year before it, for the headline figures both years report. */
export const yearOverYear = (statements: readonly Statement[]): readonly { readonly year: number; readonly against: number; readonly changes: Readonly<Record<string, Change>> }[] => {
  const byYear = [...statements].sort((a, b) => a.year - b.year);
  const out: { year: number; against: number; changes: Record<string, Change> }[] = [];
  for (let i = 1; i < byYear.length; i++) {
    const cur = headline(byYear[i]!);
    const prev = headline(byYear[i - 1]!);
    const changes: Record<string, Change> = {};
    for (const key of CHANGE_KEYS) {
      if (cur[key] !== undefined && prev[key] !== undefined) changes[key] = changeOf(cur[key]!, prev[key]!);
    }
    out.push({ year: byYear[i]!.year, against: byYear[i - 1]!.year, changes });
  }
  return out;
};

/** The English names of the headline keys, for a legend. */
export const LEGEND: Readonly<Record<string, string>> = {
  ...Object.fromEntries(INDICATORS.map((i) => [i.key, indicatorName(i.key)])),
  net_result: "Net result (net profit minus net loss)",
};
