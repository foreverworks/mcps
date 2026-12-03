import { makeErrorKit } from "@foreverworks/mcp-kit";

/** The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts). */
export type AppError =
  /** The arguments cannot be answered as asked; nothing was fetched. */
  | { readonly kind: "input"; readonly message: string }
  /** Airbnb's robots.txt disallows the page, and the operator has not accepted that risk. Nothing was fetched. */
  | { readonly kind: "robots"; readonly path: string; readonly message: string }
  /** No such listing, or one that is no longer shown. */
  | { readonly kind: "not_found"; readonly message: string }
  /** Airbnb sent this address a short script that moves the browser to a country domain, instead of the page. */
  | { readonly kind: "redirected"; readonly target: string | undefined; readonly message: string }
  /** Airbnb asked us to slow down, or refused automated access (403, a challenge page). */
  | { readonly kind: "blocked"; readonly status: number; readonly message: string }
  /** Airbnb failed or could not be reached (status 0 is no connection). */
  | { readonly kind: "api"; readonly status: number; readonly message: string }
  /** The page arrived, but the data in it is not where or what this server expects. */
  | { readonly kind: "drift"; readonly message: string };

export const inputError = (message: string): AppError => ({ kind: "input", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });
export const drift = (message: string): AppError => ({ kind: "drift", message });

export const { fail, asAppError } = makeErrorKit<AppError>("airbnb");

/** What to do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "input":
      return "fix what the message names and call again";
    case "robots":
      return "this server follows Airbnb's robots.txt by default; the operator can accept the risk with AIRBNB_IGNORE_ROBOTS=accept (the README says what that means), or read single listings, which robots.txt allows";
    case "not_found":
      return "check the listing id (the number in airbnb.com/rooms/<id>); a listing the host took down cannot be read";
    case "redirected":
      return error.target === undefined
        ? "Airbnb sends visitors from this network to a country site but did not say which one: call again later, or run the server from another network"
        : `Airbnb sends visitors from this network to a country site: set AIRBNB_BASE_URL to ${error.target} and call again`;
    case "blocked":
      return "Airbnb is refusing or slowing automated requests from this address: wait before calling again, and keep calls few";
    case "api":
      return "Airbnb did not answer; retry in a few minutes";
    case "drift":
      return "Airbnb changed its pages: run the health tool, and update the parser and its fixtures (the README's How it works names them)";
  }
};
