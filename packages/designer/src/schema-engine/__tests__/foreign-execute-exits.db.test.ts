import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import {
  engineScope,
  foreignExecute,
  type ForeignExecuteRow,
  type PlanOutcome,
} from "simetra/schema"
import {
  readReferenceDomain,
  testRoleName,
  withSessionOptions,
} from "../../../../simetra/test/support"
import {
  asSuperuser,
  dropRoles,
  heldResource,
  ownerLoginOf,
  query,
  withIdentityTarget,
  withModelTarget,
} from "../../__tests__/support/db"
import { PROJECT } from "../../__tests__/support/testing-entry"
import { readMetadataDir } from "../../io/metadata-dir"
import { fromEngine } from "../../tools/database-tools"
import {
  compiled,
  dbs,
  EMPTY,
  errors,
  establish,
  inTarget,
  NOTES,
  notes,
  params,
  plan,
  SESSION_OWNER,
  STRANGER,
  useBuildPlanRoles,
} from "./build-plan.support"

/**
 * Виходи відмови `plan.foreign-function-executable` (спека
 * `2026-12-25-sql-origin-design.md` §5.1 «Відмова»): після кожного `plan`
 * проходить. Застосовує справжній вхід власника, тож ролі — ті, що створив
 * `simetra roles`. DB-рівень: чи команда б'є в названий об'єкт, знає лише
 * сервер.
 *
 * Виходу «джерело не виведено» тут немає: сталого стану, де виведення
 * розходиться з сервером, не створити (`foreign-execute.db.test.ts` ловить його
 * знімком), а сам вихід той самий, що «перенести в теку». Назви ролей у
 * лапках — там само: роль цілі тут зафіксована в кластері, а такої назви
 * прибиральник стеку не впізнав би.
 */

useBuildPlanRoles()

const CODE = "plan.foreign-function-executable"
const PROGRAM = testRoleName("exits_program")
const HEIR = testRoleName("exits_heir")
const GROUP = testRoleName("exits_group")
const GRANTOR = testRoleName("exits_grantor")

const OPS = quoteIdent('Ops."x"')
const FN = quoteIdent(`Do.It's "now"`)
const LVL = quoteIdent(`Lvl.It's "now"`)
/** Тезка функції поза текою на шляху сесії, що виконує команди. */
const DECOY = "decoy"

/** Функція поза текою, закрита для всіх, крім власника. */
const closed = (owner = STRANGER, name = `${OPS}.${FN}`) => `
  CREATE FUNCTION ${name}(p integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
  REVOKE EXECUTE ON FUNCTION ${name}(integer) FROM PUBLIC;
  ALTER FUNCTION ${name}(integer) OWNER TO ${owner};`
const grant = (to: string, name = `${OPS}.${FN}`) =>
  `GRANT EXECUTE ON FUNCTION ${name}(integer) TO ${to};`

const target = heldResource<string>((use) => inTarget(EMPTY, use))
let url = ""
let model: CompiledModel

beforeAll(async () => {
  model = await compiled({ [NOTES]: notes() })
  url = await target.open()
  await establish(ownerLoginOf(url), model)
  await query(
    asSuperuser(url),
    `${[PROGRAM, HEIR, GROUP, GRANTOR].map((r) => `CREATE ROLE ${r} NOLOGIN;`).join(" ")}
     CREATE SCHEMA ${DECOY};
     GRANT USAGE ON SCHEMA ${DECOY} TO PUBLIC;
     ${closed(STRANGER, `${DECOY}.${FN}`)}
     CREATE OPERATOR ${DECOY}.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = pg_catalog.int4eq);
     ALTER OPERATOR ${DECOY}.=== (integer, integer) OWNER TO ${STRANGER};
     CREATE TYPE ${DECOY}.${LVL} AS ENUM ('a');
     CREATE CAST (${DECOY}.${LVL} AS integer) WITH INOUT;
     ALTER TYPE ${DECOY}.${LVL} OWNER TO ${STRANGER};`
  )
}, 120_000)

afterAll(async () => {
  await target.close()
  await dropRoles(PROGRAM, HEIR, GROUP, GRANTOR)
})

/** Сесія ролі `role` (типово суперкористувача) зі шляхом, де лежать лише тезки. */
async function run(sql: readonly string[], role?: string): Promise<void> {
  const client = new pg.Client({
    connectionString: withSessionOptions(
      asSuperuser(url),
      `-c search_path=${DECOY}${role === undefined ? "" : ` -c role=${role}`}`
    ),
  })
  await client.connect()
  try {
    for (const line of sql) await client.query(line)
  } finally {
    await client.end()
  }
}

