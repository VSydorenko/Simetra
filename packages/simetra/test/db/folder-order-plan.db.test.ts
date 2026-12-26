import { PLATFORM_ROLES, type RuntimeCatalog } from "simetra/model"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { uuid } from "../../src/compiler/__tests__/helpers"
import {
  ROLE_FILE,
  adminRoles,
  catalog as catalogObject,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { buildRuntimeCatalog } from "../../src/compiler/runtime-catalog"
import { prepareRead, renderKnown } from "../../src/server/read"
import type { Filter } from "simetra/model"
import { signUp } from "./auth"
import { claimsFor, queryAs } from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
} from "./rights-seed"

/**
 * Порядок «групи, далі назва» читається індексом виду, без сортування скоупу.
 * Чи бере його планувальник під політикою членства, каже лише справжній
 * Postgres на засіві зі статистикою.
 */

const TABLE = "party"
const READER_ID = uuid(9500)
const ORG_ID = uuid(9901)
const ROWS = 20_000

describe("the folders-first order under RLS", () => {
  const tx = describeTransaction()
  let catalog: RuntimeCatalog
  let reader: string
  let scope: string

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        adminRoles(),
        {
          "catalogs/Party/Party.meta.json": catalogObject(
            uuid(9400),
            "Party",
            TABLE,
            {
              hierarchyType: "FoldersAndItems",
              numbering: { autonumber: false },
            }
          ),
          [ROLE_FILE("PartyReader")]: role(
            READER_ID,
            "PartyReader",
            { scopeKind: "org" },
            { grants: [grant(objects(["Catalog", "Party"]), ["read"], "any")] }
          ),
        },
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    catalog = buildRuntimeCatalog(result.model!)
    const party = catalog.objects.find((o) => o.name === "Party")!
    scope = party.attributes.find((a) => a.column === party.scopeColumn)!.name
    const client = await tx.open()
    await deploy(client, result.model!)
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PLATFORM_ROLES.command}`
    )
    reader = await signUp(client)
    await insert(client, "organization", { id: ORG_ID })
    const member = uuid(9910)
    await insert(client, "org_member", {
      id: member,
      org_id: ORG_ID,
      user_id: reader,
    })
    await insert(client, "org_role_assignments", {
      org_id: ORG_ID,
      ...assignmentRow(member, { archetype: READER_ID }),
    })
    await client.query(
      `INSERT INTO public.${TABLE} (id, org_id, code, description, is_folder)
       SELECT gen_random_uuid(), $1, lpad(g::text, 9, '0'), md5(g::text), g % 200 = 0
       FROM generate_series(1, ${ROWS}) AS g`,
      [ORG_ID]
    )
    await client.query(`ANALYZE public.${TABLE}`)
  }, 120_000)
  afterAll(() => tx.close())

  /** The names of the nodes of the plan, and the rows the page has. */
  const explain = async (conditions: Filter[]) => {
    const prepared = prepareRead(catalog, {
      object: { kind: "Catalog", name: "Party" },
      limit: 50,
      where: {
        and: [{ attribute: scope, op: "eq", value: ORG_ID }, ...conditions],
      },
      orderBy: [
        { attribute: "isFolder", direction: "desc" },
        { attribute: "description", direction: "asc" },
      ],
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const { text, params } = renderKnown(prepared.plan, null)
    const result = await queryAs<{ "QUERY PLAN": unknown }>(
      tx.client(),
      "user",
      claimsFor("user", reader),
      `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${text}`,
      params
    )
    if (!("rows" in result)) throw new Error(`EXPLAIN failed: ${result.code}`)
    const nodes: string[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk)
      if (typeof value !== "object" || value === null) return
      const node = value as Record<string, unknown>
      if (typeof node["Node Type"] === "string") nodes.push(node["Node Type"])
      Object.values(node).forEach(walk)
    }
    walk(result.rows[0]!["QUERY PLAN"])
    return nodes
  }

  it.each<[string, Filter[]]>([
    ["the first page of the list", []],
    [
      "the search of the palette by a part of a word",
      [
        { attribute: "deletionMark", op: "eq", value: false },
        { attribute: "description", op: "contains", value: "a" },
      ],
    ],
  ])("%s reads the index and sorts nothing", async (_, conditions) => {
    const nodes = await explain(conditions)
    expect(nodes.join()).toMatch(/Index (Only )?Scan/)
    expect(nodes.filter((node) => /Sort/.test(node))).toEqual([])
  })
})
