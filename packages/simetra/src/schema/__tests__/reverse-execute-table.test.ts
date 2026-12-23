import { beforeAll, describe, expect, it } from "vitest"
import {
  compile,
  grantFacts,
  loadSqlParser,
  readSqlUnits,
  type SchemaPathResolver,
  type SqlParser,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_OWNER_ROLES,
  catalogFromSnapshot,
  type CatalogUnit,
} from "simetra/model"
import { reverseGenerate, type FunctionExecuteFact } from "simetra/schema"
import { uuid } from "../../compiler/__tests__/helpers"
import { withRoles } from "../../compiler/__tests__/fixtures/rights"
import {
  DOCS_GRANT,
  POLICY_FUNCTION,
  POLICY_SHELL,
  READ_POLICY,
  policyFiles,
} from "../../compiler/__tests__/fixtures/policy-function"

/**
 * Що стається з `EXECUTE` кожного отримувача після прийому бази (спека
 * декларацій функцій §5.5): тека його відтворює, прийом називає звуження або
 * відмовляє. Мовчазної втрати немає для жодного виду функції.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const schemaPath: SchemaPathResolver = (file, schemaFile) =>
  `schemas-of/${file}/${schemaFile}`
const USER = PROVIDER_API_ROLES.user
const CONSUMER = PLATFORM_ROLES.signalConsumer
const EXTERNAL = "app_bridge"
const PROFILE = [USER, PROVIDER_API_ROLES.anonymous, PLATFORM_ROLES.command]

const units = (sql: string): CatalogUnit[] =>
  readSqlUnits([{ file: "x.sql", text: sql, schema: "" }], parse, []).units.map(
    (u) => ({
      class: u.class,
      identity: u.identity,
      schema: u.schema,
      name: u.name,
      sql: u.sql,
      ...(u.class === "function" ? { volatility: "stable" as const } : {}),
    })
  )

const fact = (grants: readonly string[], args: string): FunctionExecuteFact => {
  const owner = PROVIDER_OWNER_ROLES
  return {
    schema: "public",
    name: "f",
    identityArguments: args,
    owner,
    acl: [owner, ...grants].map((grantee) => ({
      grantee,
      grantor: owner,
      grantable: false,
    })),
    executeByRole: Object.fromEntries(
      PROFILE.map((r) => [r, grants.includes("PUBLIC") || grants.includes(r)])
    ),
    schemaUsageByRole: Object.fromEntries(PROFILE.map((r) => [r, true])),
  }
}

const GUARD =
  "CREATE FUNCTION public.f(p_id uuid) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$ BEGIN PERFORM simetra.rights_require('read', 'task', p_id); END $$;"
const PLAIN = (security: string) =>
  `CREATE FUNCTION public.f(p_id uuid) RETURNS void LANGUAGE plpgsql STABLE ${security} SET search_path = '' AS $$ BEGIN NULL; END $$;`

type Result = {
  /** Помилки прийому: порожньо — тека чиста. */
  errors: string[]
  /** Чи тека записана. */
  written: boolean
  /** Чи скомпільована тека дає отримувачу `EXECUTE`. */
  reproduced: boolean
  /** Чи назвав прийом звуження ролі профілю. */
  narrowed: boolean
}

const KEPT: Result = {
  errors: [],
  written: true,
  reproduced: true,
  narrowed: false,
}
const NARROWED: Result = { ...KEPT, reproduced: false, narrowed: true }
const refused = (code: string): Result => ({
  errors: [code],
  written: false,
  reproduced: false,
  narrowed: false,
})
const LOST = refused("introspect.definer-foreign-grant")
/** Дозволеність судить компіляція теки, а не прийом. */
const NOT_ALLOWED = refused("sql.generated-grant")
const repair = (result: Result, code: string): Result => ({
  ...result,
  errors: [...result.errors, code].sort(),
})
const CORRELATED = "sql.policy-helper-correlated"
const UNCHECKED = "sql.declaration-check-missing"
/** Генератор дасть `EXECUTE`, щойно автор виправить форму функції. */
const AFTER_REPAIR = repair({ ...KEPT, reproduced: false }, CORRELATED)

