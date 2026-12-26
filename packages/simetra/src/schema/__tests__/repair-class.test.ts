import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { renderDesiredState } from "simetra/schema"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  READ_POLICY,
  declaredPolicyFiles,
  policyFiles,
} from "../../compiler/__tests__/fixtures/policy-function"
import {
  dimensionFunction,
  rightsFiles,
  withRoles,
} from "../../compiler/__tests__/fixtures/rights"
import {
  SCOPE_FUNCTIONS_FILE,
  acceptDebt,
  customTable,
  metaFiles,
  organization,
  project,
  scopedProject,
  uuid,
} from "../../compiler/__tests__/helpers"
import { REPAIR_CLASS } from "../../compiler/diagnostics"
import { pinnedSettingsClause } from "../../compiler/sql/head-settings"
import { loadSqlParser } from "../../compiler/sql/parse"

/*
 * Що обіцяє кожен код класу ремонту (спека декларацій функцій §5.1): помилка
 * несе ключ, режим `repair` дає модель теки, а повний рендер цієї моделі —
 * придатний SQL. Рядок — найменша тека лише з цим кодом; код класу без рядка
 * тут червоний. Одна тека на код: інших текстів того самого коду таблиця не
 * судить.
 */

type Files = ReadonlyMap<string, string>

const SQL = "sql/public/shared.sql"
const FUNCTIONS = "sql/public/shared.functions.json"

const files = (entries: Record<string, unknown>): Files =>
  metaFiles({ "project.meta.json": project(), ...entries })

const definer = (options = "") =>
  `CREATE FUNCTION public.f() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${options} AS $$ SELECT 1 $$;\n`

const setFunction = (name: string) =>
  `CREATE FUNCTION public.${name}() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT NULL::uuid $$;\n`

const view = (call: string) =>
  `CREATE VIEW public.v WITH (security_invoker = true) AS SELECT t.id FROM ${call} AS t(id);\n`

const declared = (entry: Record<string, unknown>) => ({
  functions: [
    { id: uuid(1151001), function: { name: "f" }, callers: ["user"], ...entry },
  ],
})

const FOLDERS: Record<string, () => Files | Promise<Files>> = {
  "sql.definer-caller-unchecked": () => files({ [SQL]: definer() }),
  "sql.policy-helper-correlated": () =>
    policyFiles(
      POLICY_FUNCTION() +
        READ_POLICY("simetra_user, simetra_anon") +
        DOCS_GRANT(),
      POLICY_DEBT()
    ),
  "sql.closed-function-call": () =>
    acceptDebt(
      policyFiles(
        POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + view("sets.f()")
      )
    ),
  "sql.scope-set-direct-call": () =>
    acceptDebt(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        [SCOPE_FUNCTIONS_FILE]:
          setFunction("org_ids") + setFunction("user_ids"),
        [SQL]: view("public.org_ids()"),
      })
    ),
  "sql.dimension-values-direct-call": () => {
    const folder = rightsFiles(dimensionFunction() as never)
    folder.set(SQL, setFunction("region_ids") + view("public.region_ids()"))
    return acceptDebt(folder)
  },
  "sql.head-settings": () =>
    policyFiles(
      POLICY_FUNCTION({
        shell: "STABLE SECURITY DEFINER SET search_path = ''",
      }) +
        READ_POLICY() +
        DOCS_GRANT(),
      POLICY_DEBT()
    ),
  "sql.declaration-check-missing": () =>
    files({ [SQL]: definer(), [FUNCTIONS]: declared({}) }),
  "sql.declaration-check-not-applied": () => {
    const folder = withRoles()
    folder.set(
      SQL,
      "CREATE FUNCTION public.f(p_row uuid) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$ BEGIN PERFORM 1; END $$;\n"
    )
    folder.set(
      FUNCTIONS,
      JSON.stringify(
        declared({
          check: {
            action: "read",
            object: { kind: "Document", name: "Task" },
            row: "p_row",
          },
        })
      )
    )
    return folder
  },
  "sql.declaration-platform-form": () => declaredPolicyFiles({ f: [] }),
  "sql.default-privileges-execute": () =>
    acceptDebt(
      files({
        [SQL]:
          "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO simetra_user;\n",
      })
    ),
  "sql.function-body-session-builtin": () =>
    acceptDebt(
      files({
        [SQL]:
          "CREATE FUNCTION public.f() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN PERFORM pg_advisory_lock(1); END $$;\n",
      })
    ),
  "customTable.rls-off-reachable": () =>
    acceptDebt(
      files({
        "custom-tables/Notes/Notes.meta.json": customTable("Notes"),
        [SQL]: "GRANT SELECT ON TABLE public.notes TO simetra_user;\n",
      })
    ),
  "customTable.index-derived-column": () =>
    files({
      "custom-tables/Notes/Notes.meta.json": customTable("Notes", {
        columns: [
          {
            id: uuid(1151002),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          {
            id: uuid(1151003),
            name: "note",
            physicalName: "note",
            type: "Text",
          },
        ],
        search: { fields: ["note"], mode: "startsWith" },
        indexes: [
          { name: "notes_by_search", keys: [{ column: "noteSearch" }] },
        ],
      }),
    }),
}

describe("the repair class", () => {
  it("every code has a folder", () => {
    expect(Object.keys(FOLDERS).sort()).toEqual([...REPAIR_CLASS].sort())
  })

  it.each(Object.entries(FOLDERS))(
    "%s: a key, a model and SQL that parses",
    async (code, folder) => {
      const result = await compile(await folder(), { repair: true })
      expect(result.ok).toBe(false)
      expect(
        result.diagnostics
          .filter((d) => d.severity === "error")
          .map(({ code, params }) => ({ code, params }))
      ).toEqual([
        {
          code,
          params: expect.objectContaining({
            schema: expect.any(String),
            name: expect.stringMatching(/./),
          }),
        },
      ])
      expect(result.model).toBeDefined()
      const parse = await loadSqlParser()
      expect(parse(renderDesiredState(result.model!).sql)).toMatchObject({
        ok: true,
      })
    }
  )
})
