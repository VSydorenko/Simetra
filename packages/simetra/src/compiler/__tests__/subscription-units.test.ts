import { beforeAll, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import type { EventSubscriptionContract } from "../contracts"
import { mechanicsTriggerName } from "../mechanics-units"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { withoutLocations } from "../sql/units"
import {
  COMMENT_COUNTER_FILE,
  COUNT_COMMENT_FILE,
  COUNT_COMMENT_SQL_FILE,
  compileRights,
  compiledPolicyDomain,
  policyDomain,
  type Layer,
} from "./fixtures/rights"
import {
  buildSubscriptionUnits,
  subscriptionTriggerNames,
} from "../subscription-units"
import {
  acceptDebt,
  attribute,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "./helpers"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const SUBSCRIPTION_ID = uuid(7101)

function contract(
  overrides: Partial<EventSubscriptionContract> = {}
): EventSubscriptionContract {
  return {
    subscriptionId: SUBSCRIPTION_ID,
    name: "audit",
    sources: [{ schema: "public", table: "item", whenChanged: [] }],
    event: "beforeWrite",
    handler: { schema: "app", name: "h" },
    ...overrides,
  }
}

/** Знімок без таблиць: джерела контрактів — без копій носіїв. */
const NO_TABLES = { tables: [] }

const sqlOf = (c: EventSubscriptionContract) =>
  buildSubscriptionUnits([c], NO_TABLES, "camelCase", "TestApp", parse).map(
    (u) => u.sql
  )

describe("buildSubscriptionUnits", () => {
  it("beforeWrite without whenChanged gives one BEFORE INSERT OR UPDATE trigger", () => {
    const units = buildSubscriptionUnits(
      [contract()],
      NO_TABLES,
      "camelCase",
      "TestApp",
      parse
    )
    expect(units.map((u) => [u.identity, u.sql])).toEqual([
      [
        "trigger:public.item.audit",
        "CREATE TRIGGER audit BEFORE INSERT OR UPDATE ON public.item FOR EACH ROW EXECUTE FUNCTION app.h();",
      ],
    ])
    expect(units[0]).toMatchObject({
      class: "trigger",
      generator: "subscription",
      ownerObjectId: SUBSCRIPTION_ID,
      module: "TestApp",
    })
    expect(units[0]!.file).toBeUndefined()
  })

  it.each([
    ["onWrite", "AFTER INSERT OR UPDATE"],
    ["beforeDelete", "BEFORE DELETE"],
    ["onDelete", "AFTER DELETE"],
  ] as const)("%s maps to %s", (event, timing) => {
    expect(sqlOf(contract({ event }))).toEqual([
      `CREATE TRIGGER audit ${timing} ON public.item FOR EACH ROW EXECUTE FUNCTION app.h();`,
    ])
  })

  it("whenChanged gives an UPDATE trigger with the condition and a separate INSERT trigger", () => {
    const c = contract({
      sources: [{ schema: "public", table: "item", whenChanged: ["a", "b"] }],
    })
    expect(subscriptionTriggerNames(c, c.sources[0]!, false)).toEqual([
      "audit",
      "audit_insert",
    ])
    const units = buildSubscriptionUnits(
      [c],
      NO_TABLES,
      "camelCase",
      "TestApp",
      parse
    )
    expect(units.map((u) => [u.identity, u.sql])).toEqual([
      [
        "trigger:public.item.audit",
        "CREATE TRIGGER audit BEFORE UPDATE ON public.item FOR EACH ROW WHEN ((OLD.a IS DISTINCT FROM NEW.a) OR (OLD.b IS DISTINCT FROM NEW.b)) EXECUTE FUNCTION app.h();",
      ],
      [
        "trigger:public.item.audit_insert",
        "CREATE TRIGGER audit_insert BEFORE INSERT ON public.item FOR EACH ROW EXECUTE FUNCTION app.h();",
      ],
    ])
  })

  it("a delete event gets no insert trigger name", () => {
    const c = contract({
      event: "onDelete",
      sources: [{ schema: "public", table: "item", whenChanged: ["a"] }],
    })
    expect(subscriptionTriggerNames(c, c.sources[0]!, false)).toEqual(["audit"])
  })

  it("two sources give the same names on both tables, distinct identities", () => {
    const c = contract({
      event: "onWrite",
      sources: [
        { schema: "public", table: "item", whenChanged: [] },
        { schema: "public", table: "partner", whenChanged: [] },
      ],
    })
    const units = buildSubscriptionUnits(
      [c],
      NO_TABLES,
      "camelCase",
      "TestApp",
      parse
    )
    expect(units.map((u) => [u.identity, u.name])).toEqual([
      ["trigger:public.item.audit", "audit"],
      ["trigger:public.partner.audit", "audit"],
    ])
  })

  it("a provider table source puts the trigger on better_auth.user", () => {
    expect(
      sqlOf(
        contract({
          event: "onWrite",
          sources: [{ schema: "better_auth", table: "user", whenChanged: [] }],
        })
      )
    ).toEqual([
      'CREATE TRIGGER audit AFTER INSERT OR UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION app.h();',
    ])
  })
})

const SUBSCRIPTION = "event-subscriptions/Audit/Audit.meta.json"
const HANDLER =
  "CREATE FUNCTION app.h() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: SUBSCRIPTION_ID,
    kind: "EventSubscription",
    name: "Audit",
    physicalName: "audit",
    sources: [{ kind: "Catalog", name: "Item" }],
    event: "beforeWrite",
    handler: { schema: "app", name: "h" },
    ...overrides,
  }
}