/** `stated: false` — право з типових привілеїв: оператора витяг не пише. */
const GRANTEES = {
  PUBLIC: { role: "PUBLIC", stated: true },
  "a profile role": { role: USER, stated: true },
  "an external role": { role: EXTERNAL, stated: true },
  "an external role in TO": { role: EXTERNAL, stated: true },
  "a platform role": { role: CONSUMER, stated: true },
  "an external role without a statement": { role: EXTERNAL, stated: false },
  "a platform role without a statement": { role: CONSUMER, stated: false },
} as const
type Grantee = keyof typeof GRANTEES

interface Kind {
  sql: (to: string) => string
  args: string
  /** Роль профілю, що має `EXECUTE` поруч з отримувачем. */
  base: readonly string[]
  /** Функція в теці з прийнятими таблицями політики. */
  policy?: true
  expected: Partial<Record<Grantee, Result>>
}

const KINDS: Record<string, Kind> = {
  "a policy function": {
    sql: (to) => POLICY_FUNCTION() + READ_POLICY(to) + DOCS_GRANT(to),
    args: "",
    base: [USER],
    policy: true,
    expected: {
      PUBLIC: NARROWED,
      "a profile role": KEPT,
      "an external role": NOT_ALLOWED,
      "an external role in TO": KEPT,
      "a platform role": NOT_ALLOWED,
      "an external role without a statement": LOST,
      "a platform role without a statement": LOST,
    },
  },
  // Причина ремонту одна, декларації немає: інакше після ремонту вона сама
  // стала б помилкою. Зовнішня роль політики-викликача прийому не зупиняє
  "a refused policy function": {
    sql: (to) =>
      POLICY_FUNCTION({ shell: POLICY_SHELL.replace("STABLE", "VOLATILE") }) +
      READ_POLICY(to) +
      DOCS_GRANT(to),
    args: "",
    base: [USER],
    policy: true,
    expected: {
      PUBLIC: repair(NARROWED, CORRELATED),
      "a profile role": AFTER_REPAIR,
      "an external role": repair(KEPT, CORRELATED),
      "an external role in TO": AFTER_REPAIR,
      "a platform role": repair(KEPT, CORRELATED),
      "an external role without a statement": repair(LOST, CORRELATED),
    },
  },
  "a guarded definer function with the user caller": {
    sql: () => GUARD,
    args: "p_id uuid",
    base: [USER],
    expected: {
      PUBLIC: NARROWED,
      "a profile role": KEPT,
      "an external role": KEPT,
      "a platform role": NOT_ALLOWED,
      "an external role without a statement": LOST,
    },
  },
  "a guarded definer function without callers": {
    sql: () => GUARD,
    args: "p_id uuid",
    base: [],
    expected: {
      "an external role": NOT_ALLOWED,
      "an external role without a statement": LOST,
    },
  },
  "a definer function without a guard": {
    sql: () => PLAIN("SECURITY DEFINER"),
    args: "p_id uuid",
    base: [],
    expected: {
      PUBLIC: repair(NARROWED, UNCHECKED),
      "a profile role": repair(KEPT, UNCHECKED),
      "an external role": KEPT,
      "a platform role": repair(KEPT, "sql.definer-caller-unchecked"),
      "an external role without a statement": LOST,
    },
  },
  // Напряму її не викликає ніхто: втраченого права немає
  "a trigger function": {
    sql: () =>
      "CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;",
    args: "",
    base: [],
    expected: {
      "an external role without a statement": { ...KEPT, reproduced: false },
    },
  },
  // `PUBLIC` — типове право Postgres: оператора в теці воно не потребує
  "an ordinary function": {
    sql: () => PLAIN(""),
    args: "p_id uuid",
    base: [],
    expected: {
      PUBLIC: { ...KEPT, reproduced: false },
      "a profile role": KEPT,
      "an external role": KEPT,
      "a platform role": KEPT,
      "an external role without a statement": LOST,
      "a platform role without a statement": LOST,
    },
  },
}

/** Прийняті таблиці й тека фікстури функції політики — раз на файл. */
async function policyBase() {
  const all = policyFiles("")
  const { model } = await compile(all)
  return {
    tables: catalogFromSnapshot(model!.physical).tables.filter((t) =>
      ["docs", "members"].includes(t.name)
    ),
    existing: new Map(
      [...all].filter(
        ([path]) => path === "project.meta.json" || path.startsWith("catalogs/")
      )
    ),
  }
}
let policy: Awaited<ReturnType<typeof policyBase>>
beforeAll(async () => {
  policy = await policyBase()
})

