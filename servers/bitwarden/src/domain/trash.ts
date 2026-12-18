import type { Collection, Login } from "./schema.js";

/**
 * Deleting an item, as pure rules. This server only ever moves an item to
 * Bitwarden's trash, never past it: Bitwarden keeps a trashed item for 30
 * days, when a person can restore it from the web vault, and empties it
 * after that. Only an item the account keeps in one of its organization's
 * collections can go; an item in the account's own vault is outside what the
 * agent was given to manage, and stays.
 */

/** How long Bitwarden keeps a trashed item before it empties the trash. */
export const TRASH_DAYS = 30;

/** Whether the item sits in at least one collection the account can see, inside that collection's organization. */
export const inOrganizationCollection = (item: Login, collections: readonly Collection[]): boolean =>
  item.organizationId !== null && collections.some((c) => c.organizationId === item.organizationId && item.collectionIds.includes(c.id));

/** Why an item outside the account's organization collections is refused. */
export const outsideCollectionsRefusal = (item: Login): string =>
  item.organizationId === null
    ? `${item.name} is in the account's own vault, outside any organization, and delete_item trashes only items in an organization's collections: ` +
      "a person deletes it in the web vault, if it should go"
    : `${item.name} is in none of the collections this account sees, so delete_item leaves it: a person deletes it in the web vault, if it should go`;
