import { randomUUID } from "node:crypto"
import type pg from "pg"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { profileLayer, signUp } from "../../../simetra/test/support"
import { seedUnderMaintenance } from "./support/db"
import { heldTarget } from "./tenant-creation.support"

/**
 * Модель і засів DB-кейсів форми груп (`docs/superpowers/specs/
 * 2026-12-21-read-grouping-design.md` §5.6): довідник `Deal` з носієм
 * власності й реквізитом кожного типу, що стає ключем чи сумою, і оборотний
 * регістр `Shipped` з двома вимірами-посиланнями, один з яких — вимір
 * доступу. `Good` не скоуплений: те саме значення виміру мають рухи різних
 * тенантів. `Probe` — об'єкт, чий хук кличе `ctx.read`, тож запис команди не
 * додає рядків до `Deal`.
 */

const ref = (kind: string, name: string) => ({ kind, name })

export const DEAL = { kind: "Catalog", name: "Deal" } as const
export const PROBE = { kind: "Catalog", name: "Probe" } as const
export const SHIPMENT = { kind: "Document", name: "Shipment" } as const
export const SHIPPED = {
  kind: "AccumulationRegister",
  name: "Shipped",
} as const

export const DEAL_OWN_READER_ID = uuid(9720)
export const DEAL_READER_ID = uuid(9721)
export const SHIPMENT_WRITER_ID = uuid(9722)
export const SHIPPED_READER_ID = uuid(9723)
export const SHIPPED_REGION_READER_ID = uuid(9724)

const orgRole = (id: string, name: string, grants: unknown[]) => ({
  [ROLE_FILE(name)]: role(id, name, { scopeKind: "org" }, { grants }),
})