const hintOf = (refused: PlanOutcome): string =>
  fromEngine(refused.diagnostics.find((d) => d.code === CODE)!).hint ?? ""

/** Команди, як їх копіює оператор: рядки підказки, що є SQL. */
const commandsOf = (refused: PlanOutcome) =>
  hintOf(refused)
    .split("\n")
    .filter((line) => line.endsWith(";"))
    .map((line) =>
      line
        .replaceAll("<role of that program>", PROGRAM)
        .replaceAll("<new owner>", HEIR)
    )

interface Exit {
  name: string
  /** Чим `plan` пояснює відмову: джерела права чи вид об'єкта. */
  because: string
  setup: string
  /** Грант, який дає не власник функції. */
  grantBy?: string
  /** Хто виконує команди; без поля — суперкористувач. */
  as?: string
  /** SQL виходу, який відмова називає словами; без поля — її команди. */
  words?: string
  /** Хто застосовував до виходу; без поля — власник. */
  applier?: "superuser"
}

const RANGE = (diff: string) =>
  `CREATE TYPE ${OPS}."Rng" AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = ${diff});`

const CAST = `CREATE TYPE ${OPS}.${LVL} AS ENUM ('a');
  CREATE FUNCTION ${OPS}.${FN}(${OPS}.${LVL}) RETURNS integer
    LANGUAGE sql IMMUTABLE AS 'SELECT 1';
  REVOKE EXECUTE ON FUNCTION ${OPS}.${FN}(${OPS}.${LVL}) FROM PUBLIC;
  ALTER FUNCTION ${OPS}.${FN}(${OPS}.${LVL}) OWNER TO ${STRANGER};
  CREATE CAST (${OPS}.${LVL} AS integer) WITH FUNCTION ${OPS}.${FN}(${OPS}.${LVL});
  ALTER TYPE ${OPS}.${LVL} OWNER TO ${STRANGER};`

const EXITS: Exit[] = [
  {
    name: "PUBLIC",
    because: "PUBLIC",
    setup: `${closed()} ${grant("PUBLIC")}`,
    as: STRANGER,
  },
  {
    // `public` — на шляху сесії плану: назва без схеми влучила б у тезку
    name: "PUBLIC, a function in the schema public",
    because: "PUBLIC",
    setup: `${closed(STRANGER, `public.${FN}`)} ${grant("PUBLIC", `public.${FN}`)}`,
    as: STRANGER,
  },
  {
    name: "a grant of the owner of the function",
    because: "GRANT",
    setup: `${closed()} ${grant(SESSION_OWNER)}`,
    as: STRANGER,
  },
  {
    name: "a grant of another role",
    because: "GRANT",
    setup: `${closed()} GRANT USAGE ON SCHEMA ${OPS} TO ${GRANTOR};
      ${grant(`${GRANTOR} WITH GRANT OPTION`)}`,
    grantBy: GRANTOR,
  },
  {
    name: "a membership",
    because: `MEMBERSHIP ${GROUP}`,
    setup: `${closed()} ${grant(GROUP)} GRANT ${GROUP} TO ${SESSION_OWNER} WITH INHERIT TRUE;`,
  },
  {
    name: "a grant to pg_database_owner",
    because: "PG_DATABASE_OWNER",
    setup: `${closed()} ${grant("pg_database_owner")}`,
    as: STRANGER,
  },
  {
    name: "the subject owns the function",
    because: "OWNER",
    setup: closed(SESSION_OWNER),
  },
  {
    name: "pg_database_owner owns the function",
    because: "PG_DATABASE_OWNER",
    setup: closed("pg_database_owner"),
  },
  {
    name: "a superuser applies: apply as the owner without SUPERUSER",
    because: "SUPERUSER",
    setup: closed(),
    applier: "superuser",
    // Команди немає: міняється лише вхід, яким застосовують
    words: "",
  },
  {
    name: "a superuser owns a table of the folder: give it to the owner",
    because: "SUPERUSER",
    setup: `${closed()} ALTER TABLE app.notes OWNER TO CURRENT_USER;`,
    // Застосовував він же: власникові чужу таблицю спершу назвав би
    // `plan.owner-mismatch`
    applier: "superuser",
    words: `ALTER TABLE app.notes OWNER TO ${SESSION_OWNER}`,
  },
  {
    name: "a function nobody needs: the owner of its schema drops it",
    because: "PUBLIC",
    setup: `${closed()} ${grant("PUBLIC")} ALTER SCHEMA ${OPS} OWNER TO ${SESSION_OWNER};`,
    as: SESSION_OWNER,
    words: `DROP FUNCTION ${OPS}.${FN}(integer)`,
  },
  {
    name: "a range: recreate it with a built-in function",
    because: "RANGE",
    setup: `CREATE FUNCTION ${OPS}.diff(integer, integer) RETURNS double precision
        LANGUAGE sql IMMUTABLE AS 'SELECT 0::float8';
      REVOKE EXECUTE ON FUNCTION ${OPS}.diff(integer, integer) FROM PUBLIC;
      ALTER FUNCTION ${OPS}.diff(integer, integer) OWNER TO ${STRANGER};
      ${RANGE(`${OPS}.diff`)}`,
    words: `DROP TYPE ${OPS}."Rng"; ${RANGE("pg_catalog.int4range_subdiff")}`,
  },
  {
    name: "an operator with an estimator",
    because: "OPERATOR",
    setup: `CREATE FUNCTION ${OPS}.eq(integer, integer) RETURNS boolean
        LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
      REVOKE EXECUTE ON FUNCTION ${OPS}.eq(integer, integer) FROM PUBLIC;
      ALTER FUNCTION ${OPS}.eq(integer, integer) OWNER TO ${STRANGER};
      CREATE OPERATOR ${OPS}.=== (LEFTARG = integer, RIGHTARG = integer,
        FUNCTION = ${OPS}.eq, RESTRICT = eqsel, JOIN = eqjoinsel);
      ALTER OPERATOR ${OPS}.=== (integer, integer) OWNER TO ${STRANGER};`,
    as: STRANGER,
  },
  {
    name: "a cast: the owner of its type drops it",
    because: "CAST",
    setup: CAST,
    as: STRANGER,
  },
  {
    // Обидві команди — один запит, тож і одна транзакція
    name: "a cast through text, with no function in it",
    because: "CAST",
    setup: CAST,
    words: `DROP CAST (${OPS}.${LVL} AS integer); CREATE CAST (${OPS}.${LVL} AS integer) WITH INOUT;`,
    as: STRANGER,
  },
]

