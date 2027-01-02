import { beforeAll, describe, expect, it } from "vitest"
import { compile, loadSqlParser, type SqlParser } from "simetra/compiler"
import type { CatalogModel, CatalogTable } from "simetra/model"
import {
  adoptedRegionRelation,
  policyDomain,
} from "../../../compiler/__tests__/fixtures/rights"
import { adoptedTables, type OwnState } from "../harmless-drops"
import {
  checkPermissions,
  classifySteps,
  conditionalToPlain,
  foreignChanges,
  lintSteps,
  requiredPermissions,
  type DriftReport,
  type EngineAction,
  type PermissionItem,
  type PlanStep,
  type StepClass,
} from "simetra/schema"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

function action(sql: string, over: Partial<EngineAction> = {}): EngineAction {
  return {
    sql,
    verb: "alter",
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [],
    lockClass: "accessExclusive",
    dataLoss: false,
    rewriteRisk: false,
    ...over,
  }
}

function target(unique: boolean): CatalogModel {
  const table: CatalogTable = {
    schema: "app",
    name: "t",
    rowLevelSecurity: "off",
    columns: [
      { name: "c", type: "text", notNull: true },
      { name: "x", type: "integer", notNull: false },
      // Типи у формі `format_type()`, як їх читає адаптер
      ...Object.entries({
        s: "smallint",
        v: "character varying(100)",
        vu: "character varying",
        n: "numeric(12,4)",
        ts: "timestamp with time zone",
        ch: "character(5)",
        d: "app.d",
        arr: "integer[]",
      }).map(([name, type]) => ({ name, type, notNull: false })),
    ],
    uniques: [],
    checks: [],
    foreignKeys: [],
    indexes: [
      {
        name: "u",
        unique,
        method: "btree",
        keys: [{ column: "x" }],
        include: [],
        nullsNotDistinct: false,
      },
    ],
  }
  return { tables: [table], enumTypes: [], units: [] }
}

const UNIQUE = target(true)
const PLAIN = target(false)

const dropConstraint = action("ALTER TABLE app.t DROP CONSTRAINT k", {
  destroys: ["constraint:app.t.k"],
})
const addCheck = action("ALTER TABLE app.t ADD CONSTRAINT k CHECK (x > 0)", {
  produces: ["constraint:app.t.k"],
})
const dropTrigger = action("DROP TRIGGER tr ON app.t", {
  verb: "drop",
  destroys: ["trigger:app.t.tr"],
})