async function outcome(k: Kind, grantee: Grantee): Promise<Result> {
  const g = GRANTEES[grantee]
  const to =
    grantee === "an external role in TO" ? `${USER}, ${EXTERNAL}` : USER
  const schema = k.policy === true ? "sets" : "public"
  const target = `${schema}.f(${k.args === "" ? "" : "uuid"})`
  const roles = [...new Set([...k.base, g.role])]
  const sql = [
    k.sql(to),
    ...(g.role === "PUBLIC"
      ? []
      : [`REVOKE EXECUTE ON FUNCTION ${target} FROM PUBLIC;`]),
    ...roles
      .filter((r) => r !== "PUBLIC" && (r !== g.role || g.stated))
      .map((r) => `GRANT EXECUTE ON FUNCTION ${target} TO ${r};`),
  ].join("\n")
  const { tables, existing } =
    k.policy === true ? policy : { tables: [], existing: withRoles() }
  const project = JSON.parse(existing.get("project.meta.json")!) as {
    name: string
  }
  let n = 700_000
  const result = await reverseGenerate(
    { tables, enumTypes: [], units: units(sql) },
    {
      project: {
        name: project.name,
        defaultSchema: "public",
        attributeCase: "camelCase",
      },
      existing,
      newId: () => uuid(++n),
      schemaPath,
      parse,
      executeFacts: {
        missingRoles: [],
        functions: [{ ...fact(roles, k.args), schema }],
        crossCheckFailures: [],
        catalogChanged: false,
      },
    }
  )
  const compiled = await compile(result.files, { repair: true })
  const reproduced = grantFacts(
    readSqlUnits(
      (compiled.model?.sqlUnits ?? [])
        .filter((u) => u.class === "grant")
        .map((u) => ({ file: "g", text: u.sql, schema: "" })),
      parse,
      []
    ).units,
    parse
  ).some(
    (f) =>
      f.grant &&
      f.roles.has(g.role) &&
      f.keys.some((key) => key.startsWith(`function|${schema}.f`))
  )
  return {
    errors: [
      ...new Set(
        result.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => d.code)
      ),
    ].sort(),
    written: result.changes.length > 0,
    reproduced,
    narrowed: result.diagnostics.some(
      (d) => d.code === "introspect.execute-narrowed"
    ),
  }
}

describe("EXECUTE after the adoption of a database", () => {
  describe.each(Object.entries(KINDS))("%s", (_, kind) => {
    it.each(Object.entries(kind.expected) as [Grantee, Result][])(
      "%s",
      async (grantee, expected) => {
        expect(await outcome(kind, grantee)).toEqual(expected)
      }
    )
  })

  // Перевантаження відрізняє сигнатура, а не ім'я: грант на одне не доводить
  // права на друге
  it("a grant on one overload does not cover the other", async () => {
    const second = PLAIN("").replace("p_id uuid", "p_id uuid, p_name varchar")
    const existing = withRoles()
    const project = JSON.parse(existing.get("project.meta.json")!) as {
      name: string
    }
    let n = 700_000
    const result = await reverseGenerate(
      {
        tables: [],
        enumTypes: [],
        units: units(
          `${PLAIN("")}\n${second}\nGRANT EXECUTE ON FUNCTION public.f(uuid) TO ${EXTERNAL};`
        ),
      },
      {
        project: {
          name: project.name,
          defaultSchema: "public",
          attributeCase: "camelCase",
        },
        existing,
        newId: () => uuid(++n),
        schemaPath,
        parse,
        executeFacts: {
          missingRoles: [],
          functions: [
            fact([EXTERNAL], "p_id uuid"),
            fact([EXTERNAL], "p_id uuid, p_name character varying"),
          ],
          crossCheckFailures: [],
          catalogChanged: false,
        },
      }
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.params?.function, d.params?.role])
    ).toEqual([
      [
        "introspect.definer-foreign-grant",
        "public.f(p_id uuid, p_name character varying)",
        EXTERNAL,
      ],
    ])
  })
})