function groupsLayer(): Layer {
  const deal = objects(["Catalog", "Deal"])
  const shipped = objects(["AccumulationRegister", "Shipped"])
  const probe = grant(objects(["Catalog", "Probe"]), ["read", "create"], "any")
  return {
    "enumerations/DealStage/DealStage.meta.json": {
      id: uuid(9730),
      kind: "Enumeration",
      name: "DealStage",
      physicalName: "deal_stage",
      values: [
        { id: uuid(9731), name: "Open", physicalName: "st_open" },
        { id: uuid(9732), name: "Won", physicalName: "st_won" },
        { id: uuid(9733), name: "Lost", physicalName: "st_lost" },
      ],
    },
    "catalogs/Deal/Deal.meta.json": catalog(uuid(9734), "Deal", "deal", {
      ownership: ["owner"],
      numbering: { autonumber: false },
      attributes: [
        refAttribute(9735, "owner", "owner_id", ref("Catalog", "OrgMember")),
        refAttribute(9736, "site", "site_id", ref("Catalog", "Region")),
        {
          id: uuid(9737),
          name: "subject",
          physicalName: "subject",
          type: "Ref",
          allowedTypes: objects(["Catalog", "Project"], ["Catalog", "Region"]),
        },
        refAttribute(9738, "stage", "stage", ref("Enumeration", "DealStage")),
        {
          id: uuid(9739),
          name: "units",
          physicalName: "units",
          type: "Integer",
        },
        { id: uuid(9740), name: "big", physicalName: "big", type: "BigInt" },
        {
          id: uuid(9741),
          name: "rate",
          physicalName: "rate",
          type: "Numeric",
          precision: 12,
          scale: 4,
        },
        { id: uuid(9742), name: "at", physicalName: "at", type: "DateTime" },
      ],
    }),
    "catalogs/Probe/Probe.meta.json": catalog(uuid(9743), "Probe", "probe", {
      numbering: { autonumber: false },
    }),
    "catalogs/Good/Good.meta.json": catalog(uuid(9744), "Good", "good", {
      scope: "none",
      numbering: { autonumber: false },
    }),
    "accumulation-registers/Shipped/Shipped.meta.json": {
      id: uuid(9745),
      kind: "AccumulationRegister",
      name: "Shipped",
      physicalName: "shipped",
      kindLabel: "shipped",
      scope: "org",
      registerType: "Turnover",
      recorderTypes: [SHIPMENT],
      access: [{ attribute: "region", dimension: "region" }],
      dimensions: [
        refAttribute(9746, "region", "region_id", ref("Catalog", "Region")),
        refAttribute(9747, "good", "good_id", ref("Catalog", "Good")),
      ],
      resources: [
        {
          id: uuid(9748),
          name: "qty",
          physicalName: "qty",
          type: "Numeric",
          precision: 12,
          scale: 2,
        },
      ],
    },
    "documents/Shipment/Shipment.meta.json": {
      id: uuid(9749),
      kind: "Document",
      name: "Shipment",
      physicalName: "shipment",
      kindLabel: "shipment",
      scope: "org",
      numbering: { autonumber: false },
      tabularSections: [
        {
          id: uuid(9750),
          name: "lines",
          physicalName: "shipment_lines",
          attributes: [
            refAttribute(9751, "region", "region_id", ref("Catalog", "Region")),
            refAttribute(9752, "good", "good_id", ref("Catalog", "Good")),
            {
              id: uuid(9753),
              name: "qty",
              physicalName: "qty",
              type: "Numeric",
              precision: 12,
              scale: 2,
              required: true,
            },
          ],
        },
      ],
      registerMovements: [SHIPPED],
      posting: {
        movements: [
          {
            register: SHIPPED,
            source: { tabularSection: "lines" },
            fields: { region: "row.region", good: "row.good", qty: "row.qty" },
          },
        ],
      },
    },
    ...orgRole(DEAL_OWN_READER_ID, "DealOwnReader", [
      grant(deal, ["read"], "own"),
      probe,
    ]),
    ...orgRole(DEAL_READER_ID, "DealReader", [
      grant(deal, ["read"], "any"),
      probe,
    ]),
    ...orgRole(SHIPMENT_WRITER_ID, "ShipmentWriter", [
      grant(
        objects(["Document", "Shipment"]),
        ["read", "create", "update", "post"],
        "any"
      ),
      grant(
        objects(["Catalog", "Region"], ["Catalog", "Good"]),
        ["read"],
        "any"
      ),
    ]),
    ...orgRole(SHIPPED_READER_ID, "ShippedReader", [
      grant(shipped, ["read"], "any"),
    ]),
    ...orgRole(SHIPPED_REGION_READER_ID, "ShippedRegionReader", [
      grant(shipped, ["read"], { dimension: "region" }),
    ]),
  }
}

/** Ціль моделі; тенантів і користувачів засіває кожен кейс своїх. */
export const heldGroupsTarget = () =>
  heldTarget(
    () => policyDomain(groupsLayer(), profileLayer()),
    async () => ({})
  )

/** Рядок `table` власником, повз ядро команд; повертає його id. */
export async function insertRow(
  owner: pg.Client,
  table: string,
  values: Record<string, string | number | null>
): Promise<string> {
  const row = { id: randomUUID(), ...values }
  await owner.query(
    `INSERT INTO public.${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(
      row
    )
      .map((_, i) => `$${i + 1}`)
      .join(", ")})`,
    Object.values(row)
  )
  return String(row.id)
}

export const newOrganization = (owner: pg.Client) =>
  insertRow(owner, "organization", {})

export interface Member {
  user: string
  /** Рядок членства в кожному тенанті, у порядку `orgs`. */
  members: string[]
}

/** Новий користувач — учасник тенантів `orgs` з ролями `archetypes` у кожному. */
export async function newMember(
  owner: pg.Client,
  orgs: readonly string[],
  archetypes: readonly string[]
): Promise<Member> {
  const out: Member = { user: "", members: [] }
  await seedUnderMaintenance(owner, async () => {
    out.user = await signUp(owner)
    for (const org of orgs) {
      const member = await insertRow(owner, "org_member", {
        org_id: org,
        user_id: out.user,
      })
      out.members.push(member)
      for (const archetype of archetypes)
        await insertRow(owner, "org_role_assignments", {
          org_id: org,
          subject: member,
          archetype,
        })
    }
  })
  return out
}