/** Вид об'єкта для діапазону, оператора й приведення, джерела права — для функції. */
const reasons = (objects: string): string[] => [
  ...new Set(
    objects
      .split("\n")
      .flatMap((line) =>
        line.startsWith("FUNCTION ")
          ? [...line.matchAll(/\(([A-Z][^)]*)\)/g)].map((m) => m[1]!)
          : [line.split(" ")[0]!]
      )
  ),
]

const withOps = async (setup: string, fn: () => Promise<void>) => {
  try {
    await query(
      asSuperuser(url),
      `CREATE SCHEMA ${OPS} AUTHORIZATION ${STRANGER}; ${setup}`
    )
    await fn()
  } finally {
    await query(
      asSuperuser(url),
      `DROP SCHEMA ${OPS} CASCADE; DROP FUNCTION IF EXISTS public.${FN}(integer);
       REVOKE ${GROUP} FROM ${SESSION_OWNER} CASCADE`
    )
  }
}

describe("every way out leads to a plan that passes", () => {
  it.each(EXITS)("$name", (exit) =>
    withOps(exit.setup, async () => {
      if (exit.grantBy !== undefined)
        await run([grant(SESSION_OWNER)], exit.grantBy)
      const refused = await plan(
        exit.applier === "superuser" ? asSuperuser(url) : ownerLoginOf(url),
        model
      )
      expect(errors(refused)).toEqual([CODE])
      expect(reasons(String(params(refused, CODE)[0]!.objects))).toEqual([
        exit.because,
      ])
      const commands = commandsOf(refused)
      if (exit.words === undefined) expect(commands).not.toEqual([])
      await run(exit.words === undefined ? commands : [exit.words], exit.as)
      expect((await plan(ownerLoginOf(url), model)).status).toBe("unchanged")
    })
  )

  // Без порад підказки `REVOKE` тут відмовляє, а сам `CASCADE` забрав би право
  // в іншої програми
  it("a grant the role passed on: the other role keeps the right", () =>
    withOps(
      `${closed()} GRANT USAGE ON SCHEMA ${OPS} TO ${SESSION_OWNER};
       ${grant(`${SESSION_OWNER} WITH GRANT OPTION`)}`,
      async () => {
        await run([grant(PROGRAM)], SESSION_OWNER)
        const refused = await plan(ownerLoginOf(url), model)
        expect(errors(refused)).toEqual([CODE])
        expect(hintOf(refused)).toContain("CASCADE")
        const [revoke, ...rest] = commandsOf(refused)
        expect(rest).toEqual([])
        await expect(run([revoke!], STRANGER)).rejects.toThrow(
          "dependent privileges exist"
        )
        await run(
          [grant(PROGRAM), revoke!.replace(/;$/, " CASCADE;")],
          STRANGER
        )
        expect(
          await query(
            asSuperuser(url),
            `SELECT has_function_privilege('${PROGRAM}', oid, 'EXECUTE') AS kept
             FROM pg_proc WHERE pronamespace = '${OPS}'::regnamespace`
          )
        ).toEqual([{ kept: true }])
        expect((await plan(ownerLoginOf(url), model)).status).toBe("unchanged")
      }
    ))

  // Повний `REVOKE` членства тут відмовляє: від нього залежить передане далі
  it("a membership the role passed on: the other role stays a member", () =>
    withOps(
      `${closed()} ${grant(GROUP)}
       GRANT ${GROUP} TO ${SESSION_OWNER} WITH ADMIN TRUE, INHERIT TRUE;`,
      async () => {
        await run([`GRANT ${GROUP} TO ${PROGRAM}`], SESSION_OWNER)
        const refused = await plan(ownerLoginOf(url), model)
        expect(errors(refused)).toEqual([CODE])
        await run(commandsOf(refused))
        expect(
          await query(
            asSuperuser(url),
            `SELECT member::regrole::text AS member, admin_option, inherit_option
             FROM pg_auth_members WHERE roleid = '${GROUP}'::regrole
             ORDER BY admin_option`
          )
        ).toEqual([
          { member: PROGRAM, admin_option: false, inherit_option: true },
          { member: SESSION_OWNER, admin_option: true, inherit_option: false },
        ])
        expect((await plan(ownerLoginOf(url), model)).status).toBe("unchanged")
      }
    ))

  it("a function moved into the folder", async () => {
    const definition =
      "CREATE FUNCTION ops.f() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS 'SELECT 1';"
    const moved = await compiled({
      [NOTES]: notes(),
      "sql/ops/f.sql": definition,
    })
    await query(ownerLoginOf(url), `CREATE SCHEMA ops; ${definition}`)
    try {
      expect(errors(await plan(ownerLoginOf(url), model))).toEqual([CODE])
      expect((await plan(ownerLoginOf(url), moved)).status).toBe("planned")
    } finally {
      await query(ownerLoginOf(url), "DROP SCHEMA ops CASCADE")
    }
  })

  // Двигун приведень не веде, тож «перенести в теку» виходом для них не є
  it("a cast is still refused with its function in the folder, until it is dropped", async () => {
    const definition =
      "CREATE FUNCTION ops.f(d date) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS 'SELECT 1';"
    const moved = await compiled({
      [NOTES]: notes(),
      "sql/ops/f.sql": definition,
    })
    await query(
      ownerLoginOf(url),
      `CREATE SCHEMA ops; ${definition} REVOKE EXECUTE ON FUNCTION ops.f(date) FROM PUBLIC;`
    )
    await query(
      asSuperuser(url),
      "CREATE CAST (date AS integer) WITH FUNCTION ops.f(date)"
    )
    try {
      expect(
        reasons(
          String(params(await plan(ownerLoginOf(url), model), CODE)[0]!.objects)
        )
      ).toContain("CAST")
      expect(errors(await plan(ownerLoginOf(url), moved))).toEqual([
        "engine.unmodeled-class",
      ])
      await query(asSuperuser(url), "DROP CAST (date AS integer)")
      expect((await plan(ownerLoginOf(url), moved)).status).toBe("planned")
    } finally {
      await query(asSuperuser(url), "DROP SCHEMA ops CASCADE")
    }
  })
})

describe("the census is empty", () => {
  const census = (on: string, schemas: readonly string[]) =>
    dbs.reader.transaction<ForeignExecuteRow[]>(
      { url: ownerLoginOf(on) },
      "rollback",
      (tx) => foreignExecute(tx, schemas)
    )

  /** Порожній перепис і контроль: відкриту функцію поза текою він бачить. */
  const expectEmpty = async (on: string, schemas: readonly string[]) => {
    expect(await census(on, schemas)).toEqual([])
    await query(
      asSuperuser(on),
      `CREATE SCHEMA ${OPS}; ${closed()} ${grant("PUBLIC")}`
    )
    expect(await census(on, schemas)).not.toEqual([])
  }

  it(
    "on a clean database",
    () => withIdentityTarget((on) => expectEmpty(on, [])),
    120_000
  )

  it.each([
    ["the reference domain", () => Promise.resolve(readReferenceDomain())],
    ["the application template", () => readMetadataDir(PROJECT)],
  ])(
    "on a database with %s",
    async (_name, files) => {
      const result = await compile(await files())
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      const { scope } = await engineScope(result.model!)
      await withModelTarget(result.model!, (on) =>
        expectEmpty(on, scope.schemas)
      )
    },
    240_000
  )
})
