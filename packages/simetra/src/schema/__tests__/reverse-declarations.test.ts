import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  compile,
  formPolicies,
  loadSqlParser,
  readSqlUnits,
  type Diagnostic,
  type SchemaPathResolver,
  type SqlParser,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_OWNER_ROLES,
  catalogFromSnapshot,
  type CatalogModel,
  type CatalogUnit,
} from "simetra/model"
import {
  reverseGenerate,
  type ExecuteFacts,
  type FunctionExecuteFact,
  type ReverseResult,
} from "simetra/schema"
import {
  SCOPE_FUNCTIONS_FILE,
  catalog,
  metaFiles,
  project,
  uuid,
} from "../../compiler/__tests__/helpers"

import {
  dimensionFunction,
  teamScopeKind,
  withRoles,
} from "../../compiler/__tests__/fixtures/rights"
import { pinnedSettingsClause } from "../../compiler/sql/head-settings"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  POLICY_SHELL,
  READ_POLICY,
  policyFiles,
} from "../../compiler/__tests__/fixtures/policy-function"

// Скільки разів зворотна генерація рахує стадію SQL чернетки заради функцій
// політик: обгортка кличе справжній розпізнавач
const policyRuns = vi.hoisted(() => ({ count: 0 }))
vi.mock("simetra/compiler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("simetra/compiler")>()
  return {
    ...actual,
    formPolicies: (files: ReadonlyMap<string, string>) => {
      policyRuns.count += 1
      return actual.formPolicies(files)
    },
  }
})

/**
 * Декларації definer-функцій у зворотній генерації (спека декларацій функцій
 * §5.5): факти `EXECUTE` з каталогу бази, `check` із запобіжника, без
 * дослівних грантів задекларованої функції.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const schemaPath: SchemaPathResolver = (file, schemaFile) =>
  `schemas-of/${file}/${schemaFile}`

const ACTION_ID = "0a1b2c3d-0000-4000-8000-000000000001"

/** Тека з об'єктом `Task` (мітка `task`, скоуп `org`) і словником дій. */
const FOLDER = () => withRoles()

function projectOf(files: ReadonlyMap<string, string>) {
  const data = JSON.parse(files.get("project.meta.json")!) as {
    name: string
    defaultSchema?: string
    naming?: { attributeCase?: "camelCase" | "snake_case" }
  }
  return {
    name: data.name,
    defaultSchema: data.defaultSchema ?? "public",
    attributeCase: data.naming?.attributeCase ?? "camelCase",
  }
}

function counter(start = 700_000): () => string {
  let n = start
  return () => uuid(++n)
}

function options(
  existing: ReadonlyMap<string, string>,
  executeFacts: ExecuteFacts | undefined,
  idStart?: number
) {
  return {
    project: projectOf(existing),
    existing,
    newId: counter(idStart),
    schemaPath,
    parse,
    ...(executeFacts === undefined ? {} : { executeFacts }),
  }
}

function units(sql: string): CatalogUnit[] {
  const read = readSqlUnits(
    [{ file: "x.sql", text: sql, schema: "" }],
    parse,
    []
  )
  expect(read.diagnostics).toEqual([])
  return read.units.map((u) => ({
    class: u.class,
    identity: u.identity,
    schema: u.schema,
    name: u.name,
    sql: u.sql,
    ...(u.class === "function" ? { volatility: "stable" as const } : {}),
  }))
}

const model = (sql: string): CatalogModel => ({
  tables: [],
  enumTypes: [],
  units: units(sql),
})

/** Ролі профілю, які є в базі, і власник провайдера. */
function profile() {
  const api = PROVIDER_API_ROLES
  return {
    owner: PROVIDER_OWNER_ROLES,
    user: api.user,
    anonymous: api.anonymous,
    command: PLATFORM_ROLES.command,
    roles: [api.user, api.anonymous, PLATFORM_ROLES.command],
  }
}

interface FactOptions {
  /** Отримувачі в ACL (ім'я ролі чи `PUBLIC`); власник є завжди. */
  grants?: string[]
  /** Ролі профілю з дієвим `EXECUTE`; типово — ті, що названі в `grants`. */
  executes?: string[]
  /** Ролі профілю без `USAGE` на схему. */
  noUsage?: string[]
  grantor?: string
  grantable?: boolean
  identityArguments?: string
  schema?: string
}

function fact(name: string, o: FactOptions = {}): FunctionExecuteFact {
  const p = profile()
  const grants = o.grants ?? []
  const via = (role: string) =>
    grants.includes("PUBLIC") || grants.includes(role)
  const executes = o.executes ?? p.roles.filter(via)
  return {
    schema: o.schema ?? "public",
    name,
    identityArguments: o.identityArguments ?? "",
    owner: p.owner,
    acl: [
      { grantee: p.owner, grantor: p.owner, grantable: false },
      ...grants.map((grantee) => ({
        grantee,
        grantor: o.grantor ?? p.owner,
        grantable: o.grantable ?? false,
      })),
    ],
    executeByRole: Object.fromEntries(
      p.roles.map((r) => [r, executes.includes(r)])
    ),
    schemaUsageByRole: Object.fromEntries(
      p.roles.map((r) => [r, !(o.noUsage ?? []).includes(r)])
    ),
  }
}

const facts = (...functions: FunctionExecuteFact[]): ExecuteFacts => ({
  missingRoles: [],
  functions,
  crossCheckFailures: [],
  catalogChanged: false,
})

const ROW = "p_id"

/** definer-RPC у закритій оболонці з вмістом `body` між `BEGIN` і `END`. */
const rpc = (name: string, body: string, args = "p_id uuid") =>
  `CREATE FUNCTION public.${name}(${args}) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$ BEGIN ${body} END $$;`

const guarded = (name: string, call = `'read', 'task', ${ROW}`) =>
  rpc(name, `PERFORM simetra.rights_require(${call});`)

const errorsOf = (result: ReverseResult) =>
  result.diagnostics.filter((d) => d.severity === "error")
const codes = (list: readonly Diagnostic[]) => list.map((d) => d.code)
const declarationsOf = (result: ReverseResult, path: string) => {
  const text = result.files.get(path)
  expect(text, path).toBeDefined()
  return (JSON.parse(text!) as { functions: Record<string, unknown>[] })
    .functions
}
const RPC_FUNCTIONS = "sql/public/rpc__uuid.functions.json"
const warning = (result: ReverseResult, code: string) =>
  result.diagnostics.filter((d) => d.code === code)

