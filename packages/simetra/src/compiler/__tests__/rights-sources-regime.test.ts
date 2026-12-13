import { describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  promoteInput,
  promoteObject,
  type CompiledModel,
  type PromoteInput,
} from "simetra/compiler"
import {
  COMMENT_FILE,
  GLOBAL_ROLES_FILE,
  GLOBAL_ROLES_ID,
  ORG_ASSIGNMENTS_FILE,
  ORG_ROLES_FILE,
  PROJECT_FILE,
  ROLE_FILE,
  TASK_FILE,
  TASK_REPORT_FILE,
  adoptedSourcesDomain,
  globalGrantsSource,
  grantsSource,
  systemCatalog,
  without,
  type Layer,
} from "./fixtures/rights"
import { uuid } from "./helpers"

/**
 * Досяжність зміни режиму (#722, Р-ПМ1b-6): прийняте джерело, яке судиться
 * при читанні, стає каталогом над тими самими рядками, який судить правило
 * запису. Промоцію план приймає лише із записом, чия `base` — хеш
 * застосованої моделі (`plan.promotion-base`, `promotion-transition.test.ts`),
 * тож запис дає лише `promote` над моделлю, яку застосовано.
 */

const ref = (kind: string, name: string) => ({ kind, name })

const membershipMapping = (): PromoteInput =>
  promoteInput.parse({
    target: { name: "Membership" },
    into: {
      kind: "Catalog",
      name: "Membership",
      data: { numbering: false, membership: { user: "user" } },
    },
    columns: {
      id: { to: "standard", name: "ref" },
      orgId: { to: "scope" },
      userId: {
        to: "attribute",
        element: { name: "user", type: "Ref", ref: ref("Catalog", "Users") },
      },
      isActive: {
        to: "attribute",
        element: { name: "isActive", type: "Boolean" },
      },
    },
    conversions: { "Membership#uniques/0": "removed" },
  })

// Ключ ролі джерела — текст, а архетип каталогу — uuid ролі: колонки джерела
// лишаються реквізитами, стандартні заповнює `fill`.
const globalMapping = (): PromoteInput =>
  promoteInput.parse({
    target: { name: "GlobalGrant" },
    into: {
      kind: "Catalog",
      name: "GlobalRoleAssignments",
      data: { numbering: false, role: "roleAssignments" },
    },
    columns: {
      id: { to: "standard", name: "ref" },
      memberId: {
        to: "attribute",
        element: { name: "memberId", type: "UUID" },
      },
      roleKey: { to: "attribute", element: { name: "roleKey", type: "Text" } },
    },
    fill: [
      {
        target: { to: "standard", name: "subject" },
        expression: `COALESCE(member_id, '${uuid(6999)}'::uuid)`,
      },
      {
        target: { to: "standard", name: "archetype" },
        expression: `CASE role_key WHEN 'support' THEN '${uuid(6213)}'::uuid END`,
      },
    ],
  })

/**
 * Проміжна модель без джерела дуги, що компілюється чисто: для членства вид
 * `org` лишається без членства, тож ролі рівня `org` і власність через
 * учасника прибрано; для глобальних призначень прибрано роль `Support`
 * джерела, а «Ролі» глобального рівня оголошено.
 */
const ARCS: {
  arc: string
  mapping: () => PromoteInput
  /** Відмова `promote` над моделлю з джерелом. */
  refusal: [code: string, pointer: string]
  intermediate: Layer[]
  /** Таблиця джерела, що стає каталогом. */
  table: string
  /** Таблиця каталогу цільового режиму в моделі після промоції. */
  caught: (model: CompiledModel) => string | undefined
}[] = [
  {
    arc: "membership",
    mapping: membershipMapping,
    refusal: [
      "promote.retired-referenced",
      "/membershipSources/0/columns/scope",
    ],
    intermediate: [
      {
        [PROJECT_FILE]: {
          membershipSources: [],
          assignmentSources: [
            globalGrantsSource({ table: ref("CustomTable", "GlobalGrant") }),
          ],
        },
      },
      without(
        ROLE_FILE("OrgAdmin"),
        ROLE_FILE("OrgMember"),
        ROLE_FILE("ProjectLead"),
        ORG_ROLES_FILE,
        ORG_ASSIGNMENTS_FILE
      ),
      {
        [TASK_FILE]: { ownership: undefined },
        [COMMENT_FILE]: { ownership: undefined },
        [TASK_REPORT_FILE]: { ownership: undefined },
      },
    ],
    table: "membership",
    caught: (model) => model.contracts.membership[0]?.table.name,
  },
  {
    arc: "global assignments",
    mapping: globalMapping,
    refusal: ["rights.source-table", "/assignmentSources/1/table"],
    intermediate: [
      { [PROJECT_FILE]: { assignmentSources: [grantsSource()] } },
      without(ROLE_FILE("Support")),
      {
        [GLOBAL_ROLES_FILE]: systemCatalog(
          GLOBAL_ROLES_ID,
          "GlobalRoles",
          "global_roles",
          "rightsRoles",
          "none"
        ),
      },
    ],
    table: "global_grant",
    caught: (model) =>
      model.contracts.rightsCatalogs.find((c) => c.level.level === "global")
        ?.assignments.table.name,
  },
]

function promote(files: ReadonlyMap<string, string>, mapping: PromoteInput) {
  let n = 950_000
  return promoteObject(files, mapping, {
    schemaPath: (file, schemaFile) => `schemas-of/${file}/${schemaFile}`,
    newId: () => uuid(++n),
  })
}

async function clean(files: ReadonlyMap<string, string>) {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const cleanHash = async (files: ReadonlyMap<string, string>) =>
  (await clean(files)).hash

describe.each(ARCS)(
  "regime change of the $arc source",
  ({ mapping, refusal, intermediate, table, caught }) => {
    it("is refused in one model change: promote over the model with the source writes nothing", async () => {
      const files = adoptedSourcesDomain()
      await cleanHash(files)
      const result = await promote(files, mapping())
      expect(result.ok).toBe(false)
      expect(result.record).toBeUndefined()
      expect(
        result.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.pointer])
      ).toContainEqual(refusal)
    })

    it("is reachable in two applies: the source is dropped first, then its table is promoted", async () => {
      const applied = await cleanHash(adoptedSourcesDomain())
      const files = adoptedSourcesDomain(...intermediate)
      const base = await cleanHash(files)
      const result = await promote(files, mapping())
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      expect(result.ok).toBe(true)
      // Запис прив'язано до проміжної моделі: другим застосуванням, після
      // того як застосовано модель без джерела.
      expect(result.record!.base).toBe(base)
      expect(result.record!.base).not.toBe(applied)
      expect(result.record!.tables.map((t) => t.from)).toEqual([table])
      // Каталог цільового режиму — над таблицею колишнього джерела (промоція
      // могла її перейменувати).
      expect(caught(await clean(applyChanges(files, result.changes)))).toBe(
        result.record!.tables[0]!.to
      )
    })
  }
)