function entries(
  overrides: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    "project.meta.json": project(),
    "catalogs/Item/Item.meta.json": catalog("Item", {
      attributes: [attribute("price", { type: "Integer" })],
    }),
    [SUBSCRIPTION]: subscription(overrides),
    "sql/app/h.sql": HANDLER,
    ...extra,
  }
}

const found = async (files: Record<string, unknown>) =>
  (await compile(metaFiles(files))).diagnostics.map((d) => [
    d.code,
    d.file,
    d.pointer,
    d.params,
  ])

describe("subscription triggers in the compiled model", () => {
  it("the compiled model carries the subscription triggers", async () => {
    const result = await compile(metaFiles(entries({ whenChanged: ["price"] })))
    expect(result.diagnostics).toEqual([])
    expect(
      result
        .model!.sqlUnits.filter((u) => u.generator === "subscription")
        .map((u) => u.identity)
    ).toEqual(["trigger:public.item.audit", "trigger:public.item.audit_insert"])
  })

  it("a verbatim CREATE TRIGGER with the same name on the table is a duplicate", async () => {
    // Дослівний тригер на таблиці виду — уже помилка раннього блоку
    // (`sql.kind-table-verbatim`), тож збіг імен видно лише на прийнятій.
    const result = await compile(
      await acceptDebt(
        metaFiles(
          entries(
            { sources: [{ kind: "CustomTable", name: "Log" }] },
            {
              "custom-tables/Log/Log.meta.json": customTable("Log", {
                physicalName: "log",
              }),
              "sql/app/units.sql":
                "CREATE TRIGGER audit BEFORE UPDATE ON public.log FOR EACH ROW EXECUTE FUNCTION app.h();\n",
            }
          )
        )
      )
    )
    const duplicate = result.diagnostics.find(
      (d) => d.code === "sql.unit-duplicate"
    )
    expect(duplicate?.params).toMatchObject({
      identity: "trigger:public.log.audit",
      first: "the event subscription Audit",
    })
  })

  it("audit_insert next to audit with whenChanged on the same table is taken", async () => {
    const other = "event-subscriptions/AuditInsert/AuditInsert.meta.json"
    expect(
      await found(
        entries(
          { whenChanged: ["price"] },
          {
            [other]: subscription({
              id: uuid(7102),
              name: "AuditInsert",
              physicalName: "audit_insert",
            }),
          }
        )
      )
    ).toEqual([
      [
        "subscription.trigger-name-taken",
        other,
        "/physicalName",
        {
          name: "audit_insert",
          table: "public.item",
          holder: "the event subscription Audit",
        },
      ],
    ])
  })

  // Ім'я в лапках (спека П2 §3): таблицю діагностики дає розбір ідентичності, а не
  // зріз за довжиною `unit.name`.
  it("a taken name in quotes names the table", async () => {
    const other = "event-subscriptions/AuditInsert/AuditInsert.meta.json"
    expect(
      await found(
        entries(
          { physicalName: "Audit", whenChanged: ["price"] },
          {
            [other]: subscription({
              id: uuid(7102),
              name: "AuditInsert",
              physicalName: "Audit_insert",
            }),
          }
        )
      )
    ).toEqual([
      [
        "subscription.trigger-name-taken",
        other,
        "/physicalName",
        {
          name: "Audit_insert",
          table: "public.item",
          holder: "the event subscription Audit",
        },
      ],
    ])
  })

  it("the name of the row mechanics trigger is taken", async () => {
    expect(
      await found(entries({ physicalName: mechanicsTriggerName("item") }))
    ).toEqual([
      [
        "subscription.trigger-name-taken",
        SUBSCRIPTION,
        "/physicalName",
        {
          name: "item_simetra_touch",
          table: "public.item",
          holder: "the row mechanics of Item",
        },
      ],
    ])
  })

  it("the name of a platform layer trigger on better_auth.user is taken", async () => {
    expect(
      await found(
        entries(
          {
            physicalName: "simetra_provision_user",
            sources: [{ providerTable: "better_auth.user" }],
            event: "onWrite",
          },
          {
            "catalogs/Users/Users.meta.json": catalog("Users", {
              role: "users",
              scope: "none",
            }),
          }
        )
      )
    ).toEqual([
      [
        "subscription.trigger-name-taken",
        SUBSCRIPTION,
        "/physicalName",
        {
          name: "simetra_provision_user",
          table: 'better_auth."user"',
          holder: "the platform layer of Users",
        },
      ],
    ])
  })
})

