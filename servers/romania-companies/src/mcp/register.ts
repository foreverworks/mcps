import { isIsoDate, type McpServer } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { company, financials, findCaen, findPeople, health, searchCompanies, vatStatus } from "../app/usecases/companies.js";
import type { Registry } from "../infra/registry.js";
import { handled } from "./envelope.js";

const companyRef = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .describe('The fiscal code (CUI, "14399840" or "RO14399840") or the trade register number, in either form ("J40/372/2002" or "J2002000372404").');
const limit = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback).describe("How many to return.");
const offset = z.number().int().min(0).max(10_000).default(0).describe("Skip this many, to page through a long answer.");

/** The data is looked for at the first call, not at start: listing the tools touches no network. */
const started = (deps: Deps): true => {
  deps.data.start();
  return true;
};

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps, registry: Registry): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "What data is loaded: the date of the trade register snapshot and how many companies and people it holds, the years of financial statements, each source's licence, when data.gov.ro was last checked, and a rebuild under way with its progress. The first start downloads about 3 GB and takes a while; lookups by fiscal code answer from ANAF meanwhile.",
      inputSchema: {},
    },
    handled(async () => started(deps) && health(deps, registry)),
  );

  server.registerTool(
    "company",
    {
      title: "Look up a company",
      description:
        "One Romanian company by fiscal code (CUI) or trade register number: name, register number and EUID, registration date, legal form, registered address, website, its statuses in the register (active, dissolved, insolvent, deregistered...), main and authorised CAEN activities, the people who run it (administrators, legal representatives, liquidators) with their role (and the locality they live in, where the register gives it), branches abroad, today's VAT, VAT-on-collection, split-VAT, inactive and e-Factura status from ANAF, and the headline figures of every balance sheet it filed since 2008. Money is whole lei as text. Shareholders are not in any free source.",
      inputSchema: {
        company: companyRef,
        live: z.boolean().default(true).describe("Ask ANAF for today's VAT status and for a balance sheet newer than the bulk files (one or two calls); false answers from the files alone."),
      },
    },
    handled(async (a) => started(deps) && company(deps, registry, { company: a.company, live: a.live })),
  );

  server.registerTool(
    "search_companies",
    {
      title: "Search companies",
      description:
        "Companies by name (every word must appear, diacritics ignored, the last word may be a prefix), main or authorised CAEN activity, county, locality (a prefix: \"Bucuresti\" is every sector) or legal form, alone or combined. Active companies only unless include_deregistered. Each with its fiscal code, register number, place, status and main CAEN. Shortest names first; page with offset.",
      inputSchema: {
        name: z.string().trim().min(1).max(200).optional().describe('Words of the name: "dante international", "brutaria".'),
        caen: z.string().trim().regex(/^\d{4}$/, "a four-digit CAEN class, like 6201").optional().describe("A CAEN class, four digits; find_caen finds one from words."),
        activity: z.enum(["main", "authorised"]).default("main").describe("main: the CAEN of the newest financial statement; authorised: any activity in the register's list."),
        county: z.string().trim().min(2).max(60).optional().describe('A county ("Cluj", "Brasov") or "Bucuresti".'),
        locality: z.string().trim().min(2).max(80).optional().describe('A locality, or the start of one: "Cluj-Napoca", "Bucuresti Sectorul 3".'),
        legal_form: z.string().trim().min(2).max(10).optional().describe("SRL, SA, PFA, II, IF, SNC, RA, ..."),
        include_deregistered: z.boolean().default(false).describe("Include companies struck off the register."),
        limit: limit(100, 20),
        offset,
      },
    },
    handled(async (a) =>
      started(deps) &&
      searchCompanies(deps, registry, {
        ...(a.name !== undefined ? { name: a.name } : {}),
        ...(a.caen !== undefined ? { caen: a.caen } : {}),
        activity: a.activity,
        ...(a.county !== undefined ? { county: a.county } : {}),
        ...(a.locality !== undefined ? { locality: a.locality } : {}),
        ...(a.legal_form !== undefined ? { legal_form: a.legal_form } : {}),
        include_deregistered: a.include_deregistered,
        limit: a.limit,
        offset: a.offset,
      }),
    ),
  );

  server.registerTool(
    "find_person",
    {
      title: "Companies run by a person",
      description:
        "The companies where a person is an administrator, legal representative, liquidator or family business member, found by name in the register (every word, any order, diacritics ignored): each with the role, the locality the person lives in, and the company's fiscal code, register number and whether it is struck off. Not shareholders: the free register does not publish them. A name can belong to several people: the locality they live in, where the register gives it (mostly for companies acting as representatives, rarely for people), and the companies themselves tell them apart.",
      inputSchema: {
        name: z.string().trim().min(3).max(120).describe('A person\'s name, in any order: "Ana Popescu".'),
        role: z.string().trim().min(3).max(60).optional().describe('Only this role, or part of it: "administrator", "lichidator".'),
        county: z.string().trim().min(2).max(60).optional().describe("Only companies registered in this county."),
        limit: limit(100, 30),
        offset,
      },
    },
    handled(async (a) => started(deps) && findPeople(deps, registry, { name: a.name, ...(a.role !== undefined ? { role: a.role } : {}), ...(a.county !== undefined ? { county: a.county } : {}), limit: a.limit, offset: a.offset })),
  );

  server.registerTool(
    "financials",
    {
      title: "Financial history",
      description:
        "Every financial statement a company filed since 2008, year by year: turnover, revenue, expenses, net profit or loss, employees, equity, debts, cash, assets, with the exact difference and the percentage change against the year before. A year newer than the Ministry of Finance's bulk files is read live from ANAF. With detail, every published indicator with its Romanian label. Money is whole lei as text, never rounded.",
      inputSchema: {
        company: companyRef,
        live: z.boolean().default(true).describe("Ask ANAF for the years after the newest bulk file (up to two calls)."),
        detail: z.boolean().default(false).describe("Every indicator with its code and Romanian label, not only the headline figures."),
      },
    },
    handled(async (a) => started(deps) && financials(deps, registry, { company: a.company, live: a.live, detail: a.detail })),
  );

  server.registerTool(
    "vat_status",
    {
      title: "VAT status",
      description:
        "ANAF's VAT payer registry, live, for up to 100 fiscal codes at once: name, address, whether each is registered for VAT and since when, VAT on collection, split VAT, inactive, e-Factura registration and the tax office. A date answers as of that day. For checking customers and suppliers before invoicing.",
      inputSchema: {
        cuis: z.array(z.string().trim().min(2).max(14)).min(1).max(100).describe('Fiscal codes, with or without "RO".'),
        date: z.string().trim().refine(isIsoDate, { message: "a calendar date, YYYY-MM-DD" }).optional().describe("The day to answer for, YYYY-MM-DD; default today."),
      },
    },
    handled(async (a) => started(deps) && vatStatus(deps, { cuis: a.cuis, ...(a.date !== undefined ? { date: a.date } : {}) })),
  );

  server.registerTool(
    "find_caen",
    {
      title: "Find a CAEN class",
      description:
        'CAEN activity classes (Romania\'s NACE) by words of their name, diacritics ignored ("software", "brutarie"), or one class by its four digits, in Rev. 2 (2008) and Rev. 3 (2025), from ONRC\'s own list. Use it before search_companies by activity.',
      inputSchema: {
        query: z.string().trim().min(2).max(100).describe('Words of the activity, or a four-digit code: "programare", "6201".'),
        limit: limit(50, 15),
      },
    },
    handled(async (a) => started(deps) && findCaen(deps, registry, { query: a.query, limit: a.limit })),
  );
};