describe("declarations of definer functions", () => {
  it("PUBLIC gives the roles with a session, drops the role without one with a warning", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), facts(fact("rpc", { grants: ["PUBLIC"] })))
    )
    expect(errorsOf(result).filter((d) => d.severity === "error")).toEqual([])
    const [entry] = declarationsOf(result, RPC_FUNCTIONS)
    // Роль без сесії викликачем не стає
    expect(entry!.callers).toEqual(["user", "command"])
    expect(
      warning(result, "introspect.execute-narrowed").map((d) => d.params)
    ).toEqual([
      {
        function: "public.rpc",
        role: "simetra_anon",
        reason: "anonymous",
      },
    ])
  })

  // Каталог не друкує типову VOLATILE, а закрита оболонка вимагає її явно:
  // без дописаного слова definer-функція лишалася без декларації мовчки.
  // Мутація: не дописувати слово в текст, який судить `declarations`.
  it("a definer with the catalog default VOLATILE gets a declaration and a closed shell", async () => {
    const text = `CREATE FUNCTION public.rpc(p_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN NULL; END $$;`
    const catalogModel = model(text)
    catalogModel.units = catalogModel.units.map((u) => ({
      ...u,
      sql: text,
      ...(u.class === "function" ? { volatility: "volatile" as const } : {}),
    }))
    const result = await reverseGenerate(
      catalogModel,
      options(FOLDER(), facts(fact("rpc", { grants: ["PUBLIC"] })))
    )
    const [entry] = declarationsOf(result, RPC_FUNCTIONS)
    expect(entry!.callers).toEqual(["user", "command"])
    // Файл функції несе то саме явне слово, тож тека компілюється з закритою оболонкою
    expect(result.files.get("sql/public/rpc__uuid.sql")).toContain("VOLATILE")
  })

  it("only the owner can execute: no declaration", async () => {
    const result = await reverseGenerate(
      model(
        `${rpc("rpc", "NULL;")}\nREVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC, simetra_user, simetra_anon;`
      ),
      options(FOLDER(), facts(fact("rpc")))
    )
    expect(
      [...result.files.keys()].filter((p) => p.endsWith(".functions.json"))
    ).toEqual([])
    expect(errorsOf(result)).toEqual([])
  })

  it("EXECUTE only for the anonymous role without a guard: a declaration without callers, the grant is revoked", async () => {
    const anonymous = "simetra_anon"
    const result = await reverseGenerate(
      model(
        [
          rpc("rpc", "NULL;"),
          "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
          `GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO ${anonymous};`,
        ].join("\n")
      ),
      options(FOLDER(), facts(fact("rpc", { grants: [anonymous] })))
    )
    expect(errorsOf(result)).toEqual([])
    expect(
      warning(result, "introspect.execute-narrowed").map((d) => d.params)
    ).toEqual([
      { function: "public.rpc", role: anonymous, reason: "anonymous" },
    ])
    const [entry] = declarationsOf(result, RPC_FUNCTIONS)
    expect(entry).toMatchObject({ callers: [] })
    expect(entry).not.toHaveProperty("check")
    // Дослівного гранту немає ніде: його відтворює генератор
    expect(
      [...result.files.keys()].filter((p) => p.includes("grant__"))
    ).toEqual([])
    const compiled = await compile(result.files)
    const execute = compiled
      .model!.sqlUnits.filter((u) => u.generator === "functionExecute")
      .map((u) => u.sql)
    expect(execute).toContain(
      `REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM ${anonymous};`
    )
    expect(execute).toContain(
      "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;"
    )
    expect(execute.filter((sql) => sql.startsWith("GRANT"))).toEqual([])
  })

  // Типові привілеї провайдера дають `EXECUTE` у ACL без одиниці гранту:
  // звуження те саме, що з одиницею (попередній тест).
  // Мутація: порівнювати лише одиниці грантів
  it("EXECUTE of simetra_anon from default privileges, without a grant unit: the same introspect.execute-narrowed", async () => {
    const result = await reverseGenerate(
      model(
        `${guarded("rpc")}\nGRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user;`
      ),
      options(
        FOLDER(),
        facts(fact("rpc", { grants: ["simetra_user", "simetra_anon"] }))
      )
    )
    expect(declarationsOf(result, RPC_FUNCTIONS)[0]!.callers).toEqual(["user"])
    expect(
      warning(result, "introspect.execute-narrowed").map((d) => d.params)
    ).toEqual([
      { function: "public.rpc", role: "simetra_anon", reason: "anonymous" },
    ])
  })

  it("only the user role: callers [user], the id is generated", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    const [entry] = declarationsOf(result, RPC_FUNCTIONS)
    expect(entry).toMatchObject({
      function: { schema: "public", name: "rpc" },
      callers: ["user"],
    })
    expect(entry!.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(codes(errorsOf(result))).toEqual([])
  })

  it("EXECUTE without USAGE on the schema does not make a caller", async () => {
    // Компілятор додав би `USAGE` разом з виведеним грантом і розширив доступ
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["simetra_user", "simetra_command"],
            noUsage: ["simetra_user"],
          })
        )
      )
    )
    expect(declarationsOf(result, RPC_FUNCTIONS)[0]!.callers).toEqual([
      "command",
    ])
  })

  it("the grants of a declared function are not written, the compile has no generated-grant", async () => {
    const result = await reverseGenerate(
      model(
        [
          guarded("rpc"),
          "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
          "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user;",
          "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_command;",
        ].join("\n")
      ),
      options(
        FOLDER(),
        facts(fact("rpc", { grants: ["simetra_user", "simetra_command"] }))
      )
    )
    expect(
      [...result.files.keys()].filter((p) => p.includes("grant__"))
    ).toEqual([])
    expect(codes(result.diagnostics)).not.toContain("sql.generated-grant")
    expect(errorsOf(result)).toEqual([])
  })

  it("a grant of a function that is not declared stays verbatim", async () => {
    // Оболонка без `SET search_path`: декларації немає, гранти лишаються, а
    // компіляція називає недекларовану definer-функцію (клас ремонту)
    const open = rpc("rpc", "NULL;").replace(" SET search_path = ''", "")
    const result = await reverseGenerate(
      model(
        `${open}\nGRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user;`
      ),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(
      [...result.files.keys()].filter((p) => p.endsWith(".functions.json"))
    ).toEqual([])
    expect([...result.files.keys()].some((p) => p.includes("grant__"))).toBe(
      true
    )
    expect(codes(errorsOf(result))).toEqual(["sql.definer-caller-unchecked"])
    expect(result.changes.length).toBeGreaterThan(0)
  })

  it("an overloaded definer function is not declared, its grants stay", async () => {
    const result = await reverseGenerate(
      model(
        [
          rpc("rpc", "NULL;"),
          rpc("rpc", "NULL;", "p_id uuid, p_other uuid"),
          "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user;",
        ].join("\n")
      ),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["simetra_user"],
            identityArguments: "p_id uuid",
          }),
          fact("rpc", { identityArguments: "p_id uuid, p_other uuid" })
        )
      )
    )
    expect(
      [...result.files.keys()].filter((p) => p.endsWith(".functions.json"))
    ).toEqual([])
    expect(codes(errorsOf(result))).toContain("sql.definer-caller-unchecked")
  })
})

describe("the check of a declaration", () => {
  const ROW_OK = (result: ReverseResult) =>
    declarationsOf(result, RPC_FUNCTIONS)[0]!

  it("a guard on a row gives check.row, the compile proves it", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toEqual({
      action: "read",
      object: { kind: "Document", name: "Task" },
      row: ROW,
    })
    expect(
      codes(result.diagnostics).filter((c) => c.startsWith("sql.declaration"))
    ).toEqual([])
    expect(warning(result, "introspect.definer-check-unknown")).toEqual([])
  })

  it("a scope guard gives check.scope", async () => {
    const result = await reverseGenerate(
      model(
        rpc(
          "rpc",
          `PERFORM simetra.rights_require_scope('create', 'task', ${ROW});`
        )
      ),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toEqual({
      action: "create",
      object: { kind: "Document", name: "Task" },
      scope: ROW,
    })
    expect(
      codes(result.diagnostics).filter((c) => c.startsWith("sql.declaration"))
    ).toEqual([])
  })

  it("a body without a guard: no check, a warning, the compile asks for it", async () => {
    const result = await reverseGenerate(
      model(rpc("rpc", "NULL;")),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toBeUndefined()
    expect(
      warning(result, "introspect.definer-check-unknown").map((d) => d.params)
    ).toEqual([
      {
        function: "public.rpc",
        reason: "no call guard of the proven form as the first statement",
      },
    ])
    expect(codes(errorsOf(result))).toEqual(["sql.declaration-check-missing"])
  })

  it("a kind label that is no object of the folder: no check, the reason names the label", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc", `'read', 'ghost', ${ROW}`)),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toBeUndefined()
    expect(
      warning(result, "introspect.definer-check-unknown").map(
        (d) => d.params?.reason
      )
    ).toEqual(["kind label ghost is not an object of the folder"])
  })

  it("an action that is no action of the object: no check", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc", `'${ACTION_ID}', 'task', ${ROW}`)),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toBeUndefined()
    expect(
      warning(result, "introspect.definer-check-unknown").map(
        (d) => d.params?.reason
      )
    ).toEqual([`action ${ACTION_ID} is not an action of Document Task`])
  })

  it("a check the contract refuses stays the named refusal, nothing is written", async () => {
    // `Task` має носіїв, тож `check` без цілі — `sql.declaration-check-form`
    // (поза класом ремонту): помилка названа, а не підмінена іншою
    const result = await reverseGenerate(
      model(guarded("rpc", `'read', 'task', NULL`)),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "sql.declaration-check-form")
        .map((d) => d.params?.reason)
    ).toEqual(["targetRequired"])
    expect(codes(errorsOf(result))).not.toContain("sql.platform-function-call")
    expect(result.changes).toEqual([])
  })

  it("another unit that calls the definer function does not cost it the check", async () => {
    // Мітки видів беруться з метаданих, а не з компіляції SQL теки
    const result = await reverseGenerate(
      model(
        [
          guarded("rpc"),
          "CREATE FUNCTION public.caller() RETURNS void LANGUAGE sql VOLATILE SET search_path = '' AS $$ SELECT public.rpc(gen_random_uuid()) $$;",
        ].join("\n")
      ),
      options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
    )
    expect(ROW_OK(result).check).toMatchObject({ action: "read", row: ROW })
    expect(warning(result, "introspect.definer-check-unknown")).toEqual([])
  })

  it("only the owner with a guard in the body: a declaration without callers and with the check", async () => {
    const result = await reverseGenerate(
      model(
        `${guarded("rpc")}\nREVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC, simetra_user, simetra_anon;`
      ),
      options(FOLDER(), facts(fact("rpc")))
    )
    expect(ROW_OK(result)).toMatchObject({
      callers: [],
      check: { action: "read", row: ROW },
    })
    // Компіляція дає рівно стан бази: жодного гранту, виняток `sql.platform-function-call` діє
    expect(errorsOf(result)).toEqual([])
    expect(
      [...result.files.keys()].filter((p) => p.includes("grant__"))
    ).toEqual([])
  })

  it("an unresolved guard of a function without callers is named too", async () => {
    // Роль користувача не потрібна: запобіжник у тілі без `check` компіляція
    // відмовила б, тож причину називаємо завжди
    const result = await reverseGenerate(
      model(guarded("rpc", `'read', 'ghost', ${ROW}`)),
      options(FOLDER(), facts(fact("rpc")))
    )
    expect(
      warning(result, "introspect.definer-check-unknown").map((d) =>
        String(d.params?.reason)
      )
    ).toEqual(["kind label ghost is not an object of the folder"])
  })

  it.each([
    {
      name: "open shell",
      sql: guarded("rpc").replace(" SET search_path = ''", ""),
      reason: /the shell is not closed/,
    },
    {
      name: "a procedure",
      sql: "CREATE PROCEDURE public.rpc(p_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN PERFORM simetra.rights_require('read', 'task', p_id); END $$;",
      reason: /a procedure cannot be declared/,
    },
    {
      name: "an overload",
      sql: `${guarded("rpc")}\n${rpc("rpc", "NULL;", "p_id uuid, p_x uuid")}`,
      reason: /overloaded/,
    },
  ])(
    "a guard in a function that cannot be declared ($name) is refused with the reason",
    async (c) => {
      const result = await reverseGenerate(
        model(c.sql),
        options(
          FOLDER(),
          facts(
            fact("rpc", {
              grants: ["simetra_user"],
              identityArguments: "p_id uuid",
            }),
            ...(c.name === "an overload"
              ? [fact("rpc", { identityArguments: "p_id uuid, p_x uuid" })]
              : [])
          )
        )
      )
      expect(
        warning(result, "introspect.definer-check-unknown").map((d) =>
          String(d.params?.reason)
        )
      ).toEqual([expect.stringMatching(c.reason)])
      expect(codes(errorsOf(result))).toContain("sql.platform-function-call")
    }
  )

  it("no arguments and SETOF uuid: a platform form candidate", async () => {
    const result = await reverseGenerate(
      model(
        `CREATE FUNCTION public.org_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT gen_random_uuid() $$;`
      ),
      options(FOLDER(), facts(fact("org_ids", { grants: ["simetra_user"] })))
    )
    expect(
      warning(result, "introspect.definer-platform-form-candidate").map(
        (d) => d.params
      )
    ).toEqual([{ function: "public.org_ids" }])
  })
})

