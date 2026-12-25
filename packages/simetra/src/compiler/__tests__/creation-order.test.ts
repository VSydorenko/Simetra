import { describe, expect, it } from "vitest"
import { SIGNAL_OUTBOX } from "simetra/model"
import { compile, unitIdentity, type CompileResult } from "simetra/compiler"
import {
  textCalls,
  unitCalls,
  unitRelations,
  unitTypes,
} from "../sql/dependencies"
import { loadSqlParser } from "../sql/parse"
import { withoutLocations } from "../sql/units"
import {
  compileRights,
  policyDomain,
  withRoles,
  writeRoles,
} from "./fixtures/rights"
import {
  expectClean,
  acceptDebt,
  catalog,
  customTable,
  isRichTextEmptinessUnit,
  metaFiles,
  organization,
  project,
  salesDocument,
  scopedProject,
  uuid,
} from "./helpers"

const MISC = "sql/public/misc.sql"
const CODES = "custom-tables/Codes/Codes.meta.json"

/** Прийнята таблиця `public.codes` з колонками понад `id`. */
function codes(
  columns: Record<string, unknown>[],
  overrides: Record<string, unknown> = {}
) {
  return customTable("Codes", {
    columns: [
      {
        id: uuid(9001),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      ...columns,
    ],
    ...overrides,
  })
}

// Лічильник, а не ознака імені: кожна колонка отримує свій id.
let nextColumnId = 9100
function column(name: string, overrides: Record<string, unknown>) {
  nextColumnId += 1
  return {
    id: uuid(nextColumnId),
    name,
    physicalName: name,
    type: "Text",
    ...overrides,
  }
}

/** Предмет — порядок створення, а не ратчет: увесь борг фікстури прийнято. */
async function compileWith(
  entries: Record<string, unknown>
): Promise<CompileResult> {
  return compile(
    await acceptDebt(metaFiles({ "project.meta.json": project(), ...entries }))
  )
}

/** Порядок створення як рядки: таблиці й енам-типи з префіксом, одиниці — ідентичність. */
async function order(entries: Record<string, unknown>): Promise<string[]> {
  const result = await compileWith(entries)
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  // Outbox сигналів, таблиці нумерації й функція порожності `RichText` є в
  // кожному проєкті; їх звіряють signal-outbox.test.ts і platform-layer.test.ts.
  const outbox = new Set([
    `table:${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`,
    "table:simetra.number_counters",
    "table:simetra.numbers",
    ...result
      .model!.sqlUnits.filter(
        (u) =>
          u.generator === "signalOutbox" ||
          u.generator === "storage" ||
          isRichTextEmptinessUnit(u)
      )
      .map((u) => u.identity),
  ])
  return result
    .model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    .filter((id) => !id.includes("simetra.row_version") && !outbox.has(id))
}

/** Кожна пара `[раніше, пізніше]` стоїть у порядку саме так. */
function expectBefore(list: string[], pairs: [string, string][]): void {
  for (const [first, second] of pairs) {
    expect(list).toContain(first)
    expect(list).toContain(second)
    expect(list.indexOf(first), `${first} before ${second}`).toBeLessThan(
      list.indexOf(second)
    )
  }
}

const isTable = (id: string): boolean => id.startsWith("table:")

const PLPGSQL = "LANGUAGE plpgsql AS $$ begin return null; end $$"

describe("creation order", () => {
  it("custom table default calls a unit function", async () => {
    // Без ребра таблиця йшла б першою: таблиці передують одиницям у tie-break.
    const list = await order({
      [CODES]: codes([column("code", { default: "public.next_code()" })]),
      [MISC]: `CREATE FUNCTION public.next_code() RETURNS text ${PLPGSQL};`,
    })
    expect(list).toEqual(["function:public.next_code()", "table:public.codes"])
  })

  it("view after its tables and functions", async () => {
    // Схема `a` у tie-break іде раніше за `z`, тож без ребер в'юха стояла б
    // перед функціями, а таблиця, що чекає `z.next_code`, — після в'юхи.
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })]),
      [MISC]:
        "CREATE VIEW a.v AS SELECT z.g() AS g, c.code FROM public.codes c;\n" +
        `CREATE FUNCTION z.g() RETURNS text ${PLPGSQL};\n` +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["function:z.next_code()", "table:public.codes"],
      ["table:public.codes", "view:a.v"],
      ["function:z.g()", "view:a.v"],
    ])
  })

  it("trigger after table and function", async () => {
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })]),
      [MISC]:
        "CREATE TRIGGER trg BEFORE INSERT ON public.codes FOR EACH ROW EXECUTE FUNCTION z.on_insert();\n" +
        `CREATE FUNCTION z.on_insert() RETURNS trigger ${PLPGSQL};\n` +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["table:public.codes", "trigger:public.codes.trg"],
      ["function:z.on_insert()", "trigger:public.codes.trg"],
    ])
  })

  it("the platform layer follows users and identities; membership follows current_user_id", async () => {
    // Тіла plpgsql граф не читає: функції шару несуть явні ребра, тригер на
    // таблиці провайдера йде після своєї функції, а sql-функція членства —
    // після `simetra.current_user_id()` з аналізу свого тіла.
    const result = await compile(
      metaFiles({
        "project.meta.json": project({
          scopeKinds: [
            {
              id: uuid(9300),
              name: "org",
              physicalName: "org_id",
              root: { object: { kind: "Catalog", name: "Organization" } },
              setFunction: "membership",
            },
          ],
        }),
        "catalogs/Organization/Organization.meta.json": catalog(
          "Organization",
          { scope: "org" }
        ),
        "catalogs/Users/Users.meta.json": catalog("Users", {
          role: "users",
          scope: "none",
        }),
        "catalogs/OrgMember/OrgMember.meta.json": catalog("OrgMember", {
          scope: "org",
          membership: { user: "user" },
          attributes: [
            {
              id: uuid(9301),
              name: "user",
              physicalName: "user_id",
              type: "Ref",
              ref: { kind: "Catalog", name: "Users" },
            },
          ],
        }),
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const list = result.model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    const currentUser = "function:simetra.current_user_id()"
    const provision = "function:simetra.provision_user(text,text,uuid,text)"
    const onCreated = "function:simetra.on_auth_user_created()"
    const trigger = 'trigger:better_auth."user".simetra_provision_user'
    expectBefore(list, [
      ["table:public.users", currentUser],
      ["table:simetra.identities", currentUser],
      ["table:public.users", provision],
      ["table:simetra.identities", provision],
      [provision, onCreated],
      [onCreated, trigger],
      ["table:public.users", trigger],
      ["table:simetra.identities", trigger],
      [currentUser, "function:public.org_member_member_scopes()"],
      [currentUser, "function:public.org_member_my_member(uuid)"],
    ])
  })

  it("creates rights functions after the catalogs they read", async () => {
    // Postgres перевіряє тіло `LANGUAGE sql` під час створення: таблиці й
    // функції, які воно називає, мусять уже існувати.
    const result = await compileRights(withRoles())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const list = result.model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    // Тіло `rights_mine` — у живому варіанті (SQL); сама `rights_mine` зі
    // знімком — диспетчер plpgsql, чиї імена Postgres зв'язує під час
    // виконання. Функції множини — SQL над парою `rights_mine(text, text)`.
    const live = "function:simetra.rights_mine_live()"
    const pair = "function:simetra.rights_mine(text,text)"
    expectBefore(list, [
      ["table:public.org_role_assignments", live],
      ["table:public.org_roles_delta", live],
      ["function:simetra.rights_my_scopes_live()", live],
      ["function:simetra.rights_projection()", live],
      [pair, "function:simetra.has_right(text,text,text,uuid)"],
      [pair, "function:simetra.rights_any(text,text)"],
    ])
  })

  it("creates the command parser before the surfaces that call it", async () => {
    // Тіла plpgsql граф не читає, а сортування за ідентичністю ставить
    // `command_action` раніше за `command_parsed`: порядок дають явні ребра.
    const result = await compileRights(withRoles())
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const list = result.model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    const parsed = "function:simetra.command_parsed(bool)"
    expectBefore(
      list,
      [
        "function:simetra.command_action()",
        "function:simetra.command_root(text)",
        "function:simetra.command_current()",
      ].map((surface): [string, string] => [parsed, surface])
    )
  })

  it("creates carrier propagation triggers after their function and the dependent tables", async () => {
    // Тіла plpgsql граф не читає: залежні таблиці тіла — явні ребра `requires`.
    const result = await compileRights(policyDomain())
    expectClean(result)
    const list = result.model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    const fn = "function:public.task_simetra_carriers_out()"
    const triggers = [
      "trigger:public.task.task_simetra_carriers_out",
      "trigger:public.task.task_simetra_carriers_out_insert",
    ]
    expectBefore(list, [
      ["table:public.task_checklist", fn],
      ["table:public.task_comment", fn],
      ...triggers.map((t): [string, string] => [fn, t]),
    ])
    // Таблиці й так ідуть раніше за одиниці (tie-break), тож ребра тіла
    // перевіряються й прямо.
    expect(
      result.model!.sqlUnits.find((u) => u.identity === fn)?.requires
    ).toEqual(
      ["task_checklist", "task_comment", "task_report"].map((name) => ({
        type: "table",
        schema: "public",
        name,
      }))
    )
  })

  it("creates the effects function after the context function and the owner table", async () => {
    // Тіла plpgsql граф не читає: функцію контексту й таблицю власника рядка
    // ТЧ тригер ефектів називає явними ребрами `requires`.
    const result = await compileRights(policyDomain(writeRoles()))
    expectClean(result)
    const list = result.model!.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    const current = "function:simetra.command_current()"
    const section = "function:public.task_checklist_simetra_effects()"
    const main = "function:public.task_simetra_effects()"
    expectBefore(list, [
      [current, main],
      [current, section],
      [section, "trigger:public.task_checklist.task_checklist_simetra_effects"],
      [
        section,
        "trigger:public.task_checklist.task_checklist_simetra_effects_update",
      ],
      [main, "trigger:public.task.task_simetra_effects"],
    ])
    const requires = (identity: string) =>
      result.model!.sqlUnits.find((u) => u.identity === identity)?.requires
    expect(requires(section)).toEqual([
      { type: "table", schema: "public", name: "task" },
      { type: "unit", identity: current },
    ])
    expect(requires(main)).toEqual([{ type: "unit", identity: current }])
  })

  it("extensions come before everything", async () => {
    const list = await order({
      "pg-enums/Status/Status.meta.json": {
        id: uuid(9200),
        kind: "PgEnum",
        name: "Status",
        physicalName: "status",
        values: ["new", "done"],
      },
      [CODES]: codes([
        column("ref", {
          type: "UUID",
          default: "gen_random_uuid()",
        }),
      ]),
      [MISC]: 'CREATE EXTENSION "uuid-ossp" SCHEMA extensions;',
    })
    expect(list).toEqual([
      'extension:"uuid-ossp"',
      "enumType:public.status",
      "table:public.codes",
    ])
  })

  it("schema default privileges come before the objects of their schema", async () => {
    const list = await order({
      [CODES]: codes([], { rowLevelSecurity: "enabled" }),
      [MISC]: [
        "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT id FROM public.codes;",
        "CREATE SEQUENCE public.a_seq;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE simetra_owner IN SCHEMA public GRANT SELECT ON TABLES TO simetra_anon;",
      ].join("\n"),
    })
    expect(list).toEqual([
      "defaultPrivileges:simetra_owner:public:table:grant:simetra_anon:select",
      "table:public.codes",
      "policy:public.codes.codes_act_closed",
      "sequence:public.a_seq",
      "view:public.v",
    ])
  })

  it("default privileges of another schema do not pull its neighbours", async () => {
    const list = await order({
      [CODES]: codes([]),
      [MISC]:
        "ALTER DEFAULT PRIVILEGES FOR ROLE simetra_owner IN SCHEMA z GRANT SELECT ON TABLES TO simetra_anon;\nCREATE SEQUENCE z.s;",
    })
    expect(list).toEqual([
      "table:public.codes",
      "defaultPrivileges:simetra_owner:z:table:grant:simetra_anon:select",
      "sequence:z.s",
    ])
  })

  it("global default privileges come first after extensions", async () => {
    const list = await order({
      [CODES]: codes([]),
      [MISC]: [
        "CREATE SEQUENCE z.s;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE simetra_owner REVOKE SELECT ON TABLES FROM simetra_anon;",
        'CREATE EXTENSION "uuid-ossp" SCHEMA extensions;',
      ].join("\n"),
    })
    expect(list).toEqual([
      'extension:"uuid-ossp"',
      "defaultPrivileges:simetra_owner::table:revoke:simetra_anon:select",
      "table:public.codes",
      "sequence:z.s",
    ])
  })

  it("domain and sequence before the table", async () => {
    const list = await order({
      [CODES]: codes([
        column("code", { type: "Raw", pgType: "z.code" }),
        column("num", { type: "BigInt", default: "nextval('z.s')" }),
      ]),
      [MISC]: "CREATE DOMAIN z.code AS text;\nCREATE SEQUENCE z.s;",
    })
    expect(list).toEqual([
      "domain:z.code",
      "sequence:z.s",
      "table:public.codes",
    ])
  })

  it("domain column alone orders the domain first", async () => {
    // Без ребра таблиця йшла б першою: таблиці передують одиницям у tie-break.
    const list = await order({
      [CODES]: codes([column("code", { type: "Raw", pgType: "z.code" })]),
      [MISC]: "CREATE DOMAIN z.code AS text;",
    })
    expect(list).toEqual(["domain:z.code", "table:public.codes"])
  })

  it("composite type column", async () => {
    // Складений тип моделі — тип рядка таблиці: колонка такого типу ставить
    // таблицю-тип першою, хоч tie-break за іменем поставив би її другою.
    const list = await order({
      [CODES]: codes([column("pair", { type: "Raw", pgType: "public.zzz" })]),
      "custom-tables/Zzz/Zzz.meta.json": customTable("Zzz", {
        physicalName: "zzz",
      }),
    })
    expect(list).toEqual(["table:public.zzz", "table:public.codes"])
    // Окремий складений тип `.sql` не описує: це не клас SQL-одиниць (§8.3).
    const result = await compileWith({
      [CODES]: codes([column("pair", { type: "Raw", pgType: "z.pair" })]),
      [MISC]: "CREATE TYPE z.pair AS (a int, b int);",
    })
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "sql.statement-not-allowed",
    ])
  })

  it("table default reading its own table through a sql function is a cycle", async () => {
    const result = await compileWith({
      [CODES]: codes([column("code", { default: "public.next_code()" })]),
      [MISC]:
        "CREATE FUNCTION public.next_code() RETURNS text LANGUAGE sql AS $$ select max(code) from public.codes $$;",
    })
    expect(result.ok).toBe(false)
    expect(result.model).toBeUndefined()
    const cycles = result.diagnostics.filter(
      (d) => d.code === "sql.dependency-cycle"
    )
    expect(cycles).toHaveLength(1)
    expect(cycles[0]).toMatchObject({
      severity: "error",
      file: MISC,
      pointer: "",
      params: { identity: "function:public.next_code()" },
    })
    expect(cycles[0]!.params!.cycle).toContain("function:public.next_code()")
    expect(cycles[0]!.params!.cycle).toContain("table:public.codes")
  })

  // Ключі імен графа — за правилом ідентичності (спека П2 §3): `"a.b".c` і
  // `a."b.c"` — дві таблиці, і посилання на одну не дає ребра до другої;
  // сирий ключ `a.b.c` дав би хибний цикл.
  it("tables across a quoted dot are two nodes without a false edge", async () => {
    const list = await order({
      [CODES]: codes([column("code", { default: "z.f()" })], {
        schema: "a",
        physicalName: "b.c",
      }),
      "custom-tables/Other/Other.meta.json": customTable("Other", {
        schema: "a.b",
        physicalName: "c",
      }),
      "sql/z/x.sql":
        'CREATE FUNCTION z.f() RETURNS text LANGUAGE sql AS $$ select max(id::text) from "a.b".c $$;',
    })
    expectBefore(list, [
      ['table:"a.b".c', "function:z.f()"],
      ["function:z.f()", 'table:a."b.c"'],
    ])
  })

  // Посилання на ім'я в лапках резолвиться тим самим правилом, що й
  // реєстрація: інакше ребро зникло б, і функція стала б перед в'юхою.
  it("a reference to a view named in quotes orders the view first", async () => {
    const list = await order({
      [MISC]:
        'CREATE FUNCTION public.g() RETURNS int LANGUAGE sql AS $$ select x from public."V" $$;\n' +
        'CREATE FUNCTION public.h() RETURNS int LANGUAGE sql SET search_path = public AS $$ select x from "V" $$;\n' +
        'CREATE VIEW public."V" AS SELECT 1 AS x;',
    })
    expectBefore(list, [
      ['view:public."V"', "function:public.g()"],
      ['view:public."V"', "function:public.h()"],
    ])
  })

  // Голе ім'я `"a.b"` і кваліфіковане `a.b` — різні ключі одного індексу.
  it("a bare dotted table name does not answer a qualified reference", async () => {
    const list = await order({
      [CODES]: codes([column("code", { default: "z.f()" })], {
        schema: "x",
        physicalName: "a.b",
      }),
      "custom-tables/Other/Other.meta.json": customTable("Other", {
        schema: "a",
        physicalName: "b",
      }),
      "sql/z/x.sql":
        "CREATE FUNCTION z.f() RETURNS text LANGUAGE sql AS $$ select max(id::text) from a.b $$;",
    })
    expectBefore(list, [
      ["table:a.b", "function:z.f()"],
      ["function:z.f()", 'table:x."a.b"'],
    ])
  })

  it("cycle is reported", async () => {
    const result = await compileWith({
      [MISC]:
        "CREATE VIEW public.v AS SELECT public.f() AS x;\n" +
        "CREATE FUNCTION public.f() RETURNS bigint LANGUAGE sql AS $$ select count(*) from public.v $$;",
    })
    expect(result.ok).toBe(false)
    const cycles = result.diagnostics.filter(
      (d) => d.code === "sql.dependency-cycle"
    )
    expect(cycles).toHaveLength(1)
    // Pointer — перша одиниця циклу за порядком: функція раніше за в'юху.
    expect(cycles[0]).toMatchObject({
      file: MISC,
      pointer: "",
      // Рядок одиниці у файлі: функція — другий оператор.
      params: { identity: "function:public.f()", line: 2 },
    })
    expect(cycles[0]!.params!.cycle).toContain("function:public.f()")
    expect(cycles[0]!.params!.cycle).toContain("view:public.v")
  })

  it("plpgsql bodies are not analyzed", async () => {
    // Те саме читання, що в циклі вище, але в plpgsql: Postgres не перевіряє
    // тіло при створенні, тож циклу немає.
    const list = await order({
      [CODES]: codes([column("code", { default: "public.next_code()" })]),
      [MISC]:
        "CREATE FUNCTION public.next_code() RETURNS text LANGUAGE plpgsql AS $$ begin return (select max(code) from public.codes); end $$;",
    })
    expect(list).toEqual(["function:public.next_code()", "table:public.codes"])
  })

  it("mutual foreign keys between tables give no edge and no cycle", async () => {
    // FK поза порядком створення: рендер додає їх після всіх таблиць, тож
    // порядок — чистий tie-break. `B` посилається на `A`, `A` — на `B`.
    const entries = {
      "catalogs/B/B.meta.json": catalog("B", {
        attributes: [
          {
            id: uuid(9302),
            name: "a",
            physicalName: "a_id",
            type: "Ref",
            ref: { kind: "Catalog", name: "A" },
          },
        ],
      }),
      "catalogs/A/A.meta.json": catalog("A", {
        attributes: [
          {
            id: uuid(9301),
            name: "b",
            physicalName: "b_id",
            type: "Ref",
            ref: { kind: "Catalog", name: "B" },
          },
        ],
      }),
    }
    // Гранти таблиць виду — згенеровані одиниці після таблиць; предмет — таблиці.
    expect((await order(entries)).filter(isTable)).toEqual([
      "table:public.a",
      "table:public.b",
    ])
  })

  it("self-referencing foreign key gives no edge and no cycle", async () => {
    const list = await order({
      "catalogs/Folder/Folder.meta.json": catalog("Folder", {
        hierarchyType: "FoldersAndItems",
      }),
    })
    expect(list.filter(isTable)).toEqual(["table:public.folder"])
  })

  it("foreign key does not order tables: tie-break alone decides", async () => {
    // `aaa` посилається на `zzz`, але стоїть першим: FK додає рендер окремо.
    const list = await order({
      "custom-tables/Aaa/Aaa.meta.json": customTable("Aaa", {
        columns: [
          {
            id: uuid(9401),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          { id: uuid(9402), name: "zzz", physicalName: "zzz", type: "UUID" },
        ],
        foreignKeys: [
          {
            columns: ["zzz"],
            references: {
              object: { kind: "CustomTable", name: "Zzz" },
              columns: ["id"],
            },
          },
        ],
      }),
      "custom-tables/Zzz/Zzz.meta.json": customTable("Zzz", {
        primaryKey: { columns: ["id"] },
      }),
    })
    expect(list).toEqual(["table:public.aaa", "table:public.zzz"])
  })

  it("a CTE named like a model relation is not a reference to it", async () => {
    // Тіло `calc` читає власний CTE `balances`, а не в'юху `public.balances`.
    const list = await order({
      [MISC]:
        "CREATE VIEW public.balances AS SELECT * FROM public.calc();\n" +
        "CREATE FUNCTION public.calc() RETURNS TABLE (x int) LANGUAGE sql AS $$ " +
        "WITH balances AS (SELECT 1 AS x) " +
        "SELECT * FROM (WITH inner_cte AS (SELECT x FROM balances) SELECT x FROM inner_cte) s $$;",
    })
    expect(list).toEqual(["function:public.calc()", "view:public.balances"])
  })

  it("a CTE name does not hide a schema-qualified relation", async () => {
    const result = await compileWith({
      [MISC]:
        "CREATE VIEW public.balances AS SELECT * FROM public.calc();\n" +
        "CREATE FUNCTION public.calc() RETURNS TABLE (x int) LANGUAGE sql AS $$ " +
        "WITH balances AS (SELECT 1 AS x) SELECT 1 FROM public.balances $$;",
    })
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "sql.dependency-cycle",
    ])
  })

  it("cte shadowing keeps the edge to the real table", async () => {
    const calc = (body: string) => ({
      [MISC]:
        "CREATE VIEW public.balances AS SELECT * FROM public.calc();\n" +
        `CREATE FUNCTION public.calc() RETURNS TABLE (x int) LANGUAGE sql AS $$ ${body} $$;`,
    })
    const cycle = async (body: string) =>
      (await compileWith(calc(body))).diagnostics.map((d) => d.code)
    // Нерекурсивний CTE не бачить себе: `balances` у власному тілі — в'юха.
    expect(
      await cycle(
        "WITH balances AS (SELECT x FROM balances) SELECT x FROM balances"
      )
    ).toEqual(["sql.dependency-cycle"])
    // Попередній CTE не бачить наступного.
    expect(
      await cycle(
        "WITH a AS (SELECT x FROM balances), balances AS (SELECT 1 AS x) SELECT x FROM a"
      )
    ).toEqual(["sql.dependency-cycle"])
    // Рекурсивний бачить себе, наступний — попередній.
    expect(
      await order(
        calc(
          "WITH RECURSIVE balances AS (SELECT 1 AS x UNION ALL SELECT x FROM balances WHERE false) SELECT x FROM balances"
        )
      )
    ).toEqual(["function:public.calc()", "view:public.balances"])
    expect(
      await order(
        calc(
          "WITH balances AS (SELECT 1 AS x), b AS (SELECT x FROM balances) SELECT x FROM b"
        )
      )
    ).toEqual(["function:public.calc()", "view:public.balances"])
  })

  it("policy after its table and expression functions", async () => {
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })]),
      [MISC]:
        "CREATE POLICY p ON public.codes FOR SELECT USING (z.can_read());\n" +
        `CREATE FUNCTION z.can_read() RETURNS boolean ${PLPGSQL};\n` +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["table:public.codes", "policy:public.codes.p"],
      ["function:z.can_read()", "policy:public.codes.p"],
    ])
  })

  it("functions in CHECK, index predicate and index key go before the table", async () => {
    // Таблиці передують одиницям у tie-break: таблиця після функції — лише
    // через ребро.
    const table = (name: string, extra: Record<string, unknown>) =>
      customTable(name, {
        columns: [column("id", { type: "UUID" })],
        ...extra,
      })
    const list = await order({
      "custom-tables/Checked/Checked.meta.json": table("Checked", {
        checks: [{ name: "checked_ok", expression: "z.valid(id)" }],
      }),
      "custom-tables/Partial/Partial.meta.json": table("Partial", {
        indexes: [
          { name: "partial_idx", keys: [{ column: "id" }], where: "z.flag()" },
        ],
      }),
      "custom-tables/Expr/Expr.meta.json": table("Expr", {
        indexes: [{ name: "expr_idx", keys: [{ expression: "z.norm(id)" }] }],
      }),
      [MISC]:
        `CREATE FUNCTION z.valid(uuid) RETURNS boolean ${PLPGSQL};\n` +
        `CREATE FUNCTION z.flag() RETURNS boolean ${PLPGSQL};\n` +
        `CREATE FUNCTION z.norm(uuid) RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["function:z.valid(uuid)", "table:public.checked"],
      ["function:z.flag()", "table:public.partial"],
      ["function:z.norm(uuid)", "table:public.expr"],
    ])
  })

  it("function in a generated column expression goes before the table", async () => {
    // Вираз генерованої колонки — `date_trunc(...)` без схеми; одноіменна
    // функція моделі (некваліфіковане ім'я збігається в будь-якій схемі)
    // мусить бути раніше.
    const list = await order({
      [CODES]: codes([
        column("created", { type: "DateTime" }),
        column("day", {
          type: "Date",
          generated: { expression: "date_trunc('day', created)::date" },
        }),
      ]),
      [MISC]: `CREATE FUNCTION z.date_trunc(text, timestamp) RETURNS timestamp ${PLPGSQL};`,
    })
    expectBefore(list, [
      ['function:z.date_trunc(text,"timestamp")', "table:public.codes"],
    ])
  })

  it("OWNED BY, REPLICA IDENTITY, publication and function settings after their objects", async () => {
    // `codes` чекає `z.next_code`; `b.reader` читає `codes`. Без ребер
    // одиниці схем `""`, `b` і `public` стояли б раніше за свої об'єкти.
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })]),
      [MISC]:
        "CREATE SEQUENCE public.s1 OWNED BY public.codes.code;\n" +
        "CREATE SEQUENCE public.s2;\n" +
        "ALTER SEQUENCE public.s2 OWNED BY public.codes.code;\n" +
        "ALTER TABLE public.codes REPLICA IDENTITY FULL;\n" +
        "ALTER PUBLICATION pub ADD TABLE public.codes;\n" +
        "ALTER FUNCTION b.reader() SET search_path = public;\n" +
        "CREATE FUNCTION b.reader() RETURNS text LANGUAGE sql AS $$ select max(code) from public.codes $$;\n" +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["table:public.codes", "sequence:public.s1"],
      ["table:public.codes", "sequenceOwnedBy:public.s2"],
      ["sequence:public.s2", "sequenceOwnedBy:public.s2"],
      ["table:public.codes", "replicaIdentity:public.codes"],
      ["table:public.codes", "publication:pub:add:public.codes"],
      ["table:public.codes", "function:b.reader()"],
      ["function:b.reader()", "functionSettings:b.reader()"],
    ])
  })

  it("comment target is read from the parse tree, quoted dots included", async () => {
    const list = await order({
      [MISC]:
        "COMMENT ON COLUMN z.\"v.w\".x IS 'x';\n" +
        'CREATE VIEW z."v.w" AS SELECT 1 AS x;',
    })
    expectBefore(list, [['view:z."v.w"', 'comment:column:z."v.w".x']])
  })

  it("grants and comments after their objects", async () => {
    // Без ребер коментар і грант ішли б раніше за свої об'єкти.
    const list = await order({
      [MISC]:
        "COMMENT ON COLUMN z.v.x IS 'x';\n" +
        "GRANT EXECUTE ON FUNCTION z.f() TO simetra_anon;\n" +
        "CREATE VIEW z.v AS SELECT 1 AS x;\n" +
        `CREATE FUNCTION z.f() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["view:z.v", "comment:column:z.v.x"],
      ["function:z.f()", "grant:grant:function:z.f():simetra_anon:execute"],
    ])
  })

  it("a table revoke goes before a grant on the same table", async () => {
    // Табличний REVOKE знімає й колонкові гранти: навпаки грант пропав би
    const list = await order({
      [CODES]: codes([column("body", {})], { rowLevelSecurity: "enabled" }),
      [MISC]:
        "GRANT SELECT (body) ON public.codes TO simetra_anon;\n" +
        "REVOKE ALL ON public.codes FROM simetra_anon;",
    })
    const revoke = list.find((id) => id.startsWith("grant:revoke:"))!
    const grant = list.find((id) => id.startsWith("grant:grant:"))!
    expectBefore(list, [[revoke, grant]])
  })

  it("kind table: generated revoke before grant, both after the table; policy after the set function", async () => {
    // Порядок «відкликання, потім грант» дає ребро графа за ціллю, а не
    // сортування ідентичностей.
    const list = await order({
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization(),
      "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    })
    const table = "table:public.item"
    const revoke = list.find(
      (id) =>
        id.startsWith("grant:revoke:table:public.item:") &&
        id.includes(":simetra_user:")
    )!
    const grant = list.find(
      (id) =>
        id.startsWith("grant:grant:table:public.item:") &&
        id.includes(":simetra_user:")
    )!
    expectBefore(list, [
      [table, revoke],
      [table, grant],
      [revoke, grant],
      [table, "policy:public.item.item_scope_read"],
      ["function:public.org_ids()", "policy:public.item.item_scope_read"],
    ])
  })

  it("rights read and users policies come after the rights functions they call", async () => {
    // Політика, що кличе ще не створену функцію прав, не застосувалась би:
    // ребро дає виклик у виразі політики, а не порядок імен.
    const result = await compileRights(policyDomain())
    expectClean(result)
    const model = result.model!
    const list = model.creationOrder.map((node) =>
      node.type === "unit"
        ? node.identity
        : unitIdentity(node.type, node.schema, node.name)
    )
    const readAny = "policy:public.task.task_read_any"
    const users = "policy:public.users.users_scope_read"
    const updateRoot = "policy:public.task.task_update_root_any"
    expectBefore(list, [
      // Політики запису кличуть функції контексту команди
      // (`docs/architecture/rights.md` «Політики запису й ядро команди»).
      ["function:simetra.command_root(text)", updateRoot],
      ["function:simetra.command_action()", updateRoot],
      [
        "function:simetra.command_action()",
        "policy:public.task.task_command_update",
      ],
      ["table:public.task", readAny],
      ["function:simetra.rights_any(text,text)", readAny],
      ["table:public.users", users],
      ["function:simetra.rights_visible_users()", users],
    ])
    const parse = await loadSqlParser()
    const calls = (identity: string) =>
      unitCalls(
        model.sqlUnits.find((u) => u.identity === identity)!,
        parse
      )
    expect(calls(readAny)).toContainEqual({
      schema: "simetra",
      name: "rights_any",
    })
    expect(calls(users)).toContainEqual({
      schema: "simetra",
      name: "rights_visible_users",
    })
    expect(calls(updateRoot)).toContainEqual({
      schema: "simetra",
      name: "command_root",
    })
  })

  it("same-named unqualified views, sequences and materialized views in two schemas are not a cycle", async () => {
    // Створюване ім'я — не посилання: інакше голе `v` резолвилося б в обидві
    // схеми й дало взаємні ребра.
    const sql = [
      "CREATE VIEW v AS SELECT 1 AS x;",
      "CREATE SEQUENCE s;",
      "CREATE MATERIALIZED VIEW m AS SELECT 1 AS x;",
    ].join("\n")
    const list = await order({ "sql/a/x.sql": sql, "sql/b/x.sql": sql })
    expect(list).toEqual([
      "materializedView:a.m",
      "sequence:a.s",
      "view:a.v",
      "materializedView:b.m",
      "sequence:b.s",
      "view:b.v",
    ])
  })

  it("a reference between same-named objects of two schemas gives only the real edge", async () => {
    // Схема `a` у tie-break раніше за `z`: без ребра `a` йшли б першими.
    const list = await order({
      "sql/a/x.sql":
        "CREATE VIEW v AS SELECT x FROM z.v;\n" +
        "CREATE MATERIALIZED VIEW m AS SELECT x FROM z.m;",
      "sql/z/x.sql":
        "CREATE VIEW v AS SELECT 1 AS x;\n" +
        "CREATE MATERIALIZED VIEW m AS SELECT 1 AS x;",
    })
    expectBefore(list, [
      ["view:z.v", "view:a.v"],
      ["materializedView:z.m", "materializedView:a.m"],
    ])
  })

  it("grants on a domain and on a type go after it", async () => {
    // Схема гранту порожня, тож без ребра він ішов би перед доменом.
    const list = await order({
      "sql/a/x.sql":
        "GRANT USAGE ON DOMAIN a.d TO simetra_anon;\n" +
        "GRANT USAGE ON TYPE a.t TO simetra_anon;\n" +
        "CREATE DOMAIN d AS text;\n" +
        "CREATE DOMAIN t AS text;",
    })
    expectBefore(list, [
      ["domain:a.d", "grant:grant:domain:a.d:simetra_anon:usage"],
      ["domain:a.t", "grant:grant:type:a.t:simetra_anon:usage"],
    ])
  })

  it("comment on an index goes after the table that waits on a function", async () => {
    // Індекс — у просторі імен відношень, з міткою таблиці-власника; без
    // ребра коментар (порожня схема) ішов би раніше за таблицю.
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })], {
        indexes: [{ name: "codes_code_idx", keys: [{ column: "code" }] }],
      }),
      [MISC]:
        "COMMENT ON INDEX codes_code_idx IS 'x';\n" +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["function:z.next_code()", "table:public.codes"],
      ["table:public.codes", "comment:index:public.codes_code_idx"],
    ])
  })

  it("comment on a constraint-backed index goes after the table", async () => {
    // Індекс первинного ключа й UNIQUE — не в `indexes` знімка, але теж у
    // просторі імен відношень: без ребра коментар ішов би раніше за таблицю.
    const list = await order({
      [CODES]: codes([column("code", { default: "z.next_code()" })], {
        primaryKey: { name: "codes_pkey", columns: ["id"] },
        uniques: [{ name: "codes_code_key", columns: ["code"] }],
      }),
      [MISC]:
        "COMMENT ON INDEX codes_pkey IS 'x';\n" +
        "COMMENT ON INDEX codes_code_key IS 'x';\n" +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    })
    expectBefore(list, [
      ["table:public.codes", "comment:index:public.codes_pkey"],
      ["table:public.codes", "comment:index:public.codes_code_key"],
    ])
  })

  it("comment on a domain constraint goes after the domain", async () => {
    const list = await order({
      "sql/a/x.sql":
        "COMMENT ON CONSTRAINT c ON DOMAIN d IS 'x';\n" +
        "CREATE DOMAIN d AS text CONSTRAINT c CHECK (VALUE <> '');",
    })
    expectBefore(list, [["domain:a.d", "comment:domconstraint:a.d.c"]])
  })

  it("deterministic regardless of map order", async () => {
    const entries: Record<string, unknown> = {
      ...salesDocument(),
      [CODES]: codes([column("code", { default: "z.next_code()" })]),
      [MISC]:
        "CREATE VIEW a.v AS SELECT * FROM public.codes;\n" +
        "GRANT SELECT ON a.v TO simetra_user;\n" +
        `CREATE FUNCTION z.next_code() RETURNS text ${PLPGSQL};`,
    }
    const forward = await order(entries)
    const backward = await order(
      Object.fromEntries(Object.entries(entries).reverse())
    )
    expect(backward).toEqual(forward)
    // Обгортка запиту рухів — sql-функція: читає таблиці документа.
    const wrapper = forward.find((n) => n.startsWith("function:public.sale_"))
    expect(wrapper).toBeDefined()
    expectBefore(forward, [
      ["table:public.sale", wrapper!],
      ["table:public.goods", wrapper!],
      ["view:a.v", "grant:grant:table:a.v:simetra_user:select"],
    ])
  })

  it("1C kinds have rls enabled, custom table off by default", async () => {
    const result = await compileWith({
      ...salesDocument(),
      [CODES]: codes([]),
      "custom-tables/Locked/Locked.meta.json": customTable("Locked", {
        rowLevelSecurity: "forced",
      }),
    })
    expect(result.diagnostics).toEqual([])
    const rls = Object.fromEntries(
      result.model!.physical.tables.map((t) => [t.name, t.rowLevelSecurity])
    )
    expect(rls).toEqual({
      codes: "off",
      item: "enabled",
      locked: "forced",
      sale: "enabled",
      goods: "enabled",
      stock: "enabled",
      stock_totals: "enabled",
      stock_turnovers_month: "enabled",
      // Таблиці платформи — у кожному проєкті: outbox сигналів
      // (`docs/architecture/realtime.md` «Outbox і споживач») і нумерація
      // (`docs/architecture/numbering.md` «Лічильник і реєстр номерів»: реєстр
      // з RLS без політик, лічильник без RLS).
      number_counters: "off",
      numbers: "enabled",
      signal_outbox: "enabled",
    })
  })
})