describe("subscriptions on a table with carrier copies", () => {
  const triggers = async (...layers: Parameters<typeof policyDomain>) => {
    const result = await compileRights(policyDomain(...layers))
    expect(result.diagnostics).toEqual([])
    return result
      .model!.sqlUnits.filter((u) => u.generator === "subscription")
      .map((u) => u.tree)
  }
  const tree = (sql: string) => {
    const parsed = parse(sql)
    if (!parsed.ok) throw new Error(sql)
    return withoutLocations(parsed.statements[0]!.stmt)
  }
  const CONTENT = [
    "id",
    "org_id",
    "code",
    "description",
    "deletion_mark",
    "predefined_name",
    "created_at",
    "task_id",
  ]
    .map((c) => `OLD.${c} IS DISTINCT FROM NEW.${c}`)
    .join(" OR ")

  it("a subscription on a table with copies ignores copy-only updates", async () => {
    // Поширення копій — не зміна змісту (`docs/architecture/rights.md`
    // «Копії носіїв»): без `whenChanged` пара тригерів, оновлення — з умовою
    // змісту.
    expect(await triggers()).toEqual([
      tree(
        "CREATE TRIGGER count_comment AFTER UPDATE ON public.task_comment FOR EACH ROW " +
          `WHEN ((${CONTENT}) OR NOT (OLD.task_id_assignee_id IS DISTINCT FROM NEW.task_id_assignee_id)) ` +
          "EXECUTE FUNCTION public.count_comment();"
      ),
      tree(
        "CREATE TRIGGER count_comment_insert AFTER INSERT ON public.task_comment FOR EACH ROW EXECUTE FUNCTION public.count_comment();"
      ),
    ])
  })

  it("whenChanged keeps its own condition", async () => {
    expect(
      await triggers({ [COUNT_COMMENT_FILE]: { whenChanged: ["task"] } })
    ).toEqual([
      tree(
        "CREATE TRIGGER count_comment AFTER UPDATE ON public.task_comment FOR EACH ROW WHEN ((OLD.task_id IS DISTINCT FROM NEW.task_id)) EXECUTE FUNCTION public.count_comment();"
      ),
      tree(
        "CREATE TRIGGER count_comment_insert AFTER INSERT ON public.task_comment FOR EACH ROW EXECUTE FUNCTION public.count_comment();"
      ),
    ])
  })

  it("the insert trigger name of a table with copies is checked for length", async () => {
    const name = "c".repeat(57)
    const result = await compileRights(
      policyDomain({ [COUNT_COMMENT_FILE]: { physicalName: name } })
    )
    expect(
      result.diagnostics.map((d) => [d.code, d.file, d.pointer, d.params])
    ).toEqual([
      [
        "physical.name-too-long",
        COUNT_COMMENT_FILE,
        "/physicalName",
        { name: `${name}_insert` },
      ],
    ])
  })
})

/**
 * Запобіжник агента (`docs/architecture/application-sql.md` «Голови»): таблиця
 * виду, чий обробник читає прийняту таблицю під RLS.
 */