describe("the ACL of a definer function", () => {
  const cases: {
    name: string
    fact: FactOptions
    role: string
    reason: RegExp
  }[] = [
    {
      name: "the signal consumer role",
      fact: { grants: [PLATFORM_ROLES.signalConsumer] },
      role: PLATFORM_ROLES.signalConsumer,
      reason: /default privileges of the schema/,
    },
    {
      name: "a grant option of a profile role",
      fact: { grants: ["simetra_user"], grantable: true },
      role: "simetra_user",
      reason: /grant option/,
    },
    {
      name: "another grantor",
      fact: { grants: ["simetra_user"], grantor: "somebody" },
      role: "simetra_user",
      reason: /granted by somebody/,
    },
  ]
  it.each(cases)(
    "$name is an error, nothing is written, declared or not",
    async (c) => {
      for (const sql of [
        guarded("rpc"),
        // Поза закритою оболонкою декларації немає, але грант не мовчить
        rpc("rpc", "NULL;").replace(" SET search_path = ''", ""),
      ]) {
        const result = await reverseGenerate(
          model(sql),
          options(FOLDER(), facts(fact("rpc", c.fact)))
        )
        const found = result.diagnostics.filter(
          (d) => d.code === "introspect.definer-foreign-grant"
        )
        expect(found.map((d) => d.params?.role)).toEqual([c.role])
        expect(String(found[0]!.params?.reason)).toMatch(c.reason)
        expect(result.changes).toEqual([])
      }
    }
  )
})

// ADR-0160: грант зовнішній ролі — дослівне оголошення. Функція без декларації
// його несе, задекларована — лише з викликачем `user` і `check`; губитися з
// рештою грантів задекларованої функції він не сміє.
describe("EXECUTE of an external role on a declared function", () => {
  it("a function open only to it gets no declaration, the grant stays and compiles", async () => {
    const result = await reverseGenerate(
      model(
        [
          rpc("rpc", "NULL;"),
          "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
          "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO app_bridge;",
        ].join("\n")
      ),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["app_bridge"],
            identityArguments: "p_id uuid",
          })
        )
      )
    )
    expect(errorsOf(result)).toEqual([])
    expect(
      [...result.files.keys()].filter((f) => f.endsWith(".functions.json"))
    ).toEqual([])
    expect([...result.files.values()].join("\n")).toContain(
      "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO app_bridge"
    )
    expect(
      (await compile(result.files)).diagnostics.filter(
        (d) => d.severity === "error"
      )
    ).toEqual([])
  })

  // Витяг не пише оператора для привілею, рівного типовим привілеям схеми.
  it("EXECUTE without a GRANT statement is an error, not a silent loss", async () => {
    const result = await reverseGenerate(
      model(
        [
          rpc("rpc", "NULL;"),
          "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
        ].join("\n")
      ),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["app_bridge"],
            identityArguments: "p_id uuid",
          })
        )
      )
    )
    const found = result.diagnostics.filter(
      (d) => d.code === "introspect.definer-foreign-grant"
    )
    expect(found.map((d) => d.params?.role)).toEqual(["app_bridge"])
    expect(String(found[0]!.params?.reason)).toMatch(/default privileges/)
    expect(result.changes).toEqual([])
  })

  it("a guarded function without the user caller cannot carry it: introspect.definer-foreign-grant", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), facts(fact("rpc", { grants: ["app_bridge"] })))
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "introspect.definer-foreign-grant")
        .map((d) => d.params?.role)
    ).toEqual(["app_bridge"])
    expect(result.changes).toEqual([])
  })

  it("the grant survives adoption and the folder compiles without a grant error", async () => {
    const sql = [
      guarded("rpc"),
      "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
      "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user;",
      "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO app_bridge;",
    ].join("\n")
    const result = await reverseGenerate(
      model(sql),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["simetra_user", "app_bridge"],
            identityArguments: "p_id uuid",
          })
        )
      )
    )
    expect(errorsOf(result)).toEqual([])
    const granted = [...result.files.values()].filter((t) =>
      t.includes("GRANT EXECUTE ON FUNCTION public.rpc(uuid)")
    )
    expect(granted).toHaveLength(1)
    expect(granted[0]).toContain("TO app_bridge")
    expect(granted[0]).not.toContain("simetra_user")
    expect(codes((await compile(result.files)).diagnostics)).not.toContain(
      "sql.generated-grant"
    )
  })

  // Витяг пише отримувача окремим оператором, але спільний теж не має губитися.
  it("a statement shared with a role of the profile stays and the compile names it", async () => {
    const result = await reverseGenerate(
      model(
        [
          guarded("rpc"),
          "REVOKE EXECUTE ON FUNCTION public.rpc(uuid) FROM PUBLIC;",
          "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_user, app_bridge;",
        ].join("\n")
      ),
      options(
        FOLDER(),
        facts(
          fact("rpc", {
            grants: ["simetra_user", "app_bridge"],
            identityArguments: "p_id uuid",
          })
        )
      )
    )
    expect(codes(errorsOf(result))).toContain("sql.generated-grant")
  })
})

