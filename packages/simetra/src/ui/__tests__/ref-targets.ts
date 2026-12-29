import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import { task } from "../../data/store/__tests__/core-support"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../model/runtime/__tests__/entries"

/** Цілі посилань для тестів хостів: спільні картці й списку. */

export const CLIENT = "Catalog.Client"
export const CLIENT_ID = "00000000-0000-4000-8000-000000000301"

export const UNSCOPED = {
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
}

export const target = (
  id: string,
  kind: "Catalog" | "Document",
  name: string,
  attribute: CatalogEntryAttribute,
  overrides: Partial<CatalogEntry> = {}
): CatalogEntry =>
  catalogEntry({
    id,
    kind,
    name,
    kindLabel: name.toLowerCase(),
    table: { schema: "public", name: name.toLowerCase() },
    rights: catalogRights(),
    presentation: { attribute: attribute.name },
    tabularSections: [],
    attributes: [task.attributes[0]!, attribute],
    ...UNSCOPED,
    ...overrides,
  })

export const client = (overrides: Partial<CatalogEntry> = {}) =>
  target(
    CLIENT_ID,
    "Catalog",
    "Client",
    catalogEntryAttribute({ name: "title", column: "title" }),
    overrides
  )

export const reference = (
  name: string,
  object: string,
  overrides: Partial<CatalogEntryAttribute> = {}
) =>
  catalogEntryAttribute({
    id: `00000000-0000-4000-8000-0000000004${object.slice(-2)}`,
    name,
    column: `${name}_id`,
    type: "Ref",
    required: false,
    maxLength: undefined,
    ref: { object, constraint: `task_${name}_id_fkey` },
    ...overrides,
  })

/** What a person reads in the input of a reference: its text, else its hint. */
export const readIn = (input: HTMLInputElement) =>
  input.value || input.placeholder
