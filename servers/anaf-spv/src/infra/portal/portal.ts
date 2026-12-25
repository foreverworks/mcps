import type { PortalPort } from "../../app/ports.js";
import type { Exclusive } from "../store.js";
import { makeContact } from "./contact.js";
import { makeDeclarations } from "./declarations.js";
import type { Flowx } from "./flowx.js";
import { makeMessages, probeWith } from "./messages.js";
import { makeRequests } from "./requests.js";
import type { TokenKeeper } from "./tokens.js";

/**
 * SPV's flows behind the stored session, one operation at a time on it
 * (`exclusive`, across processes on the same state dir). An operation that
 * ends well marks the session as last good now.
 */
export const makePortal = (flowx: Flowx, keeper: TokenKeeper, now: () => number, exclusive: Exclusive): PortalPort => {
  const messages = makeMessages(flowx);
  const requests = makeRequests(flowx);
  const contact = makeContact(flowx, now);
  const file = makeDeclarations(flowx);
  const probe = probeWith(flowx);
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    exclusive(async () => {
      // No session stored, or one that cannot be refreshed: say so before anything reaches SPV.
      await keeper.bearer();
      const value = await fn();
      await keeper.touch();
      return value;
    });
  return {
    probe: () => run(probe),
    withMessages: (use) => run(() => messages(use)),
    requestForm: () => run(requests.requestForm),
    submitRequest: (request) => run(() => requests.submitRequest(request)),
    contactForm: () => run(contact.contactForm),
    submitContact: (message) => run(() => contact.submitContact(message)),
    fileDeclaration: (filing) => run(() => file(filing)),
  };
};