describe("platform forms of the kept folder", () => {
  it("the set function of a scope kind is not declared and needs no fact", async () => {
    // Її `EXECUTE` виводять метадані: декларація на неї — `sql.declaration-platform-form`
    const result = await reverseGenerate(
      model(
        `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT gen_random_uuid() $$;`
      ),
      options(withRoles(teamScopeKind()), undefined)
    )
    expect(
      [...result.files.keys()].filter((p) => p.endsWith(".functions.json"))
    ).toEqual([])
    expect(
      codes(result.diagnostics).filter(
        (c) =>
          c.startsWith("sql.declaration") || c.startsWith("introspect.definer")
      )
    ).toEqual([])
  })

  // `EXECUTE` виводить платформа й для invoker-функції (декларація збереженої
  // теки, функція модуля виду): план відкличе типовий `PUBLIC` поза її
  // призначеннями, і правило те саме. Функція значень виміру invoker бути не
  // може (`rights.dimension-function-signature`), тож тут — декларація.
  // Мутація: відсіювати не-definer функції раніше за функції з виведеним `EXECUTE`
  it("an invoker function with a kept declaration and the default PUBLIC: introspect.execute-narrowed", async () => {
    const invoker =
      "CREATE FUNCTION public.rpc(p_id uuid) RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN NULL; END $$;"
    const existing = withRoles()
    existing.set("sql/public/rpc.sql", `${invoker}\n`)
    existing.set(
      "sql/public/rpc.functions.json",
      JSON.stringify({
        functions: [
          { id: uuid(700_900), function: { name: "rpc" }, callers: ["user"] },
        ],
      })
    )
    const result = await reverseGenerate(
      model(invoker),
      options(existing, facts(fact("rpc", { grants: ["PUBLIC"] })))
    )
    expect(
      warning(result, "introspect.execute-narrowed").map((d) => d.params)
    ).toEqual(
      ["simetra_anon", PLATFORM_ROLES.command].map((role) => ({
        function: "public.rpc",
        role,
        reason: role === "simetra_anon" ? "anonymous" : "outside-assignments",
      }))
    )
  })

  // Чужий грант на форму не губиться з пропуском декларації.
  // Мутація: форма метаданих обходить перевірку чужих грантів
  it("a grant on the set function to a role outside the profile is introspect.definer-foreign-grant", async () => {
    const result = await reverseGenerate(
      model(
        `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT gen_random_uuid() $$;`
      ),
      options(
        withRoles(teamScopeKind()),
        facts(fact("team_ids", { grants: ["app_reader"] }))
      )
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "introspect.definer-foreign-grant")
        .map((d) => d.params?.role)
    ).toEqual(["app_reader"])
  })

  // Форма метаданих фактів не вимагає, але за наявним фактом звуження
  // називає те саме правило: призначень функція множини не має.
  // Мутація: форма метаданих пропускається до звірки з фактом
  it("the live EXECUTE of the set function beyond its assignments: introspect.execute-narrowed", async () => {
    const result = await reverseGenerate(
      model(
        `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT gen_random_uuid() $$;`
      ),
      options(
        withRoles(teamScopeKind()),
        facts(fact("team_ids", { grants: ["PUBLIC"] }))
      )
    )
    expect(
      warning(result, "introspect.execute-narrowed").map((d) => d.params)
    ).toEqual(
      ["simetra_user", "simetra_anon", PLATFORM_ROLES.command].map((role) => ({
        function: "public.team_ids",
        role,
        reason: role === "simetra_anon" ? "anonymous" : "outside-assignments",
      }))
    )
  })

  const definerSet = (name: string) =>
    `CREATE FUNCTION public.${name}() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT gen_random_uuid() $$;`
  const grantTo = (name: string, roles: string) =>
    `GRANT EXECUTE ON FUNCTION public.${name}() TO ${roles};`
  /** Помилки прийому про грант на форму. */
  const grantErrors = (result: ReverseResult) =>
    codes(errorsOf(result)).filter(
      (code) =>
        code === "sql.generated-grant" || code.startsWith("introspect.definer")
    )

  // Стара база: `EXECUTE` ролей профілю на функцію, яку кличе лише платформа.
  // Мутація: гранти форми лишаються дослівними
  it.each([
    { name: "the set function", fn: "team_ids", layer: teamScopeKind() },
    {
      name: "the values function of a dimension",
      fn: "region_ids",
      layer: dimensionFunction(),
    },
  ])(
    "the old grants of the profile roles on $name are named and not written",
    async ({ fn, layer }) => {
      const roles = [
        "simetra_user",
        "simetra_anon",
        PLATFORM_ROLES.command as string,
      ]
      const base = model(
        [
          definerSet(fn),
          `REVOKE EXECUTE ON FUNCTION public.${fn}() FROM PUBLIC;`,
          ...roles.map((role) => grantTo(fn, role)),
        ].join("\n")
      )
      const executeFacts = facts(fact(fn, { grants: roles }))
      // Тека вже знає форму: без SQL функції її компіляція призначень не дає
      const kept = withRoles(layer).set(SCOPE_FUNCTIONS_FILE, definerSet(fn))
      const first = await reverseGenerate(base, options(kept, executeFacts))
      expect(errorsOf(first)).toEqual([])
      expect(first.changes).not.toEqual([])
      expect(
        warning(first, "introspect.execute-narrowed").map((d) => d.params)
      ).toEqual(
        roles.map((role) => ({
          function: `public.${fn}`,
          role,
          reason: role === "simetra_anon" ? "anonymous" : "outside-assignments",
        }))
      )
      expect(
        [...first.files.values()].filter((text) => /GRANT EXECUTE/.test(text))
      ).toEqual([])
      // Повторний прийом у щойно записану теку теж без помилок
      const again = await reverseGenerate(
        base,
        options(first.files, executeFacts)
      )
      expect(errorsOf(again)).toEqual([])
    }
  )

  const scopeGrants = [
    {
      name: "a grant to a role of the application",
      sql: grantTo("team_ids", "app_reader"),
      executeFacts: undefined,
      expected: ["sql.generated-grant"],
    },
    {
      // Один оператор на роль профілю й чужу: разом із ним зник би чужий грант
      name: "a grant to a profile role and a role of the application",
      sql: grantTo("team_ids", "simetra_user, app_reader"),
      executeFacts: facts(
        fact("team_ids", { grants: ["simetra_user", "app_reader"] })
      ),
      expected: ["sql.generated-grant"],
    },
    {
      name: "a grant with the grant option",
      sql: grantTo("team_ids", "simetra_user WITH GRANT OPTION"),
      executeFacts: facts(
        fact("team_ids", { grants: ["simetra_user"], grantable: true })
      ),
      expected: ["introspect.definer-foreign-grant"],
    },
    {
      // Без факту назвати втрату нічим, тож грант не зникає мовчки
      name: "a grant to a profile role without the facts",
      sql: grantTo("team_ids", "simetra_user"),
      executeFacts: undefined,
      expected: ["sql.generated-grant"],
    },
  ]
  it.each(scopeGrants)(
    "$name on the set function is refused, nothing is written",
    async ({ sql, executeFacts, expected }) => {
      const result = await reverseGenerate(
        model(`${definerSet("team_ids")}\n${sql}`),
        options(withRoles(teamScopeKind()), executeFacts)
      )
      expect(grantErrors(result).sort()).toEqual(expected)
      expect(result.changes).toEqual([])
    }
  )

  // Оголошений викликач без живого `EXECUTE` — розбіжність, а грант ролі
  // профілю дослівним не стає. Мутація: не звіряти invoker-функцію
  it("a declared caller of an invoker function without EXECUTE in the database is a drift", async () => {
    const invoker =
      "CREATE FUNCTION public.rpc(p_id uuid) RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN NULL; END $$;"
    const grant = "GRANT EXECUTE ON FUNCTION public.rpc(uuid) TO simetra_anon;"
    const existing = withRoles()
      .set("sql/public/rpc.sql", `${invoker}\n`)
      .set(
        "sql/public/rpc.functions.json",
        JSON.stringify({
          functions: [
            { id: uuid(700_900), function: { name: "rpc" }, callers: ["user"] },
          ],
        })
      )
    const result = await reverseGenerate(
      model(`${invoker}\n${grant}`),
      options(existing, facts(fact("rpc", { grants: ["simetra_anon"] })))
    )
    expect(
      warning(result, "introspect.definer-callers-drift").map((d) => d.params)
    ).toEqual([{ functions: "public.rpc [user] / [anonymous]" }])
    expect(result.changes).toEqual([])
  })

  it("a grant on a subscription handler is still sql.generated-grant, nothing is written", async () => {
    const touch =
      "CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"
    const existing = withRoles({
      "event-subscriptions/Touch/Touch.meta.json": {
        id: uuid(990_001),
        kind: "EventSubscription",
        name: "Touch",
        physicalName: "touch",
        sources: [{ kind: "Catalog", name: "Region" }],
        event: "beforeWrite",
        handler: { schema: "public", name: "touch" },
      },
    }).set("sql/public/touch.sql", `${touch}\n`)
    const result = await reverseGenerate(
      model(`${touch}\n${grantTo("touch", "simetra_user")}`),
      options(existing, facts(fact("touch", { grants: ["simetra_user"] })))
    )
    expect(grantErrors(result)).toEqual(["sql.generated-grant"])
    expect(result.changes).toEqual([])
  })
})