describe("the agent guard of a handler that reads an adopted table", () => {
  const RLS: Layer = {
    [COMMENT_COUNTER_FILE]: { rowLevelSecurity: "enabled" },
  }
  const handler = (name: string, body: string) =>
    `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $f$ DECLARE v bigint; BEGIN ${body} RETURN NEW; END $f$;\n`
  const COUNT = "SELECT count(*) INTO v FROM public.comment_counter;"
  const view = (name: string, from: string) =>
    `CREATE VIEW public.${name} WITH (security_invoker = true) AS SELECT * FROM public.${from};\n`
  const query = (name: string, body: string) =>
    `CREATE FUNCTION public.${name}() RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$ ${body} $$;\n`
  const TRIGGER = (events: string, table = "task_comment") =>
    `CREATE TRIGGER ${table}_simetra_agent_guard BEFORE ${events} ON public.${table} FOR EACH STATEMENT ` +
    "WHEN (coalesce(nullif(current_setting('request.jwt.claims'::text, true), ''::text)::jsonb ? 'act'::text, false)) " +
    "EXECUTE FUNCTION simetra.agent_guard();"

  const guardUnits = async (
    sql: Record<string, string>,
    ...layers: Layer[]
  ) => {
    const result = await compiledPolicyDomain(sql, layers)
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return result.model!.sqlUnits.filter((u) =>
      u.identity.includes("agent_guard")
    )
  }
  const triggersOf = async (...args: Parameters<typeof guardUnits>) =>
    (await guardUnits(...args))
      .filter((u) => u.class === "trigger")
      .map((u) => u.tree)
  const tree = (sql: string) => {
    const parsed = parse(sql)
    if (!parsed.ok) throw new Error(sql)
    return withoutLocations(parsed.statements[0]!.stmt)
  }

  it.each([
    ["directly", COUNT, ""],
    [
      "in a condition",
      "IF EXISTS (SELECT 1 FROM public.comment_counter) THEN v := 1; END IF;",
      "",
    ],
    [
      "through a view",
      "SELECT count(*) INTO v FROM public.w;",
      view("w", "comment_counter"),
    ],
    [
      "through a function",
      "v := public.f();",
      query("f", "SELECT count(*) FROM public.comment_counter"),
    ],
    [
      "through a chain of functions and views",
      "v := public.g();",
      view("w", "comment_counter") +
        view("w2", "w") +
        query("f", "SELECT count(*) FROM public.w2") +
        query("g", "SELECT public.f()"),
    ],
    [
      "through a materialized view",
      "SELECT count(*) INTO v FROM public.w;",
      "CREATE MATERIALIZED VIEW public.w AS SELECT * FROM public.comment_counter;\n",
    ],
  ])(
    "guards the kind table when the handler reads it %s",
    async (_, body, extra) => {
      expect(
        await triggersOf(
          {
            [COUNT_COMMENT_SQL_FILE]: handler("count_comment", body),
            ...(extra === "" ? {} : { "sql/public/extra.sql": extra }),
          },
          RLS
        )
      ).toEqual([tree(TRIGGER("INSERT OR UPDATE"))])
    }
  )

  it.each([
    ["the handler reads no table", handler("count_comment", "NULL;"), RLS],
    [
      "the handler reads only a kind table",
      handler("count_comment", "SELECT count(*) INTO v FROM public.task;"),
      RLS,
    ],
    [
      "the adopted table has no RLS, so the boundary does not act on it",
      handler("count_comment", COUNT),
      {},
    ],
  ] as [string, string, Layer][])(
    "has no guard when %s",
    async (_, sql, layer) => {
      expect(
        await guardUnits({ [COUNT_COMMENT_SQL_FILE]: sql }, layer)
      ).toEqual([])
    }
  )

  it("forced RLS counts as enabled", async () => {
    expect(
      await triggersOf(
        { [COUNT_COMMENT_SQL_FILE]: handler("count_comment", COUNT) },
        { [COMMENT_COUNTER_FILE]: { rowLevelSecurity: "forced" } }
      )
    ).toHaveLength(1)
  })

  const sub = (
    id: number,
    name: string,
    fn: string,
    event: string,
    source: Record<string, unknown> = { kind: "Catalog", name: "TaskComment" }
  ): Layer => ({
    [`event-subscriptions/${name}/${name}.meta.json`]: {
      id: uuid(id),
      kind: "EventSubscription",
      name,
      physicalName: fn,
      sources: [source],
      event,
      handler: { schema: "public", name: fn },
    },
  })
  const SQL = {
    [COUNT_COMMENT_SQL_FILE]:
      handler("count_comment", "NULL;") +
      handler("reads", COUNT) +
      handler("reads_too", COUNT),
  }

  it.each([
    ["beforeWrite", "INSERT OR UPDATE"],
    ["onWrite", "INSERT OR UPDATE"],
    ["beforeDelete", "DELETE"],
    ["onDelete", "DELETE"],
  ])(
    "%s guards %s, and a handler that reads nothing adds no event",
    async (event, events) => {
      expect(
        await triggersOf(SQL, RLS, sub(9901, "Reads", "reads", event))
      ).toEqual([tree(TRIGGER(events))])
    }
  )

  it("several subscriptions on one table give one guard with the union of events", async () => {
    expect(
      await triggersOf(
        SQL,
        RLS,
        sub(9901, "Reads", "reads", "onDelete"),
        sub(9902, "ReadsToo", "reads_too", "beforeWrite")
      )
    ).toEqual([tree(TRIGGER("INSERT OR UPDATE OR DELETE"))])
  })

  it("an adopted table and a provider table as the source get no guard", async () => {
    expect(
      await guardUnits(
        SQL,
        RLS,
        sub(9901, "Reads", "reads", "onWrite", {
          kind: "CustomTable",
          name: "CommentCounter",
        }),
        sub(9902, "ReadsToo", "reads_too", "onWrite", {
          providerTable: "better_auth.user",
        })
      )
    ).toEqual([])
  })

  it("the guard function refuses with the reason and names its table", async () => {
    const units = await guardUnits(
      { [COUNT_COMMENT_SQL_FILE]: handler("count_comment", COUNT) },
      RLS
    )
    expect(
      units.filter((u) => u.class === "function").map((u) => u.tree)
    ).toEqual([
      tree(
        [
          "CREATE OR REPLACE FUNCTION simetra.agent_guard()",
          "RETURNS trigger",
          "LANGUAGE plpgsql SECURITY INVOKER",
          "SET search_path = ''",
          "AS $$",
          "BEGIN",
          "  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'handler-reads-adopted', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;",
          "  RETURN NULL;",
          "END",
          "$$;",
        ].join("\n")
      ),
    ])
    // Тригер не потребує `EXECUTE`: право не має ніхто
    expect(units.filter((u) => u.class === "grant").map((u) => u.sql)).toEqual([
      "REVOKE EXECUTE ON FUNCTION simetra.agent_guard() FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION simetra.agent_guard() FROM simetra_anon;",
      "REVOKE EXECUTE ON FUNCTION simetra.agent_guard() FROM simetra_user;",
    ])
  })

  // Приведення до домену виконує його `CHECK`, а типів суддя голів не
  // відстежує: такий домен робить читачем кожен обробник проєкту.
  describe("a domain whose CHECK reads a table", () => {
    const TWO = {
      [COUNT_COMMENT_SQL_FILE]:
        handler("count_comment", "NULL;") + handler("idle", "NULL;"),
    }
    const ON_TASK = sub(9901, "Idle", "idle", "beforeDelete", {
      kind: "Document",
      name: "Task",
    })
    const domain = (table: string) => ({
      "sql/public/seen.sql":
        `CREATE FUNCTION public.seen(p bigint) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT p > 0 OR EXISTS (SELECT 1 FROM public.${table}) $$;\n` +
        "CREATE DOMAIN public.seen_number AS bigint CHECK (public.seen(VALUE));\n",
    })

    it("guards the table of every handler, though no handler reads it", async () => {
      expect(
        await triggersOf({ ...TWO, ...domain("comment_counter") }, RLS, ON_TASK)
      ).toEqual([
        tree(TRIGGER("DELETE", "task")),
        tree(TRIGGER("INSERT OR UPDATE")),
      ])
    })

    it.each([
      ["reads only a kind table", "region", RLS],
      ["reads an adopted table without RLS", "comment_counter", {}],
    ] as [string, string, Layer][])(
      "guards nothing when it %s",
      async (_, table, layer) => {
        expect(
          await guardUnits({ ...TWO, ...domain(table) }, layer, ON_TASK)
        ).toEqual([])
      }
    )
  })

  it("a subscription may not take the name of the guard", async () => {
    const taken = sub(9901, "Reads", "reads", "onWrite")
    const [file] = Object.keys(taken)
    const result = await compiledPolicyDomain(SQL, [
      RLS,
      {
        [file!]: {
          ...taken[file!],
          physicalName: "task_comment_simetra_agent_guard",
        },
      },
    ])
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.params])
    ).toEqual([
      [
        "subscription.trigger-name-taken",
        file,
        {
          name: "task_comment_simetra_agent_guard",
          table: "public.task_comment",
          holder: "the platform layer of TaskComment",
        },
      ],
    ])
  })
})
