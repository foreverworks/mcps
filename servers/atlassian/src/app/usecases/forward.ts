import { fail, inputError } from "../../domain/errors.js";
import { toolsFor } from "../../domain/tools.js";
import type { Deps, UpstreamResult } from "../ports.js";

/** A call to one of Atlassian's tools, answered as Atlassian answered it. */
export const callAtlassian = async (deps: Deps, name: string, args: Readonly<Record<string, unknown>>): Promise<UpstreamResult> => {
  if (!toolsFor(deps.config.access).includes(name)) return fail(inputError(`${name} is not a tool this server offers`));
  return deps.upstream.callTool(name, args);
};
