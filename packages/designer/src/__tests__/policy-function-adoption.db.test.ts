import { compile } from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import { expect, it } from "vitest"
import { POLICY_SHELL } from "../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import { readMetadataDir } from "../io/metadata-dir"
import type { DiffData } from "../tools/database-tools"
import type { ToolResult } from "../tools/types"
import {
  call,
  ENV,
  expectOnlyPlatformInstall,
  freshProject,
  inTarget,
  introspectInput,
  options,
  useDatabaseToolsCleanup,
} from "./database-tools.support"
import { agentBoundary } from "./support/agent-boundary"
import { withGroupRole } from "./support/db"

/**
 * Прийом бази з функцією політики (спека декларацій функцій §5.5, §5.8): база,
 * де функція вже в закритій схемі, приймається чисто, а решта записує теку з
 * помилками ремонту. Рівень бази — бо джерело фактів — живий ACL: `EXECUTE`
 * ролей `TO` і `USAGE` схеми читає `introspect`.
 */
useDatabaseToolsCleanup()

const USER = PROVIDER_API_ROLES.user
const SCHEMAS = ["app", "sets"]
/** Без «Користувачів»: актор — claim сесії, а не `simetra.current_user_id()`. */
const ACTOR =
  "(SELECT ((current_setting('request.jwt.claims', true))::jsonb ->> 'sub')::uuid)"

/** Прийнята база: `docs` під політикою для `roles` над функцією `sets.f`. */
const base = (roles: string) => `
  CREATE SCHEMA app;
  CREATE SCHEMA sets;
  CREATE TABLE app.docs (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
  ALTER TABLE app.docs ENABLE ROW LEVEL SECURITY;
  CREATE FUNCTION sets.f() RETURNS SETOF uuid LANGUAGE sql ${POLICY_SHELL}
    AS $$ SELECT d.id FROM app.docs d WHERE d.owner_id = ${ACTOR} $$;
  REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION sets.f() TO ${roles};
  CREATE POLICY docs_read ON app.docs FOR SELECT TO ${roles}
    USING (id IN (SELECT sets.f()));
  GRANT USAGE ON SCHEMA app TO ${roles};
  GRANT SELECT ON app.docs TO ${roles};
`

/** Помилки: код, функція, причина, що відкриває схему чи хто кличе. */
const errorsOf = (diagnostics: ToolResult["diagnostics"]) =>
  diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [
      d.code,
      d.params?.function,
      ...(d.params?.reason === undefined
        ? [d.params?.unit]
        : [d.params.reason, d.params.detail]),
    ])

const OPEN = (detail: string) => [
  "sql.policy-helper-correlated",
  "sets.f",
  "openSchema",
  detail,
]

it.each<{
  name: string
  external?: true
  extra?: (ext: string) => string
  expected: (ext: string) => unknown[][]
}>([
  { name: "a closed schema", expected: () => [] },
  {
    name: "a closed schema and an external role in TO",
    external: true,
    expected: () => [],
  },
  {
    name: "USAGE on the schema for the query role",
    extra: () => `GRANT USAGE ON SCHEMA sets TO ${USER};`,
    expected: () => [OPEN(`grant:grant:schema:sets:${USER}:usage`)],
  },
  {
    // Гранти ролям `TO` і відмовленої функції виведе генератор, тож `EXECUTE`
    // зовнішньої ролі прийому не зупиняє й у теку не йде
    name: "an external role in TO with USAGE on the schema",
    external: true,
    extra: (ext) => `GRANT USAGE ON SCHEMA sets TO "${ext}";`,
    expected: (ext) => [OPEN(`grant:grant:schema:sets:${ext}:usage`)],
  },
  {
    name: "a view over the policy function",
    extra: () => "CREATE VIEW app.mine AS SELECT f AS id FROM sets.f() f;",
    expected: () => [["sql.closed-function-call", "sets.f", "view:app.mine"]],
  },
])(
  "introspect writes the folder: $name",
  async ({ external, extra, expected }) => {
    await withGroupRole("adopt_ext", {}, async (ext) => {
      const roles = external === true ? `${USER}, "${ext}"` : USER
      const sql = `${base(roles)}${extra?.(ext) ?? ""}`
      await inTarget(sql, SCHEMAS, async (url) => {
        const dir = await freshProject()
        const o = options(dir, { [ENV]: url })
        const adopted = await call(
          "introspect",
          { ...introspectInput, schemas: SCHEMAS },
          o
        )
        expect(errorsOf(adopted.diagnostics)).toEqual(expected(ext))
        expect(adopted.written).toBe(true)
        const files = await readMetadataDir(dir)
        // `EXECUTE` ролям `TO` — похідний: дослівний грант став би
        // `sql.generated-grant`, щойно автор виправить форму
        expect(
          [...files].filter(([, text]) =>
            /GRANT EXECUTE ON FUNCTION/i.test(text)
          )
        ).toEqual([])
        const { diagnostics } = await compile(files)
        expect(errorsOf(diagnostics)).toEqual(expected(ext))
        // Чиста тека описує базу як є: у звірці — лише установка платформи й
        // межа агента на таблиці з RLS
        if (expected(ext).length === 0) {
          const diff = await call("diff", {}, o)
          await expectOnlyPlatformInstall(diff.data as DiffData, dir, [
            agentBoundary("app", "docs"),
          ])
        }
      })
    })
  },
  120_000
)
