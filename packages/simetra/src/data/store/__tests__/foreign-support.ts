import type { CatalogEntryAttribute, OrderBy, ReadQuery } from "simetra/model"
import {
  ORGANIZATION_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import type { FakeSource } from "../testing/fake-source"
import type { Key, Values } from "../types"
import { S, isKeys, key, org, setup, task } from "./core-support"

/*
 * Список із порядком за полем через посилання: угода → клієнт → країна. Клієнт
 * має скоуп, тож схованим його робить чужа організація (`HIDDEN_ORG`).
 */

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const attr = (
  n: number,
  name: string,
  extra: Partial<CatalogEntryAttribute> = {}
) => catalogEntryAttribute({ id: id(n), name, column: name, ...extra })
const refTo = (n: number, name: string, object: string) =>
  attr(n, name, {
    type: "Ref",
    maxLength: undefined,
    ref: { object, constraint: `${name}_fkey` },
  })
const scope = task.attributes[0]!

export const COUNTRY_ID = id(701)
export const CLIENT_ID = id(702)

export const country = catalogEntry({
  id: COUNTRY_ID,
  name: "Country",
  scopeColumn: undefined,
  scopeKindId: undefined,
  presentation: { attribute: "name" },
  attributes: [attr(711, "name")],
  tabularSections: [],
})
export const client = catalogEntry({
  id: CLIENT_ID,
  name: "Client",
  attributes: [
    scope,
    attr(721, "name"),
    attr(722, "grade", {
      type: "Ref",
      maxLength: undefined,
      enumValues: [
        { name: "High", label: "high" },
        { name: "Low", label: "low" },
      ],
    }),
    refTo(723, "country", COUNTRY_ID),
  ],
  tabularSections: [],
})
export const deal = catalogEntry({
  id: id(703),
  name: "Deal",
  attributes: [scope, attr(731, "title"), refTo(732, "client", CLIENT_ID)],
  tabularSections: [],
})
export const DEAL_OBJECTS = [deal, client, country, org]

const rights = catalogRights()
/**
 * The same objects with read rights. The country has a scope too ({@link COUNTRY_ORG}),
 * so its right goes apart from the ones on deals and clients.
 */
export const DEAL_OBJECTS_R = [
  { ...deal, kindLabel: "deal", rights },
  { ...client, kindLabel: "client", rights },
  catalogEntry({
    id: COUNTRY_ID,
    name: "Country",
    kindLabel: "country",
    presentation: { attribute: "name" },
    attributes: [scope, attr(711, "name")],
    tabularSections: [],
    rights,
  }),
  org,
]

export const DEAL = "Catalog.Deal"
export const CLIENT = "Catalog.Client"
export const COUNTRY = "Catalog.Country"
/** The organization whose rows the reader does not see. */
export const HIDDEN_ORG = ORGANIZATION_ID
export const EPOCH = "a".repeat(64)

/** A read of missing cells: by keys, in the order of the list. */
export const isCellsRead = (read: { query: ReadQuery | undefined }): boolean =>
  isKeys(read) && read.query !== undefined && "orderBy" in read.query

/** The list order of the platform: NULL after the values, whatever the direction. */
export const byClient = (
  direction: "asc" | "desc" = "asc",
  attribute = "client.name"
): OrderBy => [{ attribute, direction, nulls: "last" }]

/** The key of the client number `n`; deals are `key(n)`. */
export const clientKey = (n: number): Key => key(500 + n)

/** The core and the fake server over the catalog of deals, clients and countries. */
export function dealSetup(options: Parameters<typeof setup>[0] = {}) {
  const h = setup({ objects: DEAL_OBJECTS, epoch: EPOCH, ...options })
  h.fake.setVisibleScopes([S, null])
  return h
}

export const addClient = (fake: FakeSource, n: number, values: Values = {}) =>
  fake.insert(CLIENT, {
    ...{ ref: clientKey(n), org: S, name: `c${n}`, grade: null, country: null },
    ...values,
  })

/** A deal of the client number `of`; `null` — an empty reference. */
export const addDeal = (
  fake: FakeSource,
  n: number,
  of: number | null,
  values: Values = {}
) =>
  fake.insert(DEAL, {
    ...{ ref: key(n), org: S, title: `d${n}` },
    client: of === null ? null : clientKey(of),
    ...values,
  })

/**
 * `road` stops answers on their way back: read already, with the rights of that
 * moment. `isApart` — the rows come from a source of their own, so the rights
 * never share a request with them.
 */
export function roadSetup({
  isApart = false,
  ...options
}: Parameters<typeof setup>[0] & { isApart?: boolean } = {}) {
  const road: { stops?: (query: unknown) => boolean; waiting: (() => void)[] } =
    { waiting: [] }
  const reads = new WeakMap<FakeSource, FakeSource["adapter"]["read"]>()
  const readOf = (fake: FakeSource) => {
    const read: FakeSource["adapter"]["read"] = async (items, readOptions) => {
      const answer = await fake.adapter.read(items, readOptions)
      if (
        items.some(
          (item) => "query" in item && road.stops?.(item.query) === true
        )
      )
        await new Promise<void>((go) => road.waiting.push(go))
      return answer
    }
    if (!reads.has(fake)) reads.set(fake, read)
    return reads.get(fake)!
  }
  const h = setup({
    objects: DEAL_OBJECTS_R,
    epoch: EPOCH,
    rightsSnapshot: true,
    adapter: (fake) => ({ ...fake.adapter, read: readOf(fake) }),
    ...(isApart
      ? {}
      : { server: (fake) => ({ ...fake.server, read: readOf(fake) }) }),
    ...options,
  })
  return { ...h, road }
}
