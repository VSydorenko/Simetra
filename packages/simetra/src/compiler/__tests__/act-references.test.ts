import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  MEMBER_FILE,
  ROLE_FILE,
  catalog,
  compileRights,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  tenantSelfService,
  type Layer,
} from "./fixtures/rights"
import { uuid } from "./helpers"

/**
 * Посилання на прийняту таблицю в ядрах команд (`docs/architecture/server-command.md`
 * «Агент і прийняті таблиці»): запит з `act` іде гілкою, що таблиці не називає.
 * Текст судимо тут, бо планування запиту видно лише за ним; що відповідає база —
 * `agent-boundary.db.test.ts`.
 */

const FLAT = { kind: "CustomTable", name: "Flat" }
const RELATION = "public.flat"
/** Літерал: спільний з генератором рядок не помітив би його зміни. */
const ACT =
  "coalesce(nullif(current_setting('request.jwt.claims'::text, true), ''::text)::jsonb ? 'act'::text, false)"

const flat = (id: number) => refAttribute(id, "flat", "flat_id", FLAT)
const layer: Layer = {
  "custom-tables/Flat/Flat.meta.json": {
    id: uuid(9810),
    kind: "CustomTable",
    name: "Flat",
    physicalName: "flat",
    kindLabel: "flat",
    scope: "none",
    rowLevelSecurity: "enabled",
    columns: [
      {
        id: uuid(9811),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
    ],
    primaryKey: { name: "flat_pkey", columns: ["id"] },
  },
  "catalogs/Link/Link.meta.json": catalog(uuid(9820), "Link", "link", {
    attributes: [
      flat(9821),
      {
        id: uuid(9822),
        name: "either",
        physicalName: "either",
        type: "Ref",
        allowedTypes: [FLAT, ...objects(["Catalog", "Region"])],
      },
      { ...refAttribute(9823, "many", "many_ids", FLAT), array: true },
    ],
    tabularSections: [
      {
        id: uuid(9824),
        name: "lines",
        physicalName: "link_lines",
        attributes: [flat(9825)],
      },
    ],
  }),
  "information-registers/Marks/Marks.meta.json": {
    id: uuid(9830),
    kind: "InformationRegister",
    name: "Marks",
    physicalName: "marks",
    kindLabel: "marks",
    scope: "org",
    dimensions: [flat(9831)],
  },
  [ROLE_FILE("LinkWriter")]: role(
    uuid(9850),
    "LinkWriter",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "Link"]),
          ["read", "create", "update"],
          "any"
        ),
        grant(
          objects(["InformationRegister", "Marks"]),
          ["read", "append", "write"],
          "any"
        ),
      ],
    }
  ),
}

let model: CompiledModel
beforeAll(async () => {
  const files = policyDomain(tenantSelfService(), layer)
  const member = JSON.parse(files.get(MEMBER_FILE)!) as {
    attributes: object[]
  }
  member.attributes.push(flat(9840))
  files.set(MEMBER_FILE, JSON.stringify(member))
  const result = await compileRights(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = result.model!
}, 60_000)

/** Розгалуження за `act` цілком: межі тримає відступ оператора. */
const BRANCHES = new RegExp(
  `^( *)IF ${ACT.replace(/[()?']/g, "\\$&")} THEN\\n([^]*?)\\n\\1ELSE\\n([^]*?)\\n\\1END IF;$`,
  "gm"
)
const branchesOf = (sql: string) =>
  [...sql.matchAll(BRANCHES)].map(([, , act, open]) => ({
    act: act!,
    open: open!,
  }))

describe("a reference to an adopted table in a command core", () => {
  // Гілок — стільки, скільки посилань: `save` має окремі створення й зміну
  it.each([
    ["the header and a tabular section", "link_save", 7],
    ["the membership row of a new root", "org_member_simetra_member_check", 1],
    ["the record set of a register", "marks_write", 1],
  ])("%s: the act branch does not name the table", (_, name, count) => {
    const { sql } = model.sqlUnits.find((u) =>
      u.identity.startsWith(`function:public.${name}(`)
    )!
    const branches = branchesOf(sql)
    expect(branches).toHaveLength(count)
    for (const { act, open } of branches) {
      expect(act).not.toContain(RELATION)
      expect(open).toContain(RELATION)
    }
    expect(sql.replace(BRANCHES, "")).not.toContain(RELATION)
  })

  it("a core without such a reference has no branch", () => {
    const branched = model.sqlUnits
      .filter((u) => branchesOf(u.sql).length > 0)
      .map((u) => u.identity.replace(/\(.*/, ""))
    expect(branched.sort()).toEqual([
      "function:public.link_save",
      "function:public.marks_write",
      "function:public.org_member_save",
      "function:public.org_member_simetra_member_check",
    ])
  })
})