/**
 * Форми дерева libpg-query, на які спираються порядок створення й
 * ідентичності одиниць: зміна форми в новій версії парсера має падати тут, а
 * не мовчки губити ребро.
 */
describe("parse tree shapes", () => {
  async function tree(sql: string): Promise<unknown> {
    const parse = await loadSqlParser()
    const parsed = parse(sql)
    if (!parsed.ok) throw new Error(parsed.message)
    return withoutLocations(parsed.statements[0]!.stmt)
  }
  const relation = (relname: string) => ({
    relname,
    inh: true,
    relpersistence: "p",
  })
  const names = (...parts: string[]) =>
    parts.map((sval) => ({ String: { sval } }))

  it("the created name is a RangeVar of ViewStmt, CreateSeqStmt and CreateTableAsStmt", async () => {
    expect(await tree("CREATE VIEW v AS SELECT 1")).toMatchObject({
      ViewStmt: { view: relation("v") },
    })
    expect(await tree("CREATE SEQUENCE s")).toEqual({
      CreateSeqStmt: { sequence: relation("s") },
    })
    expect(await tree("CREATE MATERIALIZED VIEW m AS SELECT 1")).toMatchObject({
      CreateTableAsStmt: {
        into: { rel: relation("m") },
        objtype: "OBJECT_MATVIEW",
      },
    })
  })

  it("a grant on a domain or a type names it with a List of String", async () => {
    for (const [sql, objtype, parts] of [
      ["GRANT USAGE ON DOMAIN d TO r", "OBJECT_DOMAIN", ["d"]],
      ["GRANT USAGE ON DOMAIN a.d TO r", "OBJECT_DOMAIN", ["a", "d"]],
      ["GRANT USAGE ON TYPE t TO r", "OBJECT_TYPE", ["t"]],
      ["GRANT USAGE ON TYPE a.t TO r", "OBJECT_TYPE", ["a", "t"]],
    ] as const) {
      expect(await tree(sql), sql).toMatchObject({
        GrantStmt: {
          targtype: "ACL_TARGET_OBJECT",
          objtype,
          objects: [{ List: { items: names(...parts) } }],
        },
      })
    }
  })

  it("a comment on an index names it with a List of String", async () => {
    expect(await tree("COMMENT ON INDEX a.i IS 'x'")).toEqual({
      CommentStmt: {
        objtype: "OBJECT_INDEX",
        object: { List: { items: names("a", "i") } },
        comment: "x",
      },
    })
  })

  it("a comment on a domain constraint names the domain with a TypeName", async () => {
    expect(await tree("COMMENT ON CONSTRAINT c ON DOMAIN a.d IS 'x'")).toEqual({
      CommentStmt: {
        objtype: "OBJECT_DOMCONSTRAINT",
        object: {
          List: {
            items: [
              { TypeName: { names: names("a", "d"), typemod: -1 } },
              { String: { sval: "c" } },
            ],
          },
        },
        comment: "x",
      },
    })
  })
})