describe("a subscription handler whose name holds a dot", () => {
  it('does not hide the definer function a."b.c" behind the handler "a.b".c', async () => {
    // `a.b.c` у неоднозначному об'єднанні через крапку ділився б на `a` і `b.c`
    const touch =
      "CREATE FUNCTION \"a.b\".c() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"
    const existing = withRoles()
    for (const [path, text] of metaFiles({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
      }),
      "event-subscriptions/Touch/Touch.meta.json": {
        id: uuid(990_001),
        kind: "EventSubscription",
        name: "Touch",
        physicalName: "touch",
        sources: [{ kind: "Catalog", name: "Currency" }],
        event: "beforeWrite",
        handler: { schema: "a.b", name: "c" },
      },
    }))
      existing.set(path, text)
    existing.set("sql/a.b/c.sql", `${touch}\n`)
    const compiled = await compile(existing)
    expect(compiled.diagnostics).toEqual([])
    const result = await reverseGenerate(
      {
        tables: catalogFromSnapshot(compiled.model!.physical).tables,
        enumTypes: [],
        units: units(
          `${touch}\n${guarded("rpc").replace("public.rpc(", 'a."b.c"(')}`
        ),
      },
      options(
        existing,
        facts(fact("b.c", { schema: "a", identityArguments: "p_id uuid" }))
      )
    )
    expect(errorsOf(result)).toEqual([])
    expect(
      [...result.files.keys()].filter((p) => p.endsWith(".functions.json"))
    ).toHaveLength(1)
  })
})

describe("names that differ only in where the dot sits", () => {
  const dotted = (qualified: string) =>
    guarded("rpc").replace("public.rpc(", `${qualified}(`)

  it("a platform-role grant on the second of colliding names stays and the compile refuses it", async () => {
    const sql = [
      dotted('"public.rpc".x'),
      dotted('public."rpc.x"'),
      'GRANT EXECUTE ON FUNCTION public."rpc.x"(uuid) TO simetra_signal_consumer;',
      'GRANT EXECUTE ON FUNCTION public."rpc.x"(uuid) TO simetra_user;',
    ].join("\n")
    const result = await reverseGenerate(
      model(sql),
      options(
        FOLDER(),
        facts(
          fact("x", { schema: "public.rpc", identityArguments: "p_id uuid" }),
          fact("rpc.x", {
            identityArguments: "p_id uuid",
            grants: [PLATFORM_ROLES.signalConsumer, "simetra_user"],
          })
        )
      )
    )
    expect(
      errorsOf(result).map((d) => [d.code, String(d.params?.object)])
    ).toEqual([["sql.generated-grant", expect.stringContaining('"rpc.x"')]])
    expect(result.changes).toEqual([])
  })
})

describe("an overloaded definer function", () => {
  const both = [
    rpc("rpc", "NULL;"),
    rpc("rpc", "NULL;", "p_id uuid, p_other uuid"),
  ].join("\n")
  const first = { identityArguments: "p_id uuid" }
  const second = { identityArguments: "p_id uuid, p_other uuid" }

  it("a foreign grant on one overload is an error", async () => {
    const result = await reverseGenerate(
      model(both),
      options(
        FOLDER(),
        facts(
          fact("rpc", first),
          fact("rpc", { ...second, grants: [PLATFORM_ROLES.signalConsumer] })
        )
      )
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "introspect.definer-foreign-grant")
        .map((d) => [d.params?.function, d.params?.role])
    ).toEqual([
      ["public.rpc(p_id uuid, p_other uuid)", PLATFORM_ROLES.signalConsumer],
    ])
    expect(result.changes).toEqual([])
  })

  it("an overload without its fact is an error", async () => {
    const result = await reverseGenerate(
      model(both),
      options(FOLDER(), facts(fact("rpc", first)))
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "introspect.definer-acl-changed")
        .map((d) => d.params)
    ).toEqual([{ check: "fact", function: "public.rpc" }])
    expect(result.changes).toEqual([])
  })
})

describe("facts are required for a definer function", () => {
  it("no facts at all: an error, never 'no callers'", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), undefined)
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "introspect.definer-acl-changed")
        .map((d) => d.params)
    ).toEqual([{ check: "fact", function: "public.rpc" }])
    expect(result.changes).toEqual([])
  })

  it("facts of another function: an error", async () => {
    const result = await reverseGenerate(
      model(guarded("rpc")),
      options(FOLDER(), facts(fact("other", { grants: ["simetra_user"] })))
    )
    expect(codes(errorsOf(result))).toContain("introspect.definer-acl-changed")
    expect(result.changes).toEqual([])
  })

  it("a function that is not definer needs no fact", async () => {
    const result = await reverseGenerate(
      model(
        "CREATE FUNCTION public.plain() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 1 $$;"
      ),
      options(FOLDER(), undefined)
    )
    expect(errorsOf(result)).toEqual([])
  })
})

