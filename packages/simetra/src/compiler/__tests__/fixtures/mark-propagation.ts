import { uuid } from "../helpers"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  type Layer,
} from "./rights"

/**
 * Довідники поширення позначки видалення (спека
 * `2026-12-22-mark-propagation-design.md` §5.1–§5.3) поверх `policyDomain()`.
 *
 * `Party` (ієрархія) і `Vendor` → `Deal` (два види власника, своя ієрархія) →
 * `Line`. Імена таблиць ідуть проти порядку власників: `party` > `deal` >
 * `aline`, тож порядок за таблицею від порядку проєкту відрізняється.
 *
 * `Area` — нескоуплений ієрархічний корінь зі скоупленими підлеглими: `Plot`,
 * прив'язаний до контейнера `Site`, і `Poster` з `publicRead`.
 */
export const PARTY_ID = uuid(8801)
export const VENDOR_ID = uuid(8802)
export const DEAL_ID = uuid(8803)
export const LINE_ID = uuid(8804)
export const NOTE_ID = uuid(8805)
export const AREA_ID = uuid(8806)
export const SITE_ID = uuid(8807)
export const PLOT_ID = uuid(8808)
export const POSTER_ID = uuid(8809)

/** Усі дії над `Party`, `Vendor`, `Deal` і `Line`. */
export const MARK_ALL_ROLE_ID = uuid(8821)
/** Те саме, але `Deal` — лише власні: ціль іншого виконавця без права. */
export const MARK_OWN_DEALS_ROLE_ID = uuid(8822)
/** Лише `Deal` і `Line`: право на цілі без права на корінь `Party`. */
export const MARK_TARGETS_ONLY_ROLE_ID = uuid(8823)
/** Глобальна роль над `Area`. */
export const AREA_ROLE_ID = uuid(8824)
/** Контейнерна роль `Site` над `Plot`: предикат без умови скоупу. */
export const SITE_ROLE_ID = uuid(8825)
/** Усе потрібне командам над деревом: ще й видалення, публікація й права. */
export const MARK_KEEPER_ROLE_ID = uuid(8826)

const file = (name: string) => `catalogs/${name}/${name}.meta.json`
const ref = (name: string) => ({ kind: "Catalog", name })
const catalogs = (...names: string[]) =>
  objects(...names.map((n): [string, string] => ["Catalog", n]))

/** Поле `owners` з довідників за іменами. */
export const ownedBy = (...names: string[]) => ({ owners: catalogs(...names) })

/** Без автонумерації: лічильник ставив би паралельні сесії в чергу. */
const plain = (
  id: string,
  name: string,
  table: string,
  rest: Record<string, unknown> = {}
) => ({
  [file(name)]: catalog(id, name, table, {
    numbering: { autonumber: false },
    ...rest,
  }),
})

export function markPropagationLayer(): Layer {
  const writes = ["read", "create", "update", "markDeletion"]
  const roles = (
    id: string,
    name: string,
    assignedOn: unknown,
    grants: unknown[]
  ) => ({ [ROLE_FILE(name)]: role(id, name, assignedOn, { grants }) })
  const org = { scopeKind: "org" }
  return {
    ...plain(PARTY_ID, "Party", "party", {
      hierarchyType: "FoldersAndItems",
    }),
    ...plain(VENDOR_ID, "Vendor", "vendor"),
    ...plain(DEAL_ID, "Deal", "deal", {
      ...ownedBy("Party", "Vendor"),
      hierarchyType: "ItemsOnly",
      ownership: ["assignee"],
      attributes: [
        refAttribute(8811, "assignee", "assignee_id", ref("OrgMember")),
      ],
    }),
    ...plain(LINE_ID, "Line", "aline", ownedBy("Deal")),
    ...plain(AREA_ID, "Area", "area", {
      scope: "none",
      hierarchyType: "ItemsOnly",
    }),
    ...plain(SITE_ID, "Site", "site", { rightsContainer: true }),
    ...plain(PLOT_ID, "Plot", "plot", {
      ...ownedBy("Area"),
      containerBinding: "site",
      attributes: [refAttribute(8812, "site", "site_id", ref("Site"))],
    }),
    ...plain(POSTER_ID, "Poster", "poster", {
      ...ownedBy("Area"),
      publicRead: "authenticated",
    }),
    ...roles(MARK_ALL_ROLE_ID, "MarkAll", org, [
      grant(catalogs("Party", "Vendor", "Deal", "Line"), writes, "any"),
    ]),
    ...roles(MARK_OWN_DEALS_ROLE_ID, "MarkOwnDeals", org, [
      grant(catalogs("Party", "Line"), writes, "any"),
      grant(catalogs("Deal"), writes, "own"),
    ]),
    ...roles(MARK_TARGETS_ONLY_ROLE_ID, "MarkTargetsOnly", org, [
      grant(catalogs("Deal", "Line"), writes, "any"),
    ]),
    ...roles(AREA_ROLE_ID, "AreaKeeper", "global", [
      grant(catalogs("Area"), writes, "any"),
    ]),
    ...roles(SITE_ROLE_ID, "SiteKeeper", { container: ref("Site") }, [
      grant(catalogs("Plot"), writes, "any"),
    ]),
  }
}

/**
 * Поверх `markPropagationLayer` — для команд через рантайм: `Line`
 * публікується, а «Призначення ролей» мають підлеглий довідник `Note`.
 */
export function markRuntimeLayer(): Layer {
  return {
    [file("Line")]: { publicRead: { role: "authenticated", published: true } },
    ...plain(NOTE_ID, "Note", "note", ownedBy("OrgRoleAssignments")),
    [ROLE_FILE("MarkKeeper")]: role(
      MARK_KEEPER_ROLE_ID,
      "MarkKeeper",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            catalogs("Party", "Vendor", "Deal", "Line", "Note"),
            ["read", "create", "update", "markDeletion", "delete"],
            "any"
          ),
          grant(catalogs("Line"), ["publish", "unpublish"], "any"),
          grant(
            catalogs("OrgRoleAssignments"),
            ["read", "administerRights"],
            "any"
          ),
        ],
      }
    ),
  }
}