describe("unit references", () => {
  const unitOf = async (sql: string) => {
    const parse = await loadSqlParser()
    const parsed = parse(sql)
    if (!parsed.ok) throw new Error(parsed.message)
    return {
      parse,
      unit: { tree: withoutLocations(parsed.statements[0]!.stmt) },
    }
  }

  it("lists relations a unit reads, not names in literals or the created name", async () => {
    const { parse, unit } = await unitOf(
      "CREATE VIEW app.v AS SELECT 'app.counterparties' AS t, c.id FROM app.counterparties c JOIN invoices i ON true"
    )
    expect(unitRelations(unit, parse)).toEqual([
      { schema: "app", name: "counterparties" },
      { name: "invoices" },
    ])
  })

  it("lists the targets of a grant and a comment as relations", async () => {
    const grant = await unitOf(
      "GRANT SELECT ON app.counterparties TO simetra_anon"
    )
    expect(unitRelations(grant.unit, grant.parse)).toEqual([
      { schema: "app", name: "counterparties" },
    ])
    const comment = await unitOf("COMMENT ON COLUMN app.t.c IS 'x'")
    expect(unitRelations(comment.unit, comment.parse)).toContainEqual({
      schema: "app",
      name: "t",
    })
  })

  it("lists the types a unit names, row types of tables among them", async () => {
    const view = await unitOf(
      "CREATE VIEW app.v AS SELECT (jsonb_populate_record(NULL::app.counterparties, '{}'::jsonb)).id"
    )
    expect(unitTypes(view.unit, view.parse)).toContainEqual({
      schema: "app",
      name: "counterparties",
    })
    const grant = await unitOf(
      "GRANT EXECUTE ON FUNCTION app.k(app.counterparties) TO simetra_anon"
    )
    expect(unitTypes(grant.unit, grant.parse)).toContainEqual({
      schema: "app",
      name: "counterparties",
    })
  })

  it("lists a string cast to regclass as a relation", async () => {
    for (const expression of [
      "'app.counterparties'::regclass",
      "CAST('app.counterparties' AS pg_catalog.regclass)",
      "regclass 'app.counterparties'",
      "'app . counterparties'::regclass",
      `'"app"."counterparties"'::regclass`,
      "'db.app.counterparties'::regclass",
    ]) {
      const { parse, unit } = await unitOf(
        `CREATE VIEW app.v AS SELECT ${expression} AS r`
      )
      expect(unitRelations(unit, parse), expression).toContainEqual({
        schema: "app",
        name: "counterparties",
      })
    }
  })

  it("lists calls of a sql body and of a statement text", async () => {
    const { parse, unit } = await unitOf(
      "CREATE FUNCTION app.g() RETURNS int LANGUAGE sql STABLE AS $$ SELECT count(*)::int FROM app.f() $$"
    )
    expect(unitCalls(unit, parse)).toEqual([
      { name: "count" },
      { schema: "app", name: "f" },
    ])
    expect(textCalls("SELECT app.h(1) + k()", parse)).toEqual([
      { schema: "app", name: "h" },
      { name: "k" },
    ])
  })
})