describe("repeated adoption", () => {
  const drifted = (result: ReverseResult) =>
    warning(result, "introspect.definer-callers-drift").map((d) => d.params)

  it.each([
    {
      name: "a caller lost in the database",
      before: ["simetra_user", "simetra_command"],
      granted: ["simetra_user"],
      lists: "[command, user] / [user]",
    },
    {
      name: "every caller lost in the database",
      before: ["simetra_user", "simetra_command"],
      granted: [],
      lists: "[command, user] / []",
    },
    {
      // Мовчазне розширення викликачів — той самий дефект з іншого боку
      name: "a caller the declaration does not name",
      before: ["simetra_user"],
      granted: ["simetra_user", "simetra_command"],
      lists: "[user] / [command, user]",
    },
  ])(
    "$name: the declaration is not rewritten, one refusal names both lists",
    async ({ before, granted, lists }) => {
      const first = await reverseGenerate(
        model(guarded("rpc")),
        options(FOLDER(), facts(fact("rpc", { grants: before })))
      )
      const second = await reverseGenerate(
        model(guarded("rpc")),
        options(first.files, facts(fact("rpc", { grants: granted })), 800_000)
      )
      expect(second.files.get(RPC_FUNCTIONS)).toBe(
        first.files.get(RPC_FUNCTIONS)
      )
      expect(drifted(second)).toEqual([{ functions: `public.rpc ${lists}` }])
      expect(second.changes).toEqual([])
    }
  )

  // Відмова одна на прогін: автор бачить усі розбіжності одразу
  it("two functions that differ give one refusal; an invoker function is judged too", async () => {
    const invoker =
      "CREATE FUNCTION public.inv() RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN NULL; END $$;"
    const existing = FOLDER()
    for (const [name, sql] of [
      ["inv", invoker],
      ["rpc", rpc("rpc", "NULL;")],
    ] as const)
      existing.set(`sql/public/${name}.sql`, `${sql}\n`).set(
        `sql/public/${name}.functions.json`,
        JSON.stringify({
          functions: [
            {
              id: uuid(name === "inv" ? 700_901 : 700_902),
              function: { name },
              callers: ["command"],
            },
          ],
        })
      )
    const result = await reverseGenerate(
      model(`${invoker}\n${rpc("rpc", "NULL;")}`),
      options(existing, facts(fact("inv"), fact("rpc")))
    )
    expect(drifted(result)).toEqual([
      {
        functions: "public.inv [command] / []; public.rpc [command] / []",
      },
    ])
    expect(result.changes).toEqual([])
  })

  // Тригерну функцію напряму не викликати: її `EXECUTE` нічого не відкриває.
  // Мутація: звіряти тригерну нарівні з рештою
  it("a trigger function is not compared with the live EXECUTE", async () => {
    const trigger =
      "CREATE FUNCTION public.trg() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"
    const existing = FOLDER()
      .set("sql/public/trg.sql", `${trigger}\n`)
      .set(
        "sql/public/trg.functions.json",
        JSON.stringify({
          functions: [
            { id: uuid(700_900), function: { name: "trg" }, callers: [] },
          ],
        })
      )
    const result = await reverseGenerate(
      model(trigger),
      options(existing, facts(fact("trg", { grants: ["PUBLIC"] })))
    )
    expect(errorsOf(result)).toEqual([])
    expect(result.files.get("sql/public/trg.functions.json")).toBe(
      existing.get("sql/public/trg.functions.json")
    )
  })

  // Мутація: прибрати запис, коли функцію задекларувати не можна
  it("a declaration that became impossible stays and the compile names it", async () => {
    const overloads = `${rpc("rpc", "NULL;")}\n${rpc("rpc", "NULL;", "p_id int")}`
    const existing = FOLDER()
      .set("sql/public/rpc__uuid.sql", `${rpc("rpc", "NULL;")}\n`)
      .set(
        RPC_FUNCTIONS,
        JSON.stringify({
          functions: [
            { id: uuid(700_900), function: { name: "rpc" }, callers: [] },
          ],
        })
      )
    const result = await reverseGenerate(
      model(overloads),
      options(
        existing,
        facts(
          fact("rpc", { identityArguments: "p_id uuid" }),
          fact("rpc", { identityArguments: "p_id integer" })
        )
      )
    )
    expect(codes(errorsOf(result))).toContain("sql.declaration-overload")
    expect(result.files.get(RPC_FUNCTIONS)).toBe(existing.get(RPC_FUNCTIONS))
    expect(result.changes).toEqual([])
  })

  it("a declarations file the schema cannot read stays and the compile names it", async () => {
    const existing = FOLDER()
      .set("sql/public/rpc__uuid.sql", `${rpc("rpc", "NULL;")}\n`)
      .set(RPC_FUNCTIONS, '{ "functions": [{ "callers": [] }] }')
    const result = await reverseGenerate(
      model(rpc("rpc", "NULL;")),
      options(existing, facts(fact("rpc")))
    )
    expect(result.files.get(RPC_FUNCTIONS)).toBe(existing.get(RPC_FUNCTIONS))
    expect(result.changes).toEqual([])
    expect(
      errorsOf(result).filter((d) => d.file === RPC_FUNCTIONS)
    ).not.toEqual([])
  })

  it("the declaration goes away with its function", async () => {
    const existing = FOLDER()
      .set("sql/public/rpc__uuid.sql", `${rpc("rpc", "NULL;")}\n`)
      .set(
        RPC_FUNCTIONS,
        JSON.stringify({
          functions: [
            { id: uuid(700_900), function: { name: "rpc" }, callers: [] },
          ],
        })
      )
    const result = await reverseGenerate(model(""), options(existing, facts()))
    expect(errorsOf(result)).toEqual([])
    expect(
      result.changes.filter((c) => c.path.startsWith("sql/public/rpc"))
    ).toEqual([
      { path: RPC_FUNCTIONS, content: null },
      { path: "sql/public/rpc__uuid.sql", content: null },
    ])
  })

  // Прийом бази, яку щойно привів до ладу `apply` цієї теки (#1230)
  describe("a declaration the database agrees with stays", () => {
    const DEFINER = rpc("rpc", "NULL;")
    const TRIGGER =
      "CREATE FUNCTION public.rpc() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"
    const INVOKER =
      "CREATE FUNCTION public.rpc(p_id uuid) RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN NULL; END $$;"
    const cases = [
      { name: "definer, no callers", sql: DEFINER, args: "uuid", callers: [] },
      { name: "trigger, no callers", sql: TRIGGER, args: "", callers: [] },
      { name: "invoker, no callers", sql: INVOKER, args: "uuid", callers: [] },
      {
        name: "invoker, a caller",
        sql: INVOKER,
        args: "uuid",
        callers: ["user"],
      },
      {
        name: "definer with a check, no callers",
        sql: guarded("rpc"),
        args: "uuid",
        callers: [],
        check: {
          action: "read",
          object: { kind: "Document", name: "Task" },
          row: ROW,
        },
      },
    ]
    it.each(cases)("$name", async ({ sql, args, callers, check }) => {
      const file = "sql/public/rpc.functions.json"
      const existing = FOLDER()
        .set("sql/public/rpc.sql", `${sql}\n`)
        .set(
          file,
          JSON.stringify({
            functions: [
              {
                id: uuid(700_900),
                function: { schema: "public", name: "rpc" },
                callers,
                ...(check === undefined ? {} : { check }),
              },
            ],
          })
        )
      const roles = callers.map(() => "simetra_user")
      const acl = [
        `REVOKE EXECUTE ON FUNCTION public.rpc(${args}) FROM PUBLIC;`,
        ...roles.map(
          (r) => `GRANT EXECUTE ON FUNCTION public.rpc(${args}) TO ${r};`
        ),
      ]
      const options1 = options(existing, facts(fact("rpc", { grants: roles })))
      const first = await reverseGenerate(
        model([sql, ...acl].join("\n")),
        options1
      )
      const declarations = [...first.files]
        .filter(([p]) => p.endsWith(".functions.json"))
        .flatMap(
          ([, text]) => (JSON.parse(text) as { functions: unknown[] }).functions
        )
      expect(declarations).toEqual([
        {
          id: uuid(700_900),
          function: { schema: "public", name: "rpc" },
          callers,
          ...(check === undefined ? {} : { check }),
        },
      ])
      expect(errorsOf(first)).toEqual([])
      const grants = [...first.files.values()].filter((t) =>
        /(GRANT|REVOKE) EXECUTE/.test(t)
      )
      expect(grants).toEqual([])
      // Друга інтроспекція над записаною текою не змінює жодного байта
      const second = await reverseGenerate(
        model([sql, ...acl].join("\n")),
        options(first.files, facts(fact("rpc", { grants: roles })))
      )
      expect(errorsOf(second)).toEqual([])
      expect(second.changes).toEqual([])
    })
  })

  describe("a declaration of a kept file", () => {
    const KEPT_SQL = "catalogs/Item/Item.sql"
    const KEPT_FUNCTIONS = "catalogs/Item/Item.functions.json"
    const kept = (callers: string[]) => {
      const files = metaFiles({
        "project.meta.json": project({
          name: "Kept",
          defaultSchema: "public",
          naming: { attributeCase: "snake_case" },
        }),
        "catalogs/Item/Item.meta.json": {
          id: uuid(1),
          kind: "Catalog",
          name: "Item",
          physicalName: "item",
          kindLabel: "item",
          schema: "public",
          scope: "none",
          attributes: [],
        },
      })
      files.set(
        KEPT_SQL,
        "CREATE FUNCTION public.item_rpc() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;\n"
      )
      files.set(
        KEPT_FUNCTIONS,
        JSON.stringify({
          functions: [{ id: uuid(2), function: { name: "item_rpc" }, callers }],
        })
      )
      return files
    }
    const run = (callers: string[], granted: string[]) =>
      reverseGenerate(
        model(
          "CREATE FUNCTION public.item_rpc() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;"
        ),
        options(kept(callers), facts(fact("item_rpc", { grants: granted })))
      )

    it("callers equal to the database: no drift, the file is not rewritten", async () => {
      const result = await run(["command"], ["simetra_command"])
      expect(codes(errorsOf(result))).not.toContain(
        "introspect.definer-callers-drift"
      )
      expect(result.files.get(KEPT_FUNCTIONS)).toBe(
        kept(["command"]).get(KEPT_FUNCTIONS)
      )
    })

    it("a role without a session in the database of a kept declaration: a warning, no drift", async () => {
      const result = await run(["command"], ["simetra_command", "simetra_anon"])
      expect(
        result.diagnostics
          .filter((d) => d.code === "introspect.execute-narrowed")
          .map((d) => d.params)
      ).toEqual([
        {
          function: "public.item_rpc",
          role: "simetra_anon",
          reason: "anonymous",
        },
      ])
      expect(codes(errorsOf(result))).not.toContain(
        "introspect.definer-callers-drift"
      )
    })

    // Декларація збереженого файлу — те саме правило: зайвий грант відкличе
    // план, тож дослівним він не стає. Мутація: лишити його гранти в теці
    it.each([
      { name: "a definer", security: "SECURITY DEFINER " },
      { name: "an invoker", security: "" },
    ])(
      "$name with a wider GRANT in the database: a warning, the grant is not written",
      async ({ security }) => {
        const sql = `CREATE FUNCTION public.item_rpc() RETURNS int LANGUAGE sql STABLE ${security}SET search_path = '' AS $$ SELECT 1 $$;`
        const existing = kept(["command"]).set(KEPT_SQL, `${sql}\n`)
        const result = await reverseGenerate(
          model(
            `${sql}\nGRANT EXECUTE ON FUNCTION public.item_rpc() TO simetra_command;\nGRANT EXECUTE ON FUNCTION public.item_rpc() TO simetra_anon;`
          ),
          options(
            existing,
            facts(
              fact("item_rpc", { grants: ["simetra_command", "simetra_anon"] })
            )
          )
        )
        expect(codes(errorsOf(result))).not.toContain("sql.generated-grant")
        expect(
          warning(result, "introspect.execute-narrowed").map(
            (d) => d.params?.role
          )
        ).toEqual(["simetra_anon"])
        expect(
          [...result.files.values()].filter((t) => t.includes("GRANT EXECUTE"))
        ).toEqual([])
      }
    )

    // Функція модуля без запису має `EXECUTE` лише власника (§5.1), тож живе
    // право ролі план відкличе. Мутація: порівнювати з живими викликачами
    it("a definer of a kind module without a declaration: the lost EXECUTE is named", async () => {
      const existing = kept([])
      existing.delete(KEPT_FUNCTIONS)
      const result = await reverseGenerate(
        model(existing.get(KEPT_SQL)!),
        options(existing, facts(fact("item_rpc", { grants: ["simetra_user"] })))
      )
      expect(
        warning(result, "introspect.execute-narrowed").map((d) => d.params)
      ).toEqual([
        {
          function: "public.item_rpc",
          role: "simetra_user",
          reason: "outside-assignments",
        },
      ])
    })

    it("callers wider than the database: introspect.definer-callers-drift", async () => {
      // Відкликане в базі право не повертає застосування збереженої декларації
      const result = await run(["command", "user"], ["simetra_command"])
      expect(
        result.diagnostics
          .filter((d) => d.code === "introspect.definer-callers-drift")
          .map((d) => [d.file, d.params])
      ).toEqual([
        [
          KEPT_FUNCTIONS,
          {
            functions: "public.item_rpc [command, user] / [command]",
          },
        ],
      ])
      expect(result.changes).toEqual([])
    })
  })
})

