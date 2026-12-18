import { cliError, fail, inputError } from "../../domain/errors.js";
import { inOrganizationCollection, outsideCollectionsRefusal, TRASH_DAYS } from "../../domain/trash.js";
import { collectionNames } from "../../domain/views.js";
import type { Deps } from "../ports.js";

/** Whether the vault still lists the item among the live ones: a trashed item is left out of every list. */
const listed = async (deps: Deps, id: string): Promise<boolean> => (await deps.vault.listLogins({})).some((l) => l.id === id);

/**
 * Moves a login or a secure note to Bitwarden's trash, never further. Everything
 * is decided before anything is sent; an item already in the trash is answered
 * as it is. After the delete the vault is synced and listed again, so the
 * answer is what Bitwarden holds, not what the CLI printed. Never a secret:
 * id, name and collections.
 */
export const trashItem = async (deps: Deps, id: string) => {
  await deps.vault.sync();
  const item = await deps.vault.getLogin(id);
  const collections = await deps.vault.collections();
  if (!inOrganizationCollection(item, collections)) return fail(inputError(outsideCollectionsRefusal(item)));
  const answer = (trashed: boolean) => ({
    id: item.id,
    kind: item.kind,
    name: item.name,
    collections: collectionNames(item.collectionIds, collections),
    trashed,
    restorableDays: TRASH_DAYS,
  });
  if (!(await listed(deps, item.id))) return answer(false);
  await deps.vault.trashItem(item.id);
  await deps.vault.sync({ force: true });
  if (await listed(deps, item.id)) {
    return fail(cliError(`${item.name} was sent to the trash, but after a sync Bitwarden still lists it; check it in the web vault`));
  }
  return answer(true);
};
