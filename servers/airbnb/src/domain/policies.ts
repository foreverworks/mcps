import { at, list, plainText, text } from "./page.js";
import { displayPriceOf, type StayResult } from "./search.js";

/**
 * What the two queries a listing page runs for a stay answer:
 * StaysPdpPoliciesQuery (the "Things to know": cancellation, check-in and
 * check-out) and StaysPdpBookItQuery (the booking box: price, availability).
 */

/** Airbnb's times carry narrow no-break spaces ("3:00 PM"); plain spaces read the same everywhere. */
const spaced = (s: string): string => s.replace(/[   ]/g, " ");
const words = (value: unknown): string | undefined => {
  const t = text(value);
  return t === undefined ? undefined : spaced(t);
};

export type CancellationPolicy = {
  /** Airbnb's one-line summary for these dates: "Free cancellation before January 3. Cancel before check-in on January 8 for a partial refund." */
  readonly summary: string | undefined;
  /** Each deadline and what a cancellation before it gets back. */
  readonly milestones: readonly { readonly refund: string; readonly before: string | undefined; readonly terms: string | undefined }[];
  /** The fine print under the timeline, as plain text. */
  readonly notes: readonly string[];
};

const thingsToKnow = (json: unknown): readonly unknown[] => list(at(json, "data", "node", "pdpPresentation", "thingsToKnow"));
const thingOf = (json: unknown, type: string): unknown => thingsToKnow(json).find((item) => at(item, "type") === type);

/** The cancellation policy for the stay, or undefined when the answer carries none. */
export const cancellationPolicyOf = (json: unknown): CancellationPolicy | undefined => {
  const modal = at(json, "data", "node", "pdpPresentation", "cancellationPolicy");
  const summary = words(at(thingOf(json, "CANCELLATION_POLICY"), "title"));
  const milestones = list(at(modal, "entries")).flatMap((entry) => {
    const refund = words(at(entry, "refundType"));
    if (refund === undefined) return [];
    // "Before" + ["Jan 3", "3:00 PM"]: the deadline as the timeline shows it.
    const when = list(at(entry, "timelineSubtitles")).flatMap((s) => words(s) ?? []);
    return [{ refund, before: when.length === 0 ? undefined : when.join(", "), terms: words(at(entry, "refundTerm")) }];
  });
  if (summary === undefined && milestones.length === 0) return undefined;
  const notes = list(at(modal, "disclaimers")).flatMap((d) => {
    const t = text(d);
    return t === undefined ? [] : [spaced(plainText(t)).replace(/\s*\n\s*/g, " ").replace(/ {2,}/g, " ").trim()];
  });
  return { summary, milestones, notes };
};

/** Check-in and check-out as the listing states them for the stay: "Check in after 3:00 PM", "Check out before 11:00 AM", "Self check-in with lockbox". */
export const arrivalOf = (json: unknown): readonly string[] => {
  const item = thingOf(json, "CHECK_IN_CHECK_OUT");
  return [at(item, "title"), ...list(at(item, "previewItems"))].flatMap((s) => words(s) ?? []);
};

export type StayPrice = StayResult["price"] & {
  /** Whether the dates can be booked; when not, Airbnb's reason. */
  readonly available: boolean | undefined;
  readonly unavailable_reason: string | undefined;
  readonly instant_book: boolean | undefined;
  /** Lines Airbnb prints under the breakdown: "Pay €0 today with no extra fees." */
  readonly notes: readonly string[];
};

/** The price of the stay from the booking box, or undefined when it shows none (dates not available, say). */
export const stayPriceOf = (json: unknown, currency: string): StayPrice | undefined => {
  const bookIt = at(json, "data", "node", "pdpPresentation", "bookIt");
  const display = at(bookIt, "structuredDisplayPrice");
  const availability = at(bookIt, "availability");
  const available = at(availability, "isAvailable");
  const instant = at(availability, "canInstantBook");
  const price = displayPriceOf(display, currency);
  const reason = words(at(availability, "unavailabilityMessage")) ?? words(at(availability, "unavailabilityReason"));
  if (price.total === undefined && price.breakdown.length === 0 && typeof available !== "boolean") return undefined;
  const notes = list(at(display, "explanationData", "priceDetails")).flatMap((group) => {
    const t = text(at(group, "content"));
    return t === undefined ? [] : [spaced(plainText(t)).replace(/\s+/g, " ").trim()];
  });
  return {
    ...price,
    available: typeof available === "boolean" ? available : undefined,
    unavailable_reason: reason,
    instant_book: typeof instant === "boolean" ? instant : undefined,
    notes,
  };
};