describe("policy functions of debt", () => {
  // Прийняті таблиці фікстури функції політики — з фізичного знімка її теки, без
  // таблиць платформи: база до першого застосування їх не має. Тека зворотної
  // генерації — лише проєкт і «Користувачі»: без них `simetra.current_user_id()`
  // у тілі функції політики не існує
  const FOLDER_OF_POLICY = () =>
    policyFiles(POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT(), POLICY_DEBT())
  const policyTables = async () => {
    const physical = await compile(FOLDER_OF_POLICY())
    expect(physical.model, "the fixture folder compiles").toBeDefined()
    const tables = catalogFromSnapshot(physical.model!.physical).tables.filter(
      (t) => t.name === "docs" || t.name === "members"
    )
    expect(tables).toHaveLength(2)
    return tables
  }
  const policyProject = () =>
    new Map(
      [...FOLDER_OF_POLICY()].filter(
        ([path]) =>
          path === "project.meta.json" || path.startsWith("catalogs/Users/")
      )
    )
  const adopt = async (
    sql: string,
    executes: FactOptions,
    kept: Record<string, string> = {},
    others: readonly string[] = []
  ) => {
    const existing = new Map([...policyProject(), ...Object.entries(kept)])
    return reverseGenerate(
      {
        tables: await policyTables(),
        enumTypes: [],
        units: units(sql),
      },
      options(
        existing,
        facts(
          ...["f", ...others].map((n) =>
            fact(n, { schema: "sets", ...executes })
          )
        )
      )
    )
  }
  const EXECUTE = [
    "REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;",
    "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;",
  ].join("\n")
  const functionGrants = (files: ReadonlyMap<string, string>) =>
    [...files.values()].filter((text) => text.includes("ON FUNCTION sets.f()"))
  const functionFiles = (files: ReadonlyMap<string, string>) =>
    [...files.keys()].filter((p) => p.endsWith(".functions.json"))

  // Мутація: писати декларацію кожній definer-функції (без пропуску функції
  // політики) — декларація на форму платформи, `sql.declaration-platform-form`
  it("a policy function gets no declaration and no verbatim grant; the compile recognizes it the same", async () => {
    const result = await adopt(
      POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + EXECUTE,
      { grants: ["simetra_user"] }
    )
    expect(errorsOf(result)).toEqual([])
    expect(codes(result.diagnostics)).not.toContain(
      "sql.definer-caller-unchecked"
    )
    expect(functionFiles(result.files)).toEqual([])
    expect(functionGrants(result.files)).toEqual([])
    // Тека виходу, скомпільована, визнає ту саму функцію функцією політики,
    // а живий `EXECUTE` ролі викликача відтворює генератор
    const policies = await formPolicies(result.files)
    expect(
      policies.functions.map((p) => `${p.function.schema}.${p.function.name}`)
    ).toEqual(["sets.f"])
    const compiled = await compile(result.files)
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual(
      []
    )
    expect(
      compiled
        .model!.sqlUnits.filter(
          (u) => u.generator === "functionExecute" && u.sql.startsWith("GRANT")
        )
        .map((u) => u.sql)
    ).toEqual(["GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;"])
  })

  it("EXECUTE of an external role in TO of the calling policy is derived, not verbatim", async () => {
    const result = await adopt(
      POLICY_FUNCTION() +
        READ_POLICY("simetra_user, app_bridge") +
        DOCS_GRANT() +
        DOCS_GRANT("app_bridge") +
        EXECUTE +
        "\nGRANT EXECUTE ON FUNCTION sets.f() TO app_bridge;",
      { grants: ["simetra_user", "app_bridge"] }
    )
    expect(errorsOf(result)).toEqual([])
    expect(functionGrants(result.files)).toEqual([])
    const compiled = await compile(result.files)
    expect(compiled.model!.sqlUnits.map((u) => u.sql)).toContain(
      "GRANT EXECUTE ON FUNCTION sets.f() TO app_bridge;"
    )
  })

  // Перелік боргу підсумкова тека пише заново, а зламаний збережений закрив би
  // стадію 3 чернетки й з нею розпізнавання: функцію задекларувало б, а
  // компіляція виходу визнала б її формою платформи.
  // Мутація: розпізнавати на чернетці зі збереженим переліком боргу
  it("a broken kept debt list does not hide the policy function", async () => {
    const result = await adopt(
      POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + EXECUTE,
      { grants: ["simetra_user"] },
      { "sql-debt.json": "{ broken" }
    )
    expect(functionFiles(result.files)).toEqual([])
    expect(errorsOf(result)).toEqual([])
  })

  // Декларація на неї стала б помилкою, щойно автор виправить форму
  it("a function outside the form gets no declaration, the compile names only sql.policy-helper-correlated", async () => {
    const volatile = POLICY_FUNCTION({
      shell: POLICY_SHELL.replace("STABLE", "VOLATILE"),
    })
    const result = await adopt(
      volatile + READ_POLICY() + DOCS_GRANT() + EXECUTE,
      {
        grants: ["simetra_user"],
      }
    )
    expect(functionFiles(result.files)).toEqual([])
    expect(codes(errorsOf(result))).toEqual(["sql.policy-helper-correlated"])
    expect((await formPolicies(result.files)).functions).toEqual([])
  })

  // Генератор відкликає `EXECUTE` у ролі поза призначеннями; дослівний грант
  // їй — не похідний, тож лишається й називає себе, а не зникає мовчки.
  // Грант без названого отримувача роль профілю не доводить: він лишається й
  // називає себе, а не зникає мовчки.
  // Мутації: прибирати кожен грант функції політики; рахувати роллю профілю
  // грант, де частина отримувачів не названа
  it.each(["CURRENT_USER", "simetra_user, CURRENT_USER"])(
    "a grant to %s stays verbatim: sql.generated-grant",
    async (role) => {
      const result = await adopt(
        POLICY_FUNCTION() +
          READ_POLICY() +
          DOCS_GRANT() +
          EXECUTE +
          `\nGRANT EXECUTE ON FUNCTION sets.f() TO ${role};`,
        { grants: ["simetra_user"] }
      )
      expect(functionFiles(result.files)).toEqual([])
      expect(functionGrants(result.files)).toEqual([
        expect.stringContaining(
          `GRANT EXECUTE ON FUNCTION sets.f() TO ${role};`
        ),
      ])
      expect(
        functionGrants(result.files)[0]!.includes("TO simetra_user;")
      ).toBe(false)
      expect(codes(errorsOf(result))).toEqual(["sql.generated-grant"])
      expect(result.changes).toEqual([])
    }
  )

  // Одне правило звуження (рішення архітекторки): роль профілю з дієвим
  // `EXECUTE`, якої виведені призначення не дають, — `introspect.execute-narrowed`,
  // хоч би як extract надрукував її право: одиницею гранту, типовими
  // привілеями провайдера (ACL без одиниці) чи типовим `PUBLIC`.
  // Мутація: порівнювати лише одиниці грантів, а не дієвий ACL фактів
  const narrowedOf = (result: ReverseResult) =>
    warning(result, "introspect.execute-narrowed").map((d) => d.params)
  const ALL_OUTSIDE = [
    { function: "sets.f", role: "simetra_anon", reason: "anonymous" },
    // Ролі команд немає в `TO` політики-викликача, тож призначень не має
    {
      function: "sets.f",
      role: PLATFORM_ROLES.command,
      reason: "outside-assignments",
    },
  ]
  it.each([
    {
      path: "a grant unit to simetra_anon",
      sql: `${EXECUTE}\nGRANT EXECUTE ON FUNCTION sets.f() TO simetra_anon;`,
      grants: ["simetra_user", "simetra_anon"],
      narrowed: [ALL_OUTSIDE[0]],
    },
    {
      path: "default privileges of simetra_anon (an ACL entry without a unit)",
      sql: EXECUTE,
      grants: ["simetra_user", "simetra_anon"],
      narrowed: [ALL_OUTSIDE[0]],
    },
    {
      path: "a grant unit to PUBLIC",
      sql: `${EXECUTE}\nGRANT EXECUTE ON FUNCTION sets.f() TO PUBLIC;`,
      grants: ["PUBLIC"],
      narrowed: ALL_OUTSIDE,
    },
    {
      path: "the default PUBLIC (no unit at all)",
      sql: "",
      grants: ["PUBLIC"],
      narrowed: ALL_OUTSIDE,
    },
  ])(
    "$path on a policy function: the grant is dropped, introspect.execute-narrowed",
    async (c) => {
      const result = await adopt(
        POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + c.sql,
        { grants: c.grants }
      )
      expect(errorsOf(result)).toEqual([])
      expect(functionFiles(result.files)).toEqual([])
      expect(functionGrants(result.files)).toEqual([])
      expect(narrowedOf(result)).toEqual(c.narrowed)
    }
  )

  // Роль без `USAGE` на схему функцію й так не кличе: відкликання її
  // `EXECUTE` дієвого доступу не звужує (рішення архітекторки: судимо дієвий ACL).
  // Мутація: прибрати умову `USAGE` у `narrowedRoles`
  it("a role with EXECUTE but without USAGE on the schema is not narrowed", async () => {
    const result = await adopt(
      POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + EXECUTE,
      { grants: ["simetra_user", "simetra_anon"], noUsage: ["simetra_anon"] }
    )
    expect(narrowedOf(result)).toEqual([])
  })

  // Звуження судить факт саме цієї функції: перевантаження `f(uuid)` має
  // власний ACL, і його ролі не названі від імені функції політики `f()`, а
  // спільні ролі — по разу.
  // Мутація: звужувати за кожним фактом імені
  it("an overload beside the policy function: only the facts of f() narrow, once", async () => {
    const result = await reverseGenerate(
      {
        tables: await policyTables(),
        enumTypes: [],
        units: units(
          POLICY_FUNCTION() +
            READ_POLICY() +
            DOCS_GRANT() +
            "CREATE FUNCTION sets.f(p uuid) RETURNS void LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT $$;"
        ),
      },
      options(
        policyProject(),
        facts(
          fact("f", { schema: "sets", grants: ["PUBLIC"] }),
          fact("f", {
            schema: "sets",
            grants: ["PUBLIC"],
            identityArguments: "p uuid",
          })
        )
      )
    )
    expect(narrowedOf(result)).toEqual(ALL_OUTSIDE)
  })

  it("only the derived role executes: nothing is narrowed", async () => {
    const result = await adopt(
      POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + EXECUTE,
      { grants: ["simetra_user"] }
    )
    expect(narrowedOf(result)).toEqual([])
  })

  // Розпізнавання коштує стадію SQL чернетки: лише коли тека має і
  // definer-функцію, і політику, і раз на прийом.
  // Мутації: рахувати щоразу (без `policyFunctions` за потребою); рахувати
  // без політики; рахувати на кожну definer-функцію
  describe("the recognition runs only when it can find something", () => {
    beforeEach(() => {
      policyRuns.count = 0
    })
    it("no policy unit: no run", async () => {
      await reverseGenerate(
        model(guarded("rpc")),
        options(FOLDER(), facts(fact("rpc", { grants: ["simetra_user"] })))
      )
      expect(policyRuns.count).toBe(0)
    })
    it("a policy but no definer function: no run", async () => {
      await adopt(READ_POLICY() + DOCS_GRANT(), {})
      expect(policyRuns.count).toBe(0)
    })
    it("two definer functions beside a policy: one run", async () => {
      await adopt(
        POLICY_FUNCTION() +
          POLICY_FUNCTION({ name: "g" }) +
          READ_POLICY() +
          DOCS_GRANT(),
        { grants: ["simetra_user"] },
        {},
        ["g"]
      )
      expect(policyRuns.count).toBe(1)
    })
  })

  // Повторний прийом над текою першого: функція політики збереженої теки —
  // та сама форма, що й при прийомі з нуля, з призначеннями поточних
  // політик-викликачів, а не збережених.
  // Мутація: функція політики збереженої теки йде гілкою форм метаданих
  describe("repeated adoption over the first output", () => {
    const first = async () => {
      const result = await adopt(
        POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT() + EXECUTE,
        { grants: ["simetra_user"] }
      )
      expect(errorsOf(result)).toEqual([])
      return Object.fromEntries(result.files)
    }

    it("a live grant to simetra_anon: dropped and narrowed, as on a fresh adoption", async () => {
      const sql =
        POLICY_FUNCTION() +
        READ_POLICY() +
        DOCS_GRANT() +
        `${EXECUTE}\nGRANT EXECUTE ON FUNCTION sets.f() TO simetra_anon;`
      const executes = { grants: ["simetra_user", "simetra_anon"] }
      const fresh = await adopt(sql, executes)
      const repeated = await adopt(sql, executes, await first())
      for (const result of [fresh, repeated]) {
        expect(errorsOf(result)).toEqual([])
        expect(functionGrants(result.files)).toEqual([])
        expect(narrowedOf(result)).toEqual([ALL_OUTSIDE[0]])
      }
    })

    it("the caller policy moved to simetra_command: simetra_user is narrowed, simetra_command is derived", async () => {
      const result = await adopt(
        POLICY_FUNCTION() +
          READ_POLICY("simetra_command") +
          DOCS_GRANT("simetra_command") +
          [
            "REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;",
            "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;",
          ].join("\n"),
        { grants: ["simetra_user"] },
        await first()
      )
      expect(errorsOf(result)).toEqual([])
      expect(narrowedOf(result)).toEqual([
        {
          function: "sets.f",
          role: "simetra_user",
          reason: "outside-assignments",
        },
      ])
      const compiled = await compile(result.files)
      expect(
        compiled
          .model!.sqlUnits.filter(
            (u) =>
              u.generator === "functionExecute" && u.sql.startsWith("GRANT")
          )
          .map((u) => u.sql)
      ).toEqual(["GRANT EXECUTE ON FUNCTION sets.f() TO simetra_command;"])
    })
  })

  // Мутація: викидати кожен грант функції політики — грант ролі застосунку
  // мовчки губиться
  it("a grant to a role outside TO stays and the compile refuses it: sql.generated-grant", async () => {
    const result = await adopt(
      POLICY_FUNCTION() +
        READ_POLICY() +
        DOCS_GRANT() +
        EXECUTE +
        "\nGRANT EXECUTE ON FUNCTION sets.f() TO app_reader;",
      { grants: ["simetra_user", "app_reader"] }
    )
    expect(codes(errorsOf(result))).toEqual(["sql.generated-grant"])
    expect(functionFiles(result.files)).toEqual([])
    expect(result.changes).toEqual([])
  })
})
