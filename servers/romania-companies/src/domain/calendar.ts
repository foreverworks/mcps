import { isIsoDate } from "@foreverworks/mcp-kit";

import { fail, inputError } from "./errors.js";

/** Romania's calendar, whatever the host's zone. */
export const TIME_ZONE = "Europe/Bucharest";

/** A calendar day, YYYY-MM-DD, or an input error. */
export const dayOf = (text: string): string => (isIsoDate(text) ? text : fail(inputError(`"${text}" is not a calendar date: YYYY-MM-DD`)));
