import { randomUUID } from "node:crypto"
import type pg from "pg"
import { compile, type CompiledModel } from "simetra/compiler"
import { expect } from "vitest"
import {
  grant,
  objects,
  role,
  systemCatalog,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  SCOPE_FUNCTIONS_FILE,
  acceptDebt,
  attribute,
  catalog,
  customTable,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "../../src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../src/compiler/sql/head-settings"
import { signUp } from "./auth"
import { member, organization } from "./membership.support"
import { testProvider } from "./profile"
import { assignmentRow, deploy, insert } from "./rights-seed"

/**
 * Фікстура закріплення скоупу (Р-F1-3, Р-F1-4), спільна для `scope-pin`
 * (межа тенанта) і `scope-pin-rights` (факти актора й знімок): види `org`
 * (членство) і `team` (дослівна функція) на трьох рівнях прав.
 */

/** Claims із закріпленням `value`; `undefined` — без ключа `pin`. */
export const withPin = (claims: Record<string, unknown>, value: unknown) =>
  value === undefined ? claims : { ...claims, pin: value }

export const ORG_KIND = uuid(80)
export const TEAM_KIND = uuid(90)
export const READER_ID = uuid(94)

/**
 * Рівень прав фікстури межі: `none` — без жодної `Role` (функцій прав немає,
 * обгортку дослівного виду дає генератор членства); `role` — роль кожного
 * користувача без довідників прав (функції прав є, знімка немає, публічні
 * функції фактів — тіла поточного користувача); `snapshot` — довідники прав
 * `org` і роль читання коренів рівня скоупу, тож є знімок актора, обгортка —
 * диспетчер, а рядки читаються.
 */
export type PinRights = "none" | "role" | "snapshot"

/**
 * Вид `org` з функцією членства й вид `team` з дослівною функцією над
 * `TeamSeat`. Роль читання коренів — рівня скоупу `org`: рядки коренів
 * звужують і закріплені права (Р-F1-4), і межа тенанта, тож кейс рядків —
 * тест поведінки, а мутації стережуть власні виходи джерел.
 */
export function pinDomain(rights: PinRights): Map<string, string> {
  const users = { kind: "Catalog", name: "Users" }
  const files = metaFiles({
    "project.meta.json": project({
      database: { provider: testProvider() },
      scopeKinds: [
        {
          id: ORG_KIND,
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: "membership",
        },
        {
          id: TEAM_KIND,
          name: "team",
          physicalName: "team_id",
          root: { object: { kind: "Catalog", name: "Team" } },
          setFunction: { schema: "public", name: "team_ids" },
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    "catalogs/Team/Team.meta.json": catalog("Team", { scope: "team" }),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      role: "users",
      scope: "none",
    }),
    "catalogs/OrgMember/OrgMember.meta.json": catalog("OrgMember", {
      scope: "org",
      membership: { user: "user" },
      attributes: [
        attribute("user", { physicalName: "user_id", type: "Ref", ref: users }),
      ],
    }),
    "catalogs/TeamSeat/TeamSeat.meta.json": catalog("TeamSeat", {
      scope: "none",
      ownership: ["user"],
      attributes: [
        attribute("user", { physicalName: "user_id", type: "Ref", ref: users }),
        attribute("team", { physicalName: "team", type: "UUID" }),
      ],
    }),
    ...(rights === "role"
      ? {
          "roles/SeatReader/SeatReader.meta.json": role(
            uuid(91),
            "SeatReader",
            "everyUser",
            {
              grants: [
                grant(objects(["Catalog", "TeamSeat"]), ["read"], "own"),
              ],
            }
          ),
        }
      : {}),
    ...(rights === "snapshot"
      ? {
          "catalogs/OrgRoles/OrgRoles.meta.json": systemCatalog(
            uuid(92),
            "OrgRoles",
            "org_roles",
            "rightsRoles",
            "org"
          ),
          "catalogs/OrgRoleAssignments/OrgRoleAssignments.meta.json":
            systemCatalog(
              uuid(93),
              "OrgRoleAssignments",
              "org_role_assignments",
              "roleAssignments",
              "org"
            ),
          "roles/OrgReader/OrgReader.meta.json": role(
            READER_ID,
            "OrgReader",
            { scopeKind: "org" },
            {
              grants: [
                grant(objects(["Catalog", "Organization"]), ["read"], "any"),
              ],
            }
          ),
        }
      : {}),
  })
  files.set(
    SCOPE_FUNCTIONS_FILE,
    `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT s.team FROM public.team_seat s WHERE s.user_id = (SELECT simetra.current_user_id()) $$;`
  )
  return files
}

/** Ключі засіву фікстури межі. */
export interface PinSeed {
  user: string
  a: string
  b: string
  memberA: string
  memberB: string
  teamA: string
  teamB: string
}

/**
 * `compiled` — модель домену, що розширює `pinDomain(rights)` (`reachDomain`).
 * Користувач — учасник `org` A і B та місця в командах TA і TB; скоупу C
 * (закріплення без членства) у базі немає.
 */
export async function deployPinDomain(
  client: pg.Client,
  rights: PinRights,
  compiled?: CompiledModel
): Promise<PinSeed> {
  let model = compiled
  if (model === undefined) {
    const result = await compile(pinDomain(rights))
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    model = result.model!
  }
  expect(model.contracts.roles.length > 0).toBe(rights !== "none")
  expect(model.contracts.rightsCatalogs.length > 0).toBe(rights === "snapshot")
  await deploy(client, model)
  const user = await signUp(client)
  const a = await organization(client)
  const b = await organization(client)
  const team = async () => {
    const id = randomUUID()
    await client.query(
      "INSERT INTO public.team (id, description) VALUES ($1, 'Team')",
      [id]
    )
    await client.query(
      "INSERT INTO public.team_seat (id, description, user_id, team) VALUES (gen_random_uuid(), 'Seat', $1, $2)",
      [user, id]
    )
    return id
  }
  const seed = {
    user,
    a,
    b,
    memberA: await member(client, a, user),
    memberB: await member(client, b, user),
    teamA: await team(),
    teamB: await team(),
  }
  // Роль читання коренів `org` в A і B.
  if (rights === "snapshot")
    for (const [org, holder] of [
      [a, seed.memberA],
      [b, seed.memberB],
    ] as const)
      await insert(client, "org_role_assignments", {
        org_id: org,
        ...assignmentRow(holder, { archetype: READER_ID }),
      })
  return seed
}

/** Множина — текстом у порядку байтів, як `sort()` JS. */
export const setOf = (query: string) =>
  `ARRAY(SELECT x::text FROM (${query}) AS q(x) ORDER BY x::text COLLATE "C")`

export const FOLDER_WRITER_ID = uuid(95)

/**
 * Довідник `Folder` з `Ref` на прийняту `TeamDoc` під RLS (#725, клас
 * «досяжне агентом»): перевірка посилання ядра команди читає `team_doc` під
 * роллю команд, тож дослівна політика `team_doc` виконується в транзакції
 * агента. `set` — вираз множини команд у політиці: прямий виклик дослівної
 * функції чи обгортка. Грант `SELECT` ролі команд — той, що застосунку
 * потрібен, аби посилатися на прийняту таблицю.
 */
export function reachDomain(set: string): Promise<Map<string, string>> {
  const files = pinDomain("role")
  for (const [file, data] of Object.entries({
    "catalogs/Folder/Folder.meta.json": catalog("Folder", {
      scope: "none",
      ownership: ["owner"],
      attributes: [
        attribute("owner", {
          physicalName: "owner_id",
          type: "Ref",
          ref: { kind: "Catalog", name: "Users" },
        }),
        attribute("doc", {
          physicalName: "doc",
          type: "Ref",
          ref: { kind: "CustomTable", name: "TeamDoc" },
        }),
      ],
    }),
    "custom-tables/TeamDoc/TeamDoc.meta.json": customTable("TeamDoc", {
      physicalName: "team_doc",
      scope: "none",
      rowLevelSecurity: "enabled",
      columns: [
        {
          id: uuid(96),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        {
          id: uuid(97),
          name: "team",
          physicalName: "team",
          type: "UUID",
          notNull: true,
        },
      ],
      primaryKey: { name: "team_doc_pkey", columns: ["id"] },
    }),
    "roles/FolderWriter/FolderWriter.meta.json": role(
      FOLDER_WRITER_ID,
      "FolderWriter",
      "everyUser",
      {
        grants: [
          grant(objects(["Catalog", "Folder"]), ["read", "create"], "own"),
        ],
      }
    ),
  }))
    files.set(file, JSON.stringify(data))
  files.set(
    "sql/public/team-doc.sql",
    `CREATE POLICY team_doc_read ON public.team_doc FOR SELECT USING (team IN (SELECT t.v FROM ${set} AS t(v)));\n` +
      "GRANT SELECT ON TABLE public.team_doc TO simetra_command;\n"
  )
  return acceptDebt(files)
}
