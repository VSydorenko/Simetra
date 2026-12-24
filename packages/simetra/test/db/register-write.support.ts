import { randomUUID } from "node:crypto"
import type pg from "pg"
import { expect } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { ZERO_UUID, type CommandContext } from "simetra/model"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  PROJECT_FILE,
  ROLE_FILE,
  SUBJECT_PRICE_FILE,
  SUBJECT_PRICE_TABLE,
  grant,
  objects,
  periodicRegister,
  policyDomain,
  refAttribute,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import { claimsFor, commandAs } from "./connection"
import {
  assignmentRow,
  insert,
  orgDeltaRow,
  profileLayer,
  type Assignment,
  type Delta,
  type Seed,
} from "./rights-seed"

/**
 * Модель і засів ядра набору записів (`register-write`): періодичний регістр
 * `SubjectPrice` з обсягом виміру `region`, полями-посиланнями `project` і `about` (поліморфне) та поясом
 * проєкту, відмінним від UTC, тож обрізання періоду видно на годинах.
 */

const PRICE = objects(["InformationRegister", "SubjectPrice"])
const REGION = { dimension: "region" }

/** Ролі: обсяги `read`, `append`, `write` на регістрі. Проєктів не бачить лише `Blind`. */
const ROLES = {
  /** Усе в цілому скоупі. */
  Writer: [["any", ["read", "append", "write"]]],
  /** Бачить і додає в цілому скоупі, змінює лише свої регіони. */
  Narrow: [
    ["any", ["read", "append"]],
    [REGION, ["write"]],
  ],
  /** Бачить і змінює лише свої регіони, додає всюди. */
  Blind: [
    ["any", ["append"]],
    [REGION, ["read", "write"]],
  ],
  /** Журнал: лише додає у своїх регіонах. */
  Journal: [[REGION, ["append"]]],
} as const

type RoleName = keyof typeof ROLES
const roleIds = Object.fromEntries(
  Object.keys(ROLES).map((name, i) => [name, uuid(9900 + i)])
) as Record<RoleName, string>

export async function registerWriteModel(): Promise<CompiledModel> {
  const price = periodicRegister()[SUBJECT_PRICE_FILE] as {
    attributes: object[]
  }
  const result = await compileWithCodeNames(
    policyDomain(
      periodicRegister(),
      {
        [SUBJECT_PRICE_FILE]: {
          access: [{ attribute: "region", dimension: "region" }],
          attributes: [
            ...price.attributes,
            refAttribute(
              9910,
              "project",
              "project_id",
              objects(["Catalog", "Project"])[0]!
            ),
            {
              id: uuid(9911),
              name: "about",
              physicalName: "about",
              type: "Ref",
              allowedTypes: objects(
                ["Catalog", "Project"],
                ["Catalog", "Region"]
              ),
            },
          ],
        },
        ...Object.fromEntries(
          Object.entries(ROLES).map(([name, grants]) => [
            ROLE_FILE(`Price${name}`),
            role(
              roleIds[name as RoleName],
              `Price${name}`,
              { scopeKind: "org" },
              {
                grants: [
                  ...grants.map(([extent, actions]) =>
                    grant(PRICE, [...actions], extent)
                  ),
                  grant(
                    objects(
                      ["Catalog", "Region"],
                      ...(name === "Blind"
                        ? []
                        : [["Catalog", "Project"] as [string, string]])
                    ),
                    ["read"],
                    "any"
                  ),
                ],
              }
            ),
          ])
        ),
      },
      profileLayer(),
      { [PROJECT_FILE]: { timezone: "Europe/Kyiv" } }
    )
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/**
 * Засів: тенанти A і B, проєкти PA і PB, регіони r1, r2 (A) і rB (B). `w` — Writer в
 * обох тенантах; `n` — Narrow, `b` — Blind, `j` — Journal в A з регіоном r1;
 * `wide` — Blind з дельтою `allow write any`, тобто `write` ширший за `read`.
 */
export async function seedRegisterWrite(client: pg.Client): Promise<Seed> {
  const ids: Seed = {}
  const create = async (
    key: string,
    table: string,
    values: Record<string, unknown> = {}
  ) => {
    ids[key] = randomUUID()
    await insert(client, table, { id: ids[key], ...values })
  }
  const member = async (user: string, org: string, assignment: Assignment) => {
    ids[user] ??= await signUp(client)
    await create(`${user}@${org}`, "org_member", {
      org_id: ids[org],
      user_id: ids[user],
    })
    await insert(client, "org_role_assignments", {
      org_id: ids[org],
      ...assignmentRow(ids[`${user}@${org}`]!, assignment),
    })
  }
  await create("A", "organization")
  await create("B", "organization")
  await create("PA", "project", { org_id: ids.A })
  await create("PB", "project", { org_id: ids.B })
  await create("r1", "region", { org_id: ids.A })
  await create("r2", "region", { org_id: ids.A })
  await create("rB", "region", { org_id: ids.B })
  await create("wideRole", "org_roles", {
    org_id: ids.A,
    archetype: roleIds.Blind,
  })
  const wide: Delta = ["allow", SUBJECT_PRICE_TABLE, "write", "any"]
  await insert(
    client,
    "org_roles_delta",
    orgDeltaRow(ids.A!, ids.wideRole!, 1, wide)
  )
  await member("w", "A", { archetype: roleIds.Writer })
  await member("w", "B", { archetype: roleIds.Writer })
  await member("n", "A", { archetype: roleIds.Narrow })
  await member("b", "A", { archetype: roleIds.Blind })
  await member("j", "A", { archetype: roleIds.Journal })
  await member("wide", "A", { customRole: ids.wideRole })
  for (const user of ["n", "b", "j", "wide"])
    await insert(client, "member_region", {
      org_id: ids.A,
      member_id: ids[`${user}@A`],
      region_id: ids.r1,
    })
  return ids
}

export type Mode = "replace" | "merge" | "keepExisting"

export interface WriteCall {
  filter: unknown
  records: unknown
  expected?: unknown
  mode: Mode | null
  context?: Partial<CommandContext>
}

/** Виклик ядра так, як його зробить T3: дія контексту — за режимом. */
export function writeAs(
  client: pg.Client,
  user: string,
  call: WriteCall,
  options: { after?: string } = {}
) {
  return commandAs(
    client,
    claimsFor("user", user),
    {
      action: call.mode === "keepExisting" ? "append" : "write",
      object: SUBJECT_PRICE_TABLE,
      root: ZERO_UUID,
      ...call.context,
    },
    `SELECT public.${SUBJECT_PRICE_TABLE}_write($1::jsonb, $2::jsonb, $3::jsonb, $4)`,
    {
      ...options,
      params: [
        JSON.stringify(call.filter),
        JSON.stringify(call.records),
        call.expected === undefined ? null : JSON.stringify(call.expected),
        call.mode,
      ],
    }
  )
}