const CASES: [string, EngineAction[], CatalogModel, StepClass[]][] = [
  [
    "dataLoss is destructive",
    [action("ALTER TABLE app.t ALTER c TYPE integer", { dataLoss: true })],
    UNIQUE,
    ["destructive"],
  ],
  [
    "a destroyed column is destructive without dataLoss",
    [
      action("ALTER TABLE app.t DROP COLUMN c", {
        destroys: ["column:app.t.c"],
      }),
    ],
    UNIQUE,
    ["destructive"],
  ],
  [
    "a dropped and recreated sequence stays destructive",
    [
      action("DROP SEQUENCE app.s", {
        verb: "drop",
        destroys: ["sequence:app.s"],
      }),
      action("CREATE SEQUENCE app.s", {
        verb: "create",
        produces: ["sequence:app.s"],
      }),
    ],
    UNIQUE,
    ["destructive", "catalogOnly"],
  ],
  [
    "rewriteRisk is tableRewrite",
    [
      action("ALTER TABLE app.t ALTER x TYPE bigint", {
        rewriteRisk: true,
      }),
    ],
    UNIQUE,
    ["tableRewrite"],
  ],
  [
    "DROP NOT NULL is a relaxation",
    [action("ALTER TABLE app.t ALTER c DROP NOT NULL")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "dropping an index unique in the target is a relaxation",
    [action("DROP INDEX app.u", { verb: "drop", destroys: ["index:app.u"] })],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "dropping a non-unique index is catalogOnly",
    [action("DROP INDEX app.u", { verb: "drop", destroys: ["index:app.u"] })],
    PLAIN,
    ["catalogOnly"],
  ],
  [
    "dropping an index the target model does not know is a relaxation",
    [
      action("DROP INDEX app.unseen", {
        verb: "drop",
        destroys: ["index:app.unseen"],
      }),
    ],
    PLAIN,
    ["relaxation"],
  ],
  [
    "NO FORCE ROW LEVEL SECURITY is a relaxation",
    [action("ALTER TABLE app.t NO FORCE ROW LEVEL SECURITY")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "DISABLE ROW LEVEL SECURITY is a relaxation",
    [action("ALTER TABLE app.t DISABLE ROW LEVEL SECURITY")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "a dropped trigger that is not recreated is a relaxation",
    [dropTrigger],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "a dropped trigger recreated by a later step is catalogOnly",
    [
      dropTrigger,
      action(
        "CREATE TRIGGER tr BEFORE INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.f()",
        { verb: "create", produces: ["trigger:app.t.tr"] }
      ),
    ],
    UNIQUE,
    ["catalogOnly", "catalogOnly"],
  ],
  [
    "DISABLE TRIGGER is a relaxation",
    [action("ALTER TABLE app.t DISABLE TRIGGER tr")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "ADD CONSTRAINT without NOT VALID scans",
    [addCheck],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "ADD CONSTRAINT NOT VALID is catalogOnly",
    [
      action("ALTER TABLE app.t ADD CONSTRAINT k CHECK (x > 0) NOT VALID", {
        produces: ["constraint:app.t.k"],
      }),
    ],
    UNIQUE,
    ["catalogOnly"],
  ],
  [
    "SET NOT NULL scans",
    [action("ALTER TABLE app.t ALTER x SET NOT NULL")],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "VALIDATE CONSTRAINT scans",
    [action("ALTER TABLE app.t VALIDATE CONSTRAINT k")],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "CREATE UNIQUE INDEX on an existing table scans",
    [
      action("CREATE UNIQUE INDEX v ON app.t (x)", {
        verb: "create",
        produces: ["index:app.v"],
      }),
    ],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "CREATE UNIQUE INDEX on a table the plan creates is catalogOnly",
    [
      action("CREATE TABLE app.n (x int)", {
        verb: "create",
        produces: ["table:app.n"],
      }),
      action("CREATE UNIQUE INDEX v ON app.n (x)", {
        verb: "create",
        produces: ["index:app.v"],
      }),
    ],
    UNIQUE,
    ["catalogOnly", "catalogOnly"],
  ],
  [
    "CREATE UNIQUE INDEX on a table the model does not know scans",
    [
      action("CREATE UNIQUE INDEX v ON app.unseen (x)", {
        verb: "create",
        produces: ["index:app.v"],
      }),
    ],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "a dropped constraint recreated later is a replacement",
    [dropConstraint, addCheck],
    UNIQUE,
    ["catalogOnly", "validationScan"],
  ],
  [
    "a dropped constraint that is not recreated is a relaxation",
    [dropConstraint],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "a recreation before the drop is not a replacement",
    [addCheck, dropConstraint],
    UNIQUE,
    ["validationScan", "relaxation"],
  ],
  [
    "a replacement must recreate every destroyed object",
    [
      action("ALTER TABLE app.t DROP CONSTRAINT k", {
        destroys: ["constraint:app.t.k", "constraint:app.t.j"],
      }),
      addCheck,
    ],
    UNIQUE,
    ["relaxation", "validationScan"],
  ],
  [
    "a recreated policy with dataLoss stays destructive",
    [
      action("DROP POLICY p ON app.t", {
        verb: "drop",
        destroys: ["policy:app.t.p"],
        dataLoss: true,
      }),
      action("CREATE POLICY p ON app.t USING (true)", {
        verb: "create",
        produces: ["policy:app.t.p"],
      }),
    ],
    UNIQUE,
    ["destructive", "catalogOnly"],
  ],
  [
    "a dropped then recreated unique index is a replacement",
    [
      action("DROP INDEX app.u", { verb: "drop", destroys: ["index:app.u"] }),
      action("CREATE UNIQUE INDEX u ON app.t (x)", {
        verb: "create",
        produces: ["index:app.u"],
      }),
    ],
    UNIQUE,
    ["catalogOnly", "validationScan"],
  ],
  [
    "ENABLE REPLICA TRIGGER is a relaxation",
    [action("ALTER TABLE app.t ENABLE REPLICA TRIGGER tr")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "ENABLE ALWAYS TRIGGER is catalogOnly",
    [action("ALTER TABLE app.t ENABLE ALWAYS TRIGGER tr")],
    UNIQUE,
    ["catalogOnly"],
  ],
  [
    "ENABLE TRIGGER is catalogOnly",
    [action("ALTER TABLE app.t ENABLE TRIGGER tr")],
    UNIQUE,
    ["catalogOnly"],
  ],
  [
    "ENABLE REPLICA RULE is a relaxation",
    [action("ALTER TABLE app.t ENABLE REPLICA RULE r")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "DISABLE RULE is a relaxation",
    [action("ALTER TABLE app.t DISABLE RULE r")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "a dropped rule that is not recreated is a relaxation",
    [
      action("DROP RULE r ON app.t", {
        verb: "drop",
        destroys: ["rule:app.t.r"],
      }),
    ],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "a dropped rule recreated by a later step is a replacement",
    [
      action("DROP RULE r ON app.t", {
        verb: "drop",
        destroys: ["rule:app.t.r"],
      }),
      action("CREATE RULE r AS ON DELETE TO app.t DO INSTEAD NOTHING", {
        verb: "create",
        produces: ["rule:app.t.r"],
      }),
    ],
    UNIQUE,
    ["catalogOnly", "catalogOnly"],
  ],
  [
    "domain DROP NOT NULL is a relaxation",
    [action("ALTER DOMAIN app.d DROP NOT NULL")],
    UNIQUE,
    ["relaxation"],
  ],
  [
    "domain SET NOT NULL scans",
    [action("ALTER DOMAIN app.d SET NOT NULL")],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "domain VALIDATE CONSTRAINT scans",
    [action("ALTER DOMAIN app.d VALIDATE CONSTRAINT k")],
    UNIQUE,
    ["validationScan"],
  ],
  [
    "a dropped domain constraint is a relaxation",
    [
      action("ALTER DOMAIN app.d DROP CONSTRAINT k", {
        destroys: ["constraint:app.d.k"],
      }),
    ],
    UNIQUE,
    ["relaxation"],
  ],
]

/**
 * Зміна типу колонки. Двигун позначає її `rewriteRisk`; без втрат лишаються
 * лише переходи зі списку, решта — `destructive` (платформна спека §6.6).
 */
const TYPE_CASES: [string, string, StepClass][] = [
  [
    "varchar(100) → varchar(10)",
    "ALTER v TYPE character varying(10)",
    "destructive",
  ],
  [
    "numeric(12,4) → numeric(12,2)",
    "ALTER n TYPE numeric(12,2)",
    "destructive",
  ],
  ["timestamptz → date", "ALTER ts TYPE date", "destructive"],
  ["bpchar → text trims trailing spaces", "ALTER ch TYPE text", "destructive"],
  ["integer → smallint", "ALTER x TYPE smallint", "destructive"],
  [
    "varchar → varchar(10)",
    "ALTER vu TYPE character varying(10)",
    "destructive",
  ],
  [
    "numeric(12,4) → numeric(14,2)",
    "ALTER n TYPE numeric(14,2)",
    "destructive",
  ],
  ["a domain column", "ALTER d TYPE character varying(200)", "destructive"],
  ["an array column", "ALTER arr TYPE bigint[]", "destructive"],
  [
    "a column the source state does not show",
    "ALTER zz TYPE bigint",
    "destructive",
  ],
  ["int2 → int4", "ALTER s TYPE integer", "tableRewrite"],
  ["int2 → int8", "ALTER s TYPE bigint", "tableRewrite"],
  ["int4 → int8", "ALTER x TYPE bigint", "tableRewrite"],
  [
    "varchar(100) → varchar(200)",
    "ALTER v TYPE character varying(200)",
    "tableRewrite",
  ],
  ["varchar(100) → varchar(100)", "ALTER v TYPE varchar(100)", "tableRewrite"],
  ["varchar(100) → varchar", "ALTER v TYPE character varying", "tableRewrite"],
  ["varchar(100) → text", "ALTER v TYPE text", "tableRewrite"],
  ["varchar → text", "ALTER vu TYPE text", "tableRewrite"],
  [
    "numeric(12,4) → numeric(14,4)",
    "ALTER n TYPE numeric(14,4)",
    "tableRewrite",
  ],
  ["numeric(12,4) → numeric", "ALTER n TYPE numeric", "tableRewrite"],
  [
    "a cast of the same column in USING",
    "ALTER s TYPE integer USING s::integer",
    "tableRewrite",
  ],
  [
    "an expression in USING",
    "ALTER s TYPE integer USING (s + 1)",
    "destructive",
  ],
  [
    "a cast of another column in USING",
    "ALTER s TYPE integer USING x::integer",
    "destructive",
  ],
  [
    "a cast to another type in USING",
    "ALTER s TYPE bigint USING s::integer",
    "destructive",
  ],
]

describe("classifySteps", () => {
  it.each(CASES)("%s", (_name, actions, model, classes) => {
    expect(classifySteps(actions, model, parse).map((s) => s.class)).toEqual(
      classes
    )
  })

  it("keeps a replacement a relaxation for the steps named by noReplacement", () => {
    // Наскрізна нумерація: крок двигуна після двох кроків наміру — `s3`
    const steps = classifySteps([dropConstraint, addCheck], UNIQUE, parse, 2, {
      noReplacement: new Set(["s3"]),
    })
    expect(steps.map((s) => [s.id, s.class])).toEqual([
      ["s3", "relaxation"],
      ["s4", "validationScan"],
    ])
    // Інший id у множині виняток не знімає
    expect(
      classifySteps([dropConstraint, addCheck], UNIQUE, parse, 2, {
        noReplacement: new Set(["s1"]),
      })[0]?.class
    ).toBe("catalogOnly")
  })
})

// Перелік правил групи вже просить згоди (спека промоції §8.1): крок просить
// свій дозвіл, щойно робить щось понад назване там
describe("classifySteps of rules the group already lists", () => {
  const judged = {
    notNull: [{ schema: "app", to: { table: "t", column: "c" } }],
    identity: [{ schema: "app", to: { table: "t", column: "x" } }],
    foreignKeys: [{ schema: "app", table: "t", name: "k" }],
    sequences: [
      { schema: "app", name: "s" },
      { schema: "app", name: "s2" },
    ],
    unforced: [{ schema: "app", to: "t" }],
  }
  const NO_FORCE = "ALTER TABLE app.t NO FORCE ROW LEVEL SECURITY"
  const drop = (sql: string) =>
    one(sql, { verb: "drop", destroys: ["sequence:app.s"] })
  const IDENTITY = "ALTER TABLE app.t ALTER COLUMN x DROP IDENTITY"
  /** Двигун каже, що з identity гине її послідовність. */
  const SEQUENCE = { destroys: ["sequence:app.t_x_seq"] }
  const one = (sql: string, over: Partial<EngineAction> = {}) =>
    [action(sql, over)] as EngineAction[]
  const NOT_NULL = "ALTER TABLE app.t ALTER COLUMN c DROP NOT NULL"
  const KEY = "ALTER TABLE app.t DROP CONSTRAINT k"
  it.each<[string, EngineAction[], StepClass]>([
    ["NOT NULL of a listed column", one(NOT_NULL), "catalogOnly"],
    [
      "a listed key",
      one(KEY, { destroys: ["constraint:app.t.k"] }),
      "catalogOnly",
    ],
    [
      "a listed key and another constraint",
      one(`${KEY}, DROP CONSTRAINT k2`),
      "relaxation",
    ],
    [
      "a listed column and another one",
      one(`${NOT_NULL}, ALTER COLUMN x DROP NOT NULL`),
      "relaxation",
    ],
    [
      "a listed column and row level security",
      one(`${NOT_NULL}, DISABLE ROW LEVEL SECURITY`),
      "relaxation",
    ],
    [
      "two statements",
      one(`${NOT_NULL}; DROP POLICY p ON app.t`),
      "relaxation",
    ],
    [
      "another column",
      one("ALTER TABLE app.t ALTER COLUMN cc DROP NOT NULL"),
      "relaxation",
    ],
    [
      "the column of another table",
      one("ALTER TABLE app.tt ALTER COLUMN c DROP NOT NULL"),
      "relaxation",
    ],
    [
      "the table of another schema",
      one("ALTER TABLE crm.t ALTER COLUMN c DROP NOT NULL"),
      "relaxation",
    ],
    [
      "a name without a schema",
      one("ALTER TABLE t ALTER COLUMN c DROP NOT NULL"),
      "relaxation",
    ],
    ["another key", one("ALTER TABLE app.t DROP CONSTRAINT kk"), "relaxation"],
    [
      "the key of another table",
      one("ALTER TABLE app.tt DROP CONSTRAINT k"),
      "relaxation",
    ],
    [
      "the key of another schema",
      one("ALTER TABLE crm.t DROP CONSTRAINT k"),
      "relaxation",
    ],
    ["lost data", one(NOT_NULL, { dataLoss: true }), "destructive"],
    ["NO FORCE of a listed table", one(NO_FORCE), "catalogOnly"],
    [
      "NO FORCE of another table",
      one("ALTER TABLE app.tt NO FORCE ROW LEVEL SECURITY"),
      "relaxation",
    ],
    [
      "NO FORCE of the table of another schema",
      one("ALTER TABLE crm.t NO FORCE ROW LEVEL SECURITY"),
      "relaxation",
    ],
    [
      "DISABLE of a listed table",
      one("ALTER TABLE app.t DISABLE ROW LEVEL SECURITY"),
      "relaxation",
    ],
    [
      "NO FORCE and DISABLE",
      one(`${NO_FORCE}, DISABLE ROW LEVEL SECURITY`),
      "relaxation",
    ],
    ["a listed sequence", drop("DROP SEQUENCE app.s"), "catalogOnly"],
    [
      "two listed sequences",
      drop("DROP SEQUENCE app.s, app.s2"),
      "catalogOnly",
    ],
    ["another sequence", drop("DROP SEQUENCE app.ss"), "destructive"],
    [
      "the sequence of another schema",
      drop("DROP SEQUENCE crm.s"),
      "destructive",
    ],
    ["a sequence without a schema", drop("DROP SEQUENCE s"), "destructive"],
    [
      "a listed sequence and another one",
      drop("DROP SEQUENCE app.s, app.ss"),
      "destructive",
    ],
    [
      "a listed sequence and a table",
      drop("DROP SEQUENCE app.s; DROP TABLE app.t"),
      "destructive",
    ],
    ["a table named as the sequence", drop("DROP TABLE app.s"), "destructive"],
    ["identity of a listed column", one(IDENTITY, SEQUENCE), "catalogOnly"],
    [
      "identity of another column",
      one("ALTER TABLE app.t ALTER COLUMN c DROP IDENTITY", SEQUENCE),
      "destructive",
    ],
    [
      "identity of another table",
      one("ALTER TABLE app.tt ALTER COLUMN x DROP IDENTITY", SEQUENCE),
      "destructive",
    ],
    [
      "identity and NOT NULL of listed columns",
      one(`${IDENTITY}, ALTER COLUMN c DROP NOT NULL`, SEQUENCE),
      "destructive",
    ],
    [
      "identity and a column",
      one(`${IDENTITY}, DROP COLUMN c`, SEQUENCE),
      "destructive",
    ],
  ])("%s", (_name, actions, cls) => {
    expect(
      classifySteps(actions, UNIQUE, parse, 0, { judged }).map((s) => s.class)
    ).toEqual([cls])
  })

  it("asks for a listed key that the platform did not create", () => {
    const classes = (foreign: string[]) =>
      classifySteps(one(KEY), UNIQUE, parse, 0, {
        judged,
        foreign: new Set(foreign),
      }).map((s) => s.class)
    expect(classes(["s1"])).toEqual(["relaxation"])
    expect(classes([])).toEqual(["catalogOnly"])
  })
})

// #1776: зняття, що доступу не відкриває, дозволу не просить
describe("classifySteps of own policies and triggers", () => {
  const policy = (
    name: string,
    using: string,
    o: { mode?: string; command?: string; to?: string; check?: string } = {}
  ) =>
    `CREATE POLICY ${name} ON app.t${o.mode === undefined ? "" : ` AS ${o.mode}`} FOR ${o.command ?? "SELECT"} TO ${o.to ?? "simetra_user"} USING (${using})${o.check === undefined ? "" : ` WITH CHECK (${o.check})`}`
  const trigger = (name: string, fn: string) =>
    `CREATE TRIGGER ${name} BEFORE INSERT ON app.t FOR EACH STATEMENT EXECUTE FUNCTION ${fn}()`
  const model = (...sql: string[]): CatalogModel => ({
    ...PLAIN,
    units: sql.map((text) => {
      const [, kind, name] = /^CREATE (POLICY|TRIGGER) (\S+)/.exec(text)!
      const cls = kind === "POLICY" ? "policy" : "trigger"
      return {
        class: cls,
        identity: `${cls}:app.t.${name!}`,
        schema: "app",
        name: name!,
        sql: text,
      }
    }),
  })
  const drop = (kind: "POLICY" | "TRIGGER", name: string) =>
    action(`DROP ${kind} ${name} ON app.t`, {
      verb: "drop",
      destroys: [`${kind.toLowerCase()}:app.t.${name}`],
    })
  const create = (sql: string) => action(sql, { verb: "create" })
  const SNAPSHOT = "t_simetra_rights_snapshot"
  const MEMBERS = "t_simetra_rights_members_insert"
  const own = (
    target: CatalogModel,
    over: Partial<OwnState> = {}
  ): { own: OwnState } => ({
    own: {
      applied: target,
      desired: model(),
      original: (ref) => ref,
      adopted: new Set(),
      ...over,
    },
  })
  const dropClass = (
    actions: EngineAction[],
    target: CatalogModel,
    o: Parameters<typeof classifySteps>[4] = own(target)
  ) => classifySteps(actions, target, parse, 0, o)[0]!.class

  const OWN = policy("own_a", "a = 1")
  const POLICIES: [string, string[], string[], StepClass][] = [
    ["a permissive policy alone", [OWN], [], "catalogOnly"],
    [
      "a restrictive policy",
      [policy("own_a", "a = 1", { mode: "RESTRICTIVE" })],
      [],
      "relaxation",
    ],
    ["a policy the target does not show", [], [], "relaxation"],
    [
      "a wider policy under another name",
      [OWN],
      [policy("public_read", "true")],
      "relaxation",
    ],
    [
      // Два носії стали одним: `own` має вираз другого з них
      "a new policy with the expression and roles of another old one",
      [OWN, policy("own_b", "b = 1", { to: "simetra_user, simetra_command" })],
      [policy("own", "b = 1")],
      "catalogOnly",
    ],
    [
      "the same expression for more roles",
      [OWN],
      [policy("own", "a = 1", { to: "simetra_user, simetra_anon" })],
      "relaxation",
    ],
    [
      "the same expression for PUBLIC",
      [OWN],
      [policy("own", "a = 1", { to: "PUBLIC" })],
      "relaxation",
    ],
    [
      "the same expression for a role of an old PUBLIC policy",
      [policy("own_a", "a = 1", { to: "PUBLIC" })],
      [policy("own", "a = 1")],
      "catalogOnly",
    ],
    [
      "a wider policy for a role of the dropped PUBLIC policy",
      [policy("own_a", "a = 1", { to: "PUBLIC" })],
      [policy("own", "true")],
      "relaxation",
    ],
    [
      "the expression of an old policy of another command",
      [OWN, policy("upd", "b = 1", { command: "UPDATE" })],
      [policy("own", "b = 1")],
      "relaxation",
    ],
    [
      "the expression of an old restrictive policy",
      [OWN, policy("lim", "b = 1", { mode: "RESTRICTIVE" })],
      [policy("own", "b = 1")],
      "relaxation",
    ],
    [
      "another WITH CHECK",
      [policy("own_a", "a = 1", { command: "UPDATE", check: "a = 1" })],
      [policy("own", "a = 1", { command: "UPDATE", check: "true" })],
      "relaxation",
    ],
    [
      "a wider policy of another command",
      [OWN],
      [policy("upd", "true", { command: "UPDATE" })],
      "catalogOnly",
    ],
    [
      "a wider policy of every command",
      [OWN],
      [policy("every", "true", { command: "ALL" })],
      "relaxation",
    ],
    [
      "a wider policy of another role",
      [OWN],
      [policy("anon", "true", { to: "simetra_anon" })],
      "catalogOnly",
    ],
    [
      "a wider policy of another table",
      [OWN],
      [policy("own", "true").replace("app.t", "app.other")],
      "catalogOnly",
    ],
    [
      "a new restrictive policy",
      [OWN],
      [policy("lim", "true", { mode: "RESTRICTIVE" })],
      "relaxation",
    ],
    [
      "a new restrictive policy with the same expression",
      [OWN],
      [policy("lim", "a = 1", { mode: "RESTRICTIVE" })],
      "relaxation",
    ],
    [
      "a new restrictive policy of another command",
      [OWN],
      [policy("lim", "true", { mode: "RESTRICTIVE", command: "UPDATE" })],
      "catalogOnly",
    ],
    [
      "a restrictive policy recreated under the same name",
      [OWN, policy("lim", "b = 1", { mode: "RESTRICTIVE" })],
      [policy("lim", "true", { mode: "RESTRICTIVE" })],
      "relaxation",
    ],
    [
      "a restrictive policy recreated for another command",
      [OWN, policy("lim", "b = 1", { mode: "RESTRICTIVE" })],
      [policy("lim", "b = 1", { mode: "RESTRICTIVE", command: "UPDATE" })],
      "relaxation",
    ],
    [
      "a restrictive policy altered away from the shared role",
      [
        OWN,
        policy("lim", "b = 1", {
          mode: "RESTRICTIVE",
          to: "simetra_user, simetra_anon",
        }),
      ],
      ["ALTER POLICY lim ON app.t TO simetra_anon"],
      "relaxation",
    ],
    [
      "an altered restrictive policy of another command",
      [OWN, policy("lim", "b = 1", { mode: "RESTRICTIVE", command: "UPDATE" })],
      ["ALTER POLICY lim ON app.t USING (true)"],
      "catalogOnly",
    ],
    [
      "an old policy altered to a wider expression",
      [OWN, policy("other", "b = 1")],
      ["ALTER POLICY other ON app.t USING (true)"],
      "relaxation",
    ],
    [
      "an old policy altered to more roles",
      [OWN, policy("other", "b = 1")],
      ["ALTER POLICY other ON app.t TO simetra_user, simetra_anon"],
      "relaxation",
    ],
    [
      "an old policy altered to fewer roles",
      [OWN, policy("other", "b = 1", { to: "simetra_user, simetra_anon" })],
      ["ALTER POLICY other ON app.t TO simetra_user"],
      "catalogOnly",
    ],
    [
      "an altered policy the target does not show",
      [OWN],
      ["ALTER POLICY other ON app.t TO simetra_user"],
      "relaxation",
    ],
  ]
  it.each(POLICIES)(
    "drops a policy: %s",
    (_name, before, changes, expected) => {
      const target = model(...before)
      const dropped = drop("POLICY", "own_a")
      const other = changes.map(create)
      expect(dropClass([dropped, ...other], target)).toBe(expected)
      // Порядок кроків не важить: ширшу політику план може створити й раніше
      expect(
        classifySteps([...other, dropped], target, parse, 0, own(target)).at(
          -1
        )!.class
      ).toBe(expected)
    }
  )

  it("keeps a foreign policy and a dropped publication condition a relaxation", () => {
    const target = model(OWN)
    for (const key of ["foreign", "conditionalToPlain"] as const)
      expect(
        dropClass([drop("POLICY", "own_a")], target, {
          ...own(target),
          [key]: new Set(["s1"]),
        })
      ).toBe("relaxation")
  })

  it("keeps every drop a relaxation without the own state", () => {
    const target = model(OWN, trigger(SNAPSHOT, `app.${SNAPSHOT}`))
    expect(dropClass([drop("POLICY", "own_a")], target, {})).toBe("relaxation")
    expect(dropClass([drop("TRIGGER", SNAPSHOT)], target, {})).toBe(
      "relaxation"
    )
  })

  const snapshot = trigger(SNAPSHOT, `app.${SNAPSHOT}`)
  const TRIGGERS: [
    string,
    string,
    string | undefined,
    Partial<OwnState>,
    StepClass,
  ][] = [
    ["a rights snapshot", SNAPSHOT, snapshot, {}, "catalogOnly"],
    [
      "an application trigger",
      "audit",
      trigger("audit", "app.audit"),
      {},
      "relaxation",
    ],
    [
      "an application trigger on a platform function",
      "audit",
      trigger("audit", `app.${SNAPSHOT}`),
      {},
      "relaxation",
    ],
    [
      "a platform name on another function",
      SNAPSHOT,
      trigger(SNAPSHOT, "app.audit"),
      {},
      "relaxation",
    ],
    [
      "a platform function in another schema",
      SNAPSHOT,
      trigger(SNAPSHOT, `other.${SNAPSHOT}`),
      {},
      "relaxation",
    ],
    [
      "a guard whose subject outlives it",
      MEMBERS,
      trigger(MEMBERS, `app.${MEMBERS}`),
      {},
      "relaxation",
    ],
    [
      "a trigger the target does not show",
      SNAPSHOT,
      undefined,
      {},
      "relaxation",
    ],
    [
      "a trigger the applied state does not have",
      SNAPSHOT,
      snapshot,
      { applied: model() },
      "relaxation",
    ],
    [
      "a trigger the desired model still has",
      SNAPSHOT,
      snapshot,
      { desired: model(snapshot) },
      "relaxation",
    ],
    [
      "a table that became adopted",
      SNAPSHOT,
      snapshot,
      { adopted: new Set(['["app","t"]']) },
      "relaxation",
    ],
  ]
  it.each(TRIGGERS)(
    "drops a trigger: %s",
    (_name, name, sql, over, expected) => {
      const target = model(...(sql === undefined ? [] : [sql]))
      expect(
        dropClass([drop("TRIGGER", name)], target, own(target, over))
      ).toBe(expected)
    }
  )
})

describe("adoptedTables", () => {
  it("names the tables of adopted objects and no table of a kind", async () => {
    const { model } = await compile(policyDomain(adoptedRegionRelation()))
    const adopted = adoptedTables(model!)
    expect(adopted).toContain('["public","member_region"]')
    expect(adopted).not.toContain('["public","task"]')
  })
})

// #156: зняття об'єкта поза останнім застосованим станом — з дозволом
describe("foreignChanges", () => {
  const ref = (kind: string, name: string, table?: string) => ({
    kind,
    schema: "app",
    ...(table === undefined ? {} : { table }),
    name,
  })
  const drop = (...refs: ReturnType<typeof ref>[]) =>
    action("DROP", {
      verb: "drop",
      destroys: refs.map((r) => `${r.kind}:x`),
      destroyed: refs,
    })
  // Перевизначення на місці: суб'єкт — перший серед вжитих (pg-delta)
  const alter = (...refs: ReturnType<typeof ref>[]) =>
    action("ALTER", {
      consumes: refs.map((r) => `${r.kind}:${r.schema}.${r.name}`),
      consumed: refs,
    })
  // Жива ціль без об'єктів: дія, що створює, — нове створення
  const LIVE: CatalogModel = { tables: [], enumTypes: [], units: [] }
  const applied: CatalogModel = {
    tables: [
      {
        ...UNIQUE.tables[0]!,
        indexes: [
          { name: "t_c_idx", unique: false, keys: [{ column: "c" }] },
        ] as CatalogTable["indexes"],
        checks: [{ name: "t_c_check", expression: "c <> ''" }],
      },
    ],
    enumTypes: [],
    units: [
      {
        class: "trigger",
        identity: "trigger:app.t.tr",
        schema: "app",
        name: "tr",
        sql: "",
      },
      {
        class: "trigger",
        identity: 'trigger:app."T"."Tr"',
        schema: "app",
        name: "Tr",
        sql: "",
      },
      {
        class: "domain",
        identity: "domain:app.d",
        schema: "app",
        name: "d",
        sql: "",
      },
      {
        class: "function",
        identity: "function:app.f()",
        schema: "app",
        name: "f",
        sql: "",
      },
    ],
  }

  it.each([
    ["an index", ref("index", "t_c_idx")],
    ["a constraint", ref("constraint", "t_c_check", "t")],
    ["a trigger", ref("trigger", "tr", "t")],
    // Посилання двигуна — сирі частини, ідентичність одиниці — у лапках
    ["a trigger on a table whose name needs quotes", ref("trigger", "Tr", "T")],
    ["a function", ref("function", "f")],
    // Двигун адресує обмеження домену полем `table` з іменем домену
    ["a constraint of a domain", ref("constraint", "d_check", "d")],
  ])("keeps the exception for %s of the last applied state", (_n, own) => {
    expect(foreignChanges([drop(own)], applied, LIVE, 0)).toEqual(new Set())
  })

  it.each([
    ["an index", ref("index", "other_idx")],
    ["a constraint of another table", ref("constraint", "t_c_check", "u")],
    [
      "a trigger with the same name on another table",
      ref("trigger", "tr", "u"),
    ],
    ["a policy", ref("policy", "p", "t")],
    ["a rule", ref("rule", "r", "t")],
  ])("drops the exception for %s outside it", (_n, foreign) => {
    // Наскрізна нумерація: дія двигуна після двох кроків наміру — `s3`
    expect(foreignChanges([drop(), drop(foreign)], applied, LIVE, 1)).toEqual(
      new Set(["s3"])
    )
  })

  it("maps a reference to the names of the applied state", () => {
    // Намір промоції перейменував таблицю: marker знає її під старим ім'ям
    const renamed = ref("constraint", "t_c_check", "t_new")
    const back = (r: ReturnType<typeof ref>) => ({ ...r, table: "t" })
    expect(foreignChanges([drop(renamed)], applied, LIVE, 0)).toEqual(
      new Set(["s1"])
    )
    expect(foreignChanges([drop(renamed)], applied, LIVE, 0, back)).toEqual(
      new Set()
    )
  })

  it("classifies a foreign drop as a relaxation, recreated or not", () => {
    // Неунікальний індекс сам по собі нічого не послаблює, але чужий — з
    // дозволом; виняток «заміна» для чужого не діє
    const dropIndex = action("DROP INDEX app.other_idx", {
      verb: "drop",
      destroys: ["index:app.other_idx"],
      destroyed: [ref("index", "other_idx")],
    })
    const createIndex = action("CREATE INDEX other_idx ON app.t (x)", {
      verb: "create",
      produces: ["index:app.other_idx"],
    })
    const foreign = foreignChanges([dropIndex, createIndex], applied, LIVE, 0)
    expect(
      classifySteps([dropIndex, createIndex], UNIQUE, parse, 0, {
        foreign,
      }).map((s) => s.class)
    ).toEqual(["relaxation", "catalogOnly"])
    // Без позначки той самий крок — `catalogOnly`
    expect(
      classifySteps([dropIndex, createIndex], UNIQUE, parse).map((s) => s.class)
    ).toEqual(["catalogOnly", "catalogOnly"])
  })

  it("marks an in-place redefinition of a foreign object", () => {
    // Функцію двигун перевизначає `CREATE OR REPLACE`: дія `alter` без
    // produces/destroys, суб'єкт — перший серед вжитих
    expect(
      foreignChanges([alter(ref("function", "g"))], applied, LIVE, 0)
    ).toEqual(new Set(["s1"]))
    expect(
      foreignChanges([alter(ref("policy", "p", "t"))], undefined, LIVE, 0)
    ).toEqual(new Set(["s1"]))
    // Власна функція, чиє тіло читає чужу таблицю: залежність — не суб'єкт
    expect(
      foreignChanges(
        [alter(ref("function", "f"), ref("table", "other"))],
        applied,
        LIVE,
        0
      )
    ).toEqual(new Set())
    expect(
      foreignChanges(
        [alter(ref("trigger", "tr", "t"), ref("function", "g"))],
        applied,
        LIVE,
        0
      )
    ).toEqual(new Set())
  })

  it("leaves an object the same plan creates to its own plan", () => {
    // Новий об'єкт плану (`OWNER TO`, `REVOKE` гігієни після створення)
    const create = action("CREATE FUNCTION app.g()", {
      verb: "create",
      produces: ["function:app.g()"],
      produced: [ref("function", "g")],
    })
    expect(
      foreignChanges([create, alter(ref("function", "g"))], undefined, LIVE, 0)
    ).toEqual(new Set())
    // Суб'єкт без схеми й імені (грант): структурного посилання немає
    expect(
      foreignChanges(
        [
          action("REVOKE", {
            consumes: ["acl:x", "function:app.g()"],
            consumed: [ref("function", "g")],
          }),
        ],
        applied,
        LIVE,
        0
      )
    ).toEqual(new Set())
  })

  it("drops the exception for every object on the first apply", () => {
    expect(
      foreignChanges([drop(ref("index", "t_c_idx"))], undefined, LIVE, 0)
    ).toEqual(new Set(["s1"]))
    // Стовпець — не об'єкт заміни: його клас дає втрата даних
    expect(
      foreignChanges([drop(ref("column", "c", "t"))], undefined, LIVE, 0)
    ).toEqual(new Set())
  })
})

describe("classifySteps types", () => {
  it.each(TYPE_CASES)("type change %s", (_name, change, cls) => {
    const step = action(`ALTER TABLE app.t ${change}`, { rewriteRisk: true })
    expect(classifySteps([step], UNIQUE, parse).map((s) => s.class)).toEqual([
      cls,
    ])
  })

  it("classes a typed table attribute type change by the same rule", () => {
    const step = action(
      "ALTER TYPE app.ct ALTER ATTRIBUTE a TYPE bigint CASCADE"
    )
    expect(classifySteps([step], UNIQUE, parse)[0]?.class).toBe("destructive")
  })

  it("puts a lossy type change above a relaxation in the same statement", () => {
    const step = action(
      "ALTER TABLE app.t ALTER c DROP NOT NULL, ALTER v TYPE character varying(10)"
    )
    expect(classifySteps([step], UNIQUE, parse)[0]?.class).toBe("destructive")
  })

  it("numbers steps in engine order and keeps the engine fields", () => {
    const steps = classifySteps(
      [
        action("ALTER TABLE app.t ALTER x SET NOT NULL", {
          consumes: ["column:app.t.x"],
          lockedTables: [{ schema: "app", name: "t" }],
        }),
        action("ALTER TYPE app.e ADD VALUE 'b'", {
          transactionality: "commitBoundaryAfter",
          lockClass: "shareUpdateExclusive",
        }),
      ],
      UNIQUE,
      parse
    )
    expect(steps).toEqual([
      {
        id: "s1",
        sql: "ALTER TABLE app.t ALTER x SET NOT NULL",
        verb: "alter",
        class: "validationScan",
        lockClass: "accessExclusive",
        transactionality: "transactional",
        newSegmentBefore: false,
        lockedTables: [{ schema: "app", name: "t" }],
        produces: [],
        consumes: ["column:app.t.x"],
        destroys: [],
        produced: [],
        destroyed: [],
        consumed: [],
        dataLoss: false,
        rewriteRisk: false,
        origin: "engine",
        guards: [],
      },
      {
        id: "s2",
        sql: "ALTER TYPE app.e ADD VALUE 'b'",
        verb: "alter",
        class: "catalogOnly",
        lockClass: "shareUpdateExclusive",
        transactionality: "commitBoundaryAfter",
        newSegmentBefore: false,
        lockedTables: [],
        produces: [],
        consumes: [],
        destroys: [],
        produced: [],
        destroyed: [],
        consumed: [],
        dataLoss: false,
        rewriteRisk: false,
        origin: "engine",
        guards: [],
      },
    ])
  })

  it("numbers engine steps after the intent steps", () => {
    const destroyed = [
      { kind: "column", schema: "app", table: "t.x", name: "c.d" },
    ]
    const steps = classifySteps(
      [
        action("ALTER TABLE app.t DROP COLUMN c", {
          destroys: ["column:app.t.c"],
          destroyed,
        }),
        action("ALTER TABLE app.t ALTER x SET NOT NULL"),
      ],
      UNIQUE,
      parse,
      3
    )
    expect(steps.map((s) => s.id)).toEqual(["s4", "s5"])
    expect(steps[0]).toMatchObject({ origin: "engine", guards: [], destroyed })
  })

  it("refuses engine SQL that does not parse", () => {
    expect(() => classifySteps([action("ALTER TABL")], UNIQUE, parse)).toThrow(
      /s1/
    )
  })
})

describe("requiredPermissions", () => {
  it("lists destructive and relaxation steps in order", () => {
    const steps = classifySteps(
      [
        addCheck,
        dropTrigger,
        action("ALTER TABLE app.t DROP COLUMN c", {
          destroys: ["column:app.t.c"],
        }),
        action("ALTER TABLE app.t ENABLE ROW LEVEL SECURITY"),
      ],
      UNIQUE,
      parse
    )
    expect(
      requiredPermissions({ steps, drift: null, permissionItems: [] })
    ).toEqual(["s2", "s3"])
  })

  it("needs nothing for a carrier copy data step", () => {
    // Крок копій лише виводить значення з джерела, тож дозволу не
    // просить; дозвіл — лише для `destructive` і `relaxation`
    const [base] = classifySteps([addCheck], UNIQUE, parse)
    const carriers: PlanStep = {
      ...base!,
      origin: "carriers",
      class: "dataStep",
      lockClass: "shareRowExclusive",
    }
    expect(
      requiredPermissions({
        steps: [carriers],
        drift: null,
        permissionItems: [],
      })
    ).toEqual([])
  })

  it("needs nothing for a replacement", () => {
    expect(
      requiredPermissions({
        steps: classifySteps([dropConstraint, addCheck], UNIQUE, parse),
        drift: null,
        permissionItems: [],
      })
    ).toEqual([])
  })

  it("puts drift first: it is reviewed before the steps", () => {
    expect(
      requiredPermissions({
        steps: classifySteps([dropTrigger], UNIQUE, parse),
        drift: { reason: "drift", sections: ["owner"], paths: [] },
        permissionItems: [],
      })
    ).toEqual(["drift", "s1"])
  })

  it("orders permissions drift, access, delete, remove, then steps", () => {
    // Пункти промоції подано врозсип: порядок задає сам `requiredPermissions`
    const items = (
      [
        "remove:app.b",
        "delete:app.x.x_fkey",
        "access:app.z",
        "remove:app.a",
        "access:app.a",
        "delete:app.a.a_fkey",
      ] as const
    ).map((token) => ({ token, summary: [] }))
    expect(
      requiredPermissions({
        steps: classifySteps([dropTrigger], UNIQUE, parse),
        drift: { reason: "drift", sections: ["owner"], paths: [] },
        permissionItems: items,
      })
    ).toEqual([
      "drift",
      "access:app.a",
      "access:app.z",
      "delete:app.a.a_fkey",
      "delete:app.x.x_fkey",
      "remove:app.a",
      "remove:app.b",
      "s1",
    ])
  })
})

describe("lintSteps", () => {
  const lint = (...actions: EngineAction[]) =>
    lintSteps(classifySteps(actions, UNIQUE, parse), parse).map((d) => ({
      code: d.code,
      severity: d.severity,
      params: d.params,
    }))

  it("refuses DROP … CASCADE", () => {
    expect(
      lint(
        action("DROP TABLE app.t CASCADE", {
          verb: "drop",
          destroys: ["table:app.t"],
        })
      )
    ).toEqual([
      {
        code: "apply.cascade",
        severity: "error",
        params: { step: "s1", verb: "DROP TABLE" },
      },
    ])
  })

  it("refuses CASCADE inside ALTER TABLE", () => {
    expect(
      lint(
        addCheck,
        action("ALTER TABLE app.t DROP CONSTRAINT k CASCADE", {
          destroys: ["constraint:app.t.k"],
        })
      )
    ).toEqual([
      {
        code: "apply.cascade",
        severity: "error",
        params: { step: "s2", verb: "ALTER TABLE … DROP CONSTRAINT" },
      },
    ])
  })

  const CASCADE_REFUSED: [string, string][] = [
    ["ALTER TABLE app.t DROP COLUMN c CASCADE", "ALTER TABLE … DROP COLUMN"],
    [
      "ALTER TYPE app.ct DROP ATTRIBUTE a CASCADE",
      "ALTER TYPE … DROP ATTRIBUTE",
    ],
    [
      "ALTER DOMAIN app.d DROP CONSTRAINT k CASCADE",
      "ALTER DOMAIN … DROP CONSTRAINT",
    ],
    ["DROP OWNED BY r CASCADE", "DROP OWNED"],
    ["TRUNCATE app.t CASCADE", "TRUNCATE"],
    ["REVOKE SELECT ON app.t FROM r CASCADE", "REVOKE"],
    ["REVOKE r FROM u CASCADE", "REVOKE ROLE"],
    ["REVOKE ADMIN OPTION FOR r FROM u CASCADE", "REVOKE ROLE"],
  ]

  it.each(CASCADE_REFUSED)("refuses %s", (sql, verb) => {
    expect(lint(action(sql))).toEqual([
      {
        code: "apply.cascade",
        severity: "error",
        params: { step: "s1", verb },
      },
    ])
  })

  // CASCADE тут не знищує, а поширює зміну на типізовані таблиці; зміну типу
  // атрибута класифікує правило зміни типу колонки
  it.each([
    "ALTER TYPE app.ct ADD ATTRIBUTE b integer CASCADE",
    "ALTER TYPE app.ct RENAME ATTRIBUTE a TO b CASCADE",
    "ALTER TYPE app.ct ALTER ATTRIBUTE a TYPE bigint CASCADE",
  ])("lets %s through", (sql) => {
    expect(lint(action(sql))).toEqual([])
  })

  it("reads CASCADE from the tree, not the text", () => {
    expect(
      lint(action("COMMENT ON TABLE app.t IS 'DROP TABLE x CASCADE'"))
    ).toEqual([])
  })

  it("refuses a non-transactional step", () => {
    expect(
      lint(
        action("CREATE INDEX CONCURRENTLY v ON app.t (x)", {
          verb: "create",
          transactionality: "nonTransactional",
        })
      )
    ).toEqual([
      {
        code: "apply.non-transactional",
        severity: "error",
        params: { step: "s1" },
      },
    ])
  })

  it("refuses a step that needs a commit before it", () => {
    expect(
      lint(
        action("ALTER TYPE app.e ADD VALUE 'b'", {
          transactionality: "commitBoundaryAfter",
        }),
        action("ALTER TABLE app.t ALTER x SET DEFAULT 1", {
          newSegmentBefore: true,
        })
      )
    ).toEqual([
      {
        code: "apply.commit-boundary",
        severity: "error",
        params: { step: "s2" },
      },
    ])
  })

  it("keeps a commit boundary without a consumer in the transaction", () => {
    expect(
      lint(
        action("ALTER TYPE app.e ADD VALUE 'b'", {
          transactionality: "commitBoundaryAfter",
        })
      )
    ).toEqual([])
  })

  it("speaks English in the message", () => {
    const [diagnostic] = lintSteps(
      classifySteps(
        [action("DROP TABLE app.t CASCADE", { destroys: ["table:app.t"] })],
        UNIQUE,
        parse
      ),
      parse
    )
    expect(diagnostic?.message).toMatch(/s1/)
    expect(diagnostic?.message).toMatch(/DROP TABLE/)
    expect(diagnostic?.message).toMatch(/CASCADE/)
  })
})

describe("checkPermissions", () => {
  const steps = () =>
    classifySteps(
      [
        action("ALTER TABLE app.t DROP COLUMN c", {
          destroys: ["column:app.t.c"],
        }),
        action("ALTER TABLE app.t ENABLE ROW LEVEL SECURITY"),
        dropTrigger,
      ],
      UNIQUE,
      parse
    )
  const DRIFT: DriftReport = {
    reason: "drift",
    sections: ["owner"],
    paths: [],
  }
  const check = (allow: string[], drift: DriftReport | null = null) =>
    checkPermissions({ steps: steps(), drift, permissionItems: [] }, allow).map(
      (d) => ({
        code: d.code,
        severity: d.severity,
        params: d.params,
      })
    )

  it("passes when every step that needs permission is allowed", () => {
    expect(check(["s1", "s3"])).toEqual([])
  })

  it("refuses a destructive step without permission", () => {
    expect(check(["s3"])).toEqual([
      {
        code: "apply.permission-required",
        severity: "error",
        params: { items: "s1" },
      },
    ])
  })

  it("lists every missing permission in one diagnostic", () => {
    expect(check([])).toEqual([
      {
        code: "apply.permission-required",
        severity: "error",
        params: { items: "s1, s3" },
      },
    ])
  })

  it("refuses an id the plan does not have", () => {
    expect(check(["s1", "s3", "s9"])).toEqual([
      {
        code: "apply.permission-unknown",
        severity: "error",
        params: { items: "s9" },
      },
    ])
  })

  it("refuses an id of a catalogOnly step", () => {
    expect(steps()[1]?.class).toBe("catalogOnly")
    expect(check(["s1", "s2", "s3"])).toEqual([
      {
        code: "apply.permission-unknown",
        severity: "error",
        params: { items: "s2" },
      },
    ])
  })

  it("refuses a plan with drift until drift is allowed", () => {
    expect(check(["s1", "s3"], DRIFT)).toEqual([
      {
        code: "apply.permission-required",
        severity: "error",
        params: { items: "drift" },
      },
    ])
    expect(check(["drift", "s1", "s3"], DRIFT)).toEqual([])
  })

  it("lists drift with the missing steps", () => {
    expect(check([], DRIFT)).toEqual([
      {
        code: "apply.permission-required",
        severity: "error",
        params: { items: "drift, s1, s3" },
      },
    ])
  })

  describe("with promotion items", () => {
    const permissionItems: PermissionItem[] = [
      { token: "delete:app.items.items_group_fkey", summary: [] },
      { token: "access:app.items", summary: [] },
    ]
    it("names the right and the token of a missing access item, and only of it", () => {
      const items: PermissionItem[] = [
        {
          token: "access:function:app.f",
          summary: ["grants EXECUTE on function app.f(integer) to public"],
        },
        { token: "access:app.items", summary: ["missing policy:app.items.p"] },
        { token: "remove:app.items", summary: ["Items#comment"] },
      ]
      expect(
        checkPermissions(
          { steps: steps(), drift: null, permissionItems: items },
          ["access:app.items", "s1"]
        ).map((d) => d.params)
      ).toEqual([
        {
          items: "access:function:app.f, remove:app.items, s3",
          access: "grants EXECUTE on function app.f(integer) to public",
          allow: "access:function:app.f",
        },
      ])
    })

    it("gives a list instead of --allow when a missing token has a comma", () => {
      const items: PermissionItem[] = [
        { token: 'update:app."a,b".fk', summary: ["x"] },
      ]
      expect(
        checkPermissions({ steps: [], drift: null, permissionItems: items }, [])
      ).toMatchObject([
        {
          params: {
            items: 'update:app."a,b".fk',
            allowList: '["update:app.\\"a,b\\".fk"]',
          },
        },
      ])
    })

    const checkPromotion = (allow: string[]) =>
      checkPermissions(
        { steps: steps(), drift: null, permissionItems },
        allow
      ).map((d) => ({ code: d.code, params: d.params }))

    it("requires every access and delete token", () => {
      expect(checkPromotion(["s1", "s3"])).toEqual([
        {
          code: "apply.permission-required",
          params: {
            items: "access:app.items, delete:app.items.items_group_fkey",
          },
        },
      ])
      expect(checkPromotion(["s1", "s3", "access:app.items"])).toEqual([
        {
          code: "apply.permission-required",
          params: { items: "delete:app.items.items_group_fkey" },
        },
      ])
      expect(
        checkPromotion([
          "s1",
          "s3",
          "access:app.items",
          "delete:app.items.items_group_fkey",
        ])
      ).toEqual([])
    })

    it("refuses an access token the plan does not need", () => {
      const all = [
        "s1",
        "s3",
        "access:app.items",
        "delete:app.items.items_group_fkey",
      ]
      expect(checkPromotion([...all, "access:app.other"])).toEqual([
        {
          code: "apply.permission-unknown",
          params: { items: "access:app.other" },
        },
      ])
      // Без секції промоції жоден токен промоції не потрібен
      expect(check(["s1", "s3", "remove:app.items"])).toEqual([
        {
          code: "apply.permission-unknown",
          severity: "error",
          params: { items: "remove:app.items" },
        },
      ])
    })
  })

  it("refuses allowing drift on a plan without drift", () => {
    expect(check(["drift", "s1", "s3"])).toEqual([
      {
        code: "apply.permission-unknown",
        severity: "error",
        params: { items: "drift" },
      },
    ])
  })
})

// Р-D1-14: умовний `publicRead` → рядковий — окремий дозвіл за id кроку
describe("conditionalToPlain", () => {
  const policyRef = {
    kind: "policy",
    schema: "app",
    table: "items",
    name: "items_public_read",
  }
  const column = (name: string) => ({
    name,
    type: "boolean",
    notNull: true,
  })
  const itemsTable = (...names: string[]): CatalogTable => ({
    ...UNIQUE.tables[0]!,
    name: "items",
    columns: names.map(column),
    indexes: [],
  })
  const appliedWith = (using: string, ...extra: string[]): CatalogModel => ({
    tables: [itemsTable("published", "deletion_mark", ...extra)],
    enumTypes: [],
    units: [
      {
        class: "policy",
        identity: "policy:app.items.items_public_read",
        schema: "app",
        name: "items_public_read",
        sql: `CREATE POLICY items_public_read ON app.items AS PERMISSIVE FOR SELECT TO simetra_anon USING (${using});`,
      },
    ],
  })
  const CONDITIONAL = appliedWith("published AND NOT deletion_mark")
  const alter = (using: string) =>
    action(`ALTER POLICY items_public_read ON app.items USING (${using})`, {
      consumes: ["policy:app.items.items_public_read"],
      consumed: [policyRef],
    })
  const dropColumn = (name: string) =>
    action(`ALTER TABLE app.items DROP COLUMN ${name}`, {
      destroys: [`column:app.items.${name}`],
      destroyed: [{ kind: "column", schema: "app", table: "items", name }],
      dataLoss: true,
    })

  it("flags the step that leaves the policy without the condition", () => {
    expect(conditionalToPlain([alter("true")], CONDITIONAL, 0)).toEqual(
      new Set(["s1"])
    )
  })

  it("flags a re-created policy (drop and create) and numbers through the offset", () => {
    const create = action(
      "CREATE POLICY items_public_read ON app.items AS PERMISSIVE FOR SELECT TO simetra_anon USING (true);",
      {
        verb: "create",
        produces: ["policy:app.items.items_public_read"],
        produced: [policyRef],
      }
    )
    expect(conditionalToPlain([create], CONDITIONAL, 2)).toEqual(
      new Set(["s3"])
    )
  })

  it("flags it when an attribute physically named `published` appears in the same change", () => {
    // Колонка лишається (жодного DROP COLUMN), а умова зникає лише з політики
    const add = action("ALTER TABLE app.items ADD COLUMN published boolean", {
      produces: ["column:app.items.published"],
      produced: [
        { kind: "column", schema: "app", table: "items", name: "published" },
      ],
    })
    expect(conditionalToPlain([add, alter("true")], CONDITIONAL, 0)).toEqual(
      new Set(["s2"])
    )
  })

  it("does not flag a policy that keeps a condition, an open policy, or a table without one", () => {
    expect(conditionalToPlain([alter("published")], CONDITIONAL, 0)).toEqual(
      new Set()
    )
    expect(conditionalToPlain([alter("true")], appliedWith("true"), 0)).toEqual(
      new Set()
    )
    expect(conditionalToPlain([alter("true")], undefined, 0)).toEqual(new Set())
  })

  it.each([
    ["current_user_id", '(SELECT "simetra"."current_user_id"()) IS NOT NULL'],
    ["simetra", '(SELECT "simetra"."current_user_id"()) IS NOT NULL'],
    [
      "current_user_id",
      " ( SELECT simetra.current_user_id() AS current_user_id) IS NOT NULL",
    ],
  ])(
    "flags the authenticated form on a table with a `%s` column (%s)",
    (extra, using) => {
      const applied = appliedWith("published AND NOT deletion_mark", extra)
      expect(conditionalToPlain([alter(using)], applied, 0)).toEqual(
        new Set(["s1"])
      )
    }
  )

  it("gives a permission separate from the column drop", () => {
    const actions = [alter("true"), dropColumn("published")]
    const conditional = conditionalToPlain(actions, CONDITIONAL, 0)
    const steps = classifySteps(actions, CONDITIONAL, parse, 0, {
      conditionalToPlain: conditional,
    })
    expect(steps.map((s) => [s.id, s.class])).toEqual([
      ["s1", "relaxation"],
      ["s2", "destructive"],
    ])
    expect(steps[1]!.dataLoss).toBe(true)
    const subject = { steps, drift: null, permissionItems: [] }
    expect(requiredPermissions(subject)).toEqual(["s1", "s2"])
    // Дозвіл на видалення колонки не відкриває кроку політики
    expect(checkPermissions(subject, ["s2"])).toMatchObject([
      {
        code: "apply.permission-required",
        severity: "error",
        params: { items: "s1" },
      },
    ])
    expect(checkPermissions(subject, ["s1", "s2"])).toEqual([])
  })

  it("keeps disabling the condition by dropping the column a destructive step with data loss", () => {
    const [step] = classifySteps(
      [dropColumn("published")],
      CONDITIONAL,
      parse,
      0
    )
    expect(step).toMatchObject({ class: "destructive", dataLoss: true })
    expect(
      requiredPermissions({ steps: [step!], drift: null, permissionItems: [] })
    ).toEqual(["s1"])
  })
})
