import { describe, expect, it } from "vitest"
import { COMMAND_SETTING, makeObjectName } from "simetra/model"
import { compile } from "simetra/compiler"
import {
  acceptDebt,
  attribute,
  catalog,
  customTable,
  document,
  metaFiles,
  project,
  uuid,
} from "./helpers"
import {
  COUNT_COMMENT_FILE,
  COUNT_COMMENT_SQL_FILE,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  type Layer,
  periodicRegister,
  policyDomain,
  tenantOperator,
  tenantSelfService,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"

const SUBSCRIPTION = "event-subscriptions/StampContract/StampContract.meta.json"
const HANDLER_FILE = "sql/app/stamp.sql"
const HANDLER_SQL =
  "CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: uuid(7001),
    kind: "EventSubscription",
    name: "StampContract",
    physicalName: "stamp_contract",
    sources: [{ kind: "Catalog", name: "Contract" }],
    event: "beforeWrite",
    whenChanged: ["number"],
    handler: { schema: "app", name: "stamp" },
    ...overrides,
  }
}

function entries(
  overrides: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    "project.meta.json": project(),
    "catalogs/Contract/Contract.meta.json": catalog("Contract", {
      attributes: [attribute("number", { type: "String", length: 20 })],
    }),
    [SUBSCRIPTION]: subscription(overrides),
    [HANDLER_FILE]: HANDLER_SQL,
    ...extra,
  }
}

/** `Contract` з авторством: «Користувачі» й `trackAuthor`. */
const AUTHORED: Record<string, unknown> = {
  "catalogs/Users/Users.meta.json": catalog("Users", { role: "users" }),
  "catalogs/Contract/Contract.meta.json": catalog("Contract", {
    trackAuthor: true,
    attributes: [attribute("number", { type: "String", length: 20 })],
  }),
}

const codes = async (files: Record<string, unknown>) =>
  (await compile(metaFiles(files))).diagnostics.map((d) => [
    d.code,
    d.file,
    d.pointer,
  ])

describe("EventSubscription", () => {
  it("a subscription on a catalog compiles into a trigger contract", async () => {
    const result = await compile(metaFiles(entries()))
    expect(result.diagnostics).toEqual([])
    expect(result.model!.contracts.eventSubscriptions).toEqual([
      {
        subscriptionId: uuid(7001),
        name: "stamp_contract",
        sources: [
          { schema: "public", table: "contract", whenChanged: ["number"] },
        ],
        event: "beforeWrite",
        handler: { schema: "app", name: "stamp" },
      },
    ])
  })

  it("names standard attributes and provider preset columns in whenChanged", async () => {
    const result = await compile(
      metaFiles(
        entries(
          {
            sources: [{ providerTable: "better_auth.user" }],
            event: "onWrite",
            whenChanged: ["email", "name"],
            handler: { name: "on_user" },
          },
          {
            "sql/public/on-user.sql":
              "CREATE FUNCTION public.on_user() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;",
          }
        )
      )
    )
    expect(result.diagnostics).toEqual([])
    expect(result.model!.contracts.eventSubscriptions[0]).toMatchObject({
      sources: [
        {
          schema: "better_auth",
          table: "user",
          whenChanged: ["email", "name"],
        },
      ],
      handler: { schema: "public", name: "on_user" },
    })
    const standard = await compile(
      metaFiles(entries({ whenChanged: ["description", "code"] }))
    )
    expect(standard.diagnostics).toEqual([])
    expect(
      standard.model!.contracts.eventSubscriptions[0]!.sources[0]!.whenChanged
    ).toEqual(["description", "code"])
  })

  it("provider table source must be in the provider preset", async () => {
    expect(
      await codes(
        entries({ sources: [{ providerTable: "better_auth.session" }] })
      )
    ).toEqual([
      ["subscription.provider-table-unknown", SUBSCRIPTION, "/sources/0"],
    ])
  })

  it("whenChanged names an attribute of every source", async () => {
    expect(
      await codes(
        entries(
          {
            sources: [
              { kind: "Catalog", name: "Contract" },
              { kind: "Catalog", name: "Partner" },
              { providerTable: "better_auth.user" },
            ],
          },
          { "catalogs/Partner/Partner.meta.json": catalog("Partner") }
        )
      )
    ).toEqual([
      ["subscription.when-changed-unknown", SUBSCRIPTION, "/whenChanged/0"],
      ["subscription.when-changed-unknown", SUBSCRIPTION, "/whenChanged/0"],
    ])
  })

  it("each source carries its own physical whenChanged columns", async () => {
    const result = await compile(
      metaFiles(
        entries(
          {
            sources: [
              { kind: "Catalog", name: "Contract" },
              { kind: "Catalog", name: "Partner" },
            ],
          },
          {
            "catalogs/Partner/Partner.meta.json": catalog("Partner", {
              attributes: [
                attribute("number", {
                  physicalName: "partner_number",
                  type: "String",
                  length: 20,
                }),
              ],
            }),
          }
        )
      )
    )
    expect(result.diagnostics).toEqual([])
    expect(result.model!.contracts.eventSubscriptions[0]!.sources).toEqual([
      { schema: "public", table: "contract", whenChanged: ["number"] },
      { schema: "public", table: "partner", whenChanged: ["partner_number"] },
    ])
  })

  it("a polymorphic attribute watches both pair columns", async () => {
    const result = await compile(
      metaFiles(
        entries(
          { whenChanged: ["party"] },
          {
            "catalogs/Contract/Contract.meta.json": catalog("Contract", {
              attributes: [
                attribute("party", {
                  type: "Ref",
                  allowedTypes: [
                    { kind: "Catalog", name: "Contract" },
                    { kind: "Catalog", name: "Partner" },
                  ],
                }),
              ],
            }),
            "catalogs/Partner/Partner.meta.json": catalog("Partner"),
          }
        )
      )
    )
    expect(result.diagnostics).toEqual([])
    expect(
      result.model!.contracts.eventSubscriptions[0]!.sources[0]!.whenChanged
    ).toEqual(["party_type", "party_id"])
  })

  it("a source and a whenChanged name are listed once", async () => {
    expect(
      await codes(
        entries({
          sources: [
            { kind: "Catalog", name: "Contract" },
            { providerTable: "better_auth.user" },
            { kind: "Catalog", name: "Contract" },
            { providerTable: "better_auth.user" },
          ],
          whenChanged: undefined,
        })
      )
    ).toEqual([
      ["subscription.source-duplicate", SUBSCRIPTION, "/sources/2"],
      ["subscription.source-duplicate", SUBSCRIPTION, "/sources/3"],
    ])
    expect(await codes(entries({ whenChanged: ["number", "number"] }))).toEqual(
      [["subscription.when-changed-duplicate", SUBSCRIPTION, "/whenChanged/1"]]
    )
  })

  it("two subscriptions cannot share a trigger base name", async () => {
    const other = "event-subscriptions/StampAgain/StampAgain.meta.json"
    expect(
      await codes(
        entries(
          {},
          {
            [other]: subscription({
              id: uuid(7003),
              name: "StampAgain",
              physicalName: "stamp_contract",
              whenChanged: undefined,
            }),
          }
        )
      )
    ).toEqual([
      // Помилку отримує пізніший за шляхом файл.
      ["subscription.name-duplicate", SUBSCRIPTION, "/physicalName"],
    ])
  })

  it("whenChanged checks the length of the second trigger name", async () => {
    // 60 байтів: саме ім'я влазить у 63, а `<ім'я>_insert` — ні.
    const long = "s".repeat(60)
    expect(
      (
        await compile(metaFiles(entries({ physicalName: long })))
      ).diagnostics.map((d) => [d.code, d.file, d.pointer, d.params])
    ).toEqual([
      [
        "physical.name-too-long",
        SUBSCRIPTION,
        "/physicalName",
        { name: `${long}_insert` },
      ],
    ])
    expect(
      await codes(entries({ physicalName: long, whenChanged: undefined }))
    ).toEqual([])
    // Подія видалення тригера вставки не дає: лише помилка `whenChanged`.
    expect(
      await codes(entries({ physicalName: long, event: "onDelete" }))
    ).toEqual([
      ["subscription.when-changed-on-delete", SUBSCRIPTION, "/whenChanged"],
    ])
  })

  it("whenChanged cannot list a column the row mechanics maintains", async () => {
    expect(await codes(entries({ whenChanged: ["version"] }))).toEqual([
      ["subscription.when-changed-mechanics", SUBSCRIPTION, "/whenChanged/0"],
    ])
    expect(
      await codes(entries({ whenChanged: ["number", "updatedAt"] }))
    ).toEqual([
      ["subscription.when-changed-mechanics", SUBSCRIPTION, "/whenChanged/1"],
    ])
    // Стиль проєкту: `origin.standard` несе стилізоване ім'я.
    expect(
      await codes({
        ...entries({ whenChanged: ["updated_at"] }),
        "project.meta.json": project({
          naming: { attributeCase: "snake_case" },
        }),
      })
    ).toEqual([
      ["subscription.when-changed-mechanics", SUBSCRIPTION, "/whenChanged/0"],
    ])
  })

  it("whenChanged cannot list an author column either", async () => {
    // Авторство — механіка (`docs/architecture/write-core.md` «Авторство й
    // порядок `BEFORE`-тригерів»): тригер авторства пише його незалежно від
    // порядку імен з підпискою, тож умова була б непевною.
    expect(
      await codes({
        ...entries({ whenChanged: ["number", "updatedBy"] }),
        ...AUTHORED,
      })
    ).toEqual([
      ["subscription.when-changed-mechanics", SUBSCRIPTION, "/whenChanged/1"],
    ])
  })

  it("whenChanged may list a CustomTable's own version and updated_at columns", async () => {
    // Механіку впізнає `origin.standard`, а не ім'я: власні колонки таблиці
    // з тими самими іменами механіка не тримає
    const own = (
      name: string,
      physicalName: string,
      n: number,
      type: string
    ) => ({
      id: uuid(n),
      name,
      physicalName,
      type,
    })
    expect(
      await codes(
        entries(
          {
            sources: [{ kind: "CustomTable", name: "Ledger" }],
            whenChanged: ["version", "updatedAt"],
          },
          {
            "custom-tables/Ledger/Ledger.meta.json": customTable("Ledger", {
              columns: [
                { ...own("id", "id", 7111, "UUID"), notNull: true },
                own("version", "version", 7112, "Integer"),
                own("updatedAt", "updated_at", 7113, "DateTime"),
              ],
            }),
          }
        )
      )
    ).toEqual([])
  })

  it("whenChanged with a delete event is an error", async () => {
    expect(await codes(entries({ event: "onDelete" }))).toEqual([
      ["subscription.when-changed-on-delete", SUBSCRIPTION, "/whenChanged"],
    ])
    expect(
      await codes(entries({ event: "beforeDelete", whenChanged: undefined }))
    ).toEqual([])
  })

  it("handler must exist, take no arguments and return trigger", async () => {
    expect(await codes(entries({}, { [HANDLER_FILE]: "" }))).toEqual([
      ["subscription.handler-missing", SUBSCRIPTION, "/handler"],
    ])
    const signature = async (sql: string) =>
      (await compile(metaFiles(entries({}, { [HANDLER_FILE]: sql }))))
        .diagnostics
    const withArgs = await signature(
      "CREATE FUNCTION app.stamp(a int) RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$ BEGIN RETURN NEW; END $$;"
    )
    expect(withArgs.map((d) => [d.code, d.params?.problem])).toEqual([
      ["subscription.handler-signature", "it takes arguments"],
    ])
    const notTrigger = await signature(
      "CREATE FUNCTION app.stamp() RETURNS int LANGUAGE sql VOLATILE AS $$ SELECT 1 $$;"
    )
    expect(notTrigger.map((d) => [d.code, d.params?.problem])).toEqual([
      ["subscription.handler-signature", "it does not return trigger"],
    ])
  })

  it("a handler outside the closed shell is an error even in a shared file", async () => {
    // Обробник не буває боргом (спека П2 §3): без переліку
    // боргу звітує саме його правило, а не `sql.debt-grows`.
    const found = async (sql: string) =>
      (
        await compile(metaFiles(entries({}, { [HANDLER_FILE]: sql })))
      ).diagnostics.map((d) => [d.code, d.file, d.pointer, d.params?.problem])
    expect(
      await found(
        "CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;"
      )
    ).toEqual([
      [
        "subscription.handler-not-closed",
        SUBSCRIPTION,
        "/handler",
        "volatility",
      ],
    ])
    expect(
      await found(
        "CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$;"
      )
    ).toEqual([
      [
        "subscription.handler-not-closed",
        SUBSCRIPTION,
        "/handler",
        "searchPath",
      ],
    ])
  })

  it("a handler with dynamic SQL or an unparsable body is not closed", async () => {
    const found = async (body: string) =>
      (
        await compile(
          metaFiles(
            entries(
              {},
              {
                [HANDLER_FILE]: `CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ ${body} $$;`,
              }
            )
          )
        )
      ).diagnostics.map((d) => [d.code, d.pointer, d.params?.problem])
    expect(await found("BEGIN EXECUTE 'select 1'; RETURN NEW; END")).toEqual([
      ["subscription.handler-not-closed", "/handler", "dynamicSql"],
    ])
    expect(await found("BEGIN SELEKT 1; RETURN NEW; END")).toEqual([
      ["subscription.handler-not-closed", "/handler", "body"],
    ])
  })

  it("a handler does not change the command context, in a shared file or its own module", async () => {
    const handler = (statement: string) =>
      `CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN ${statement} RETURN NEW; END $$;`
    const forms = async (files: Record<string, unknown>) =>
      (await compile(metaFiles(entries({}, files)))).diagnostics
        .filter((d) => d.code === "sql.command-context-write")
        .map((d) => [d.file, d.params?.form])
    const write = handler(
      `PERFORM set_config('${COMMAND_SETTING}', '{}', true);`
    )
    expect(await forms({ [HANDLER_FILE]: write })).toEqual([
      [HANDLER_FILE, "setConfig"],
    ])
    // Модуль самої підписки — закритий модуль виду: одна діагностика, не дві.
    expect(
      await forms({
        [HANDLER_FILE]: undefined,
        "event-subscriptions/StampContract/StampContract.sql": write,
      })
    ).toEqual([
      ["event-subscriptions/StampContract/StampContract.sql", "setConfig"],
    ])
    // Модуль прийнятої таблиці — борг, але обробник боргом не буває: його
    // судять і там, і теж одним записом.
    const TABLE_SQL = "custom-tables/T/T.sql"
    expect(
      await forms({
        [HANDLER_FILE]: undefined,
        "custom-tables/T/T.meta.json": customTable("T"),
        [TABLE_SQL]: write,
      })
    ).toEqual([[TABLE_SQL, "setConfig"]])
    // Зміна ролі в обробнику з модуля боргу — теж помилка, а не попередження
    // боргового SQL (`docs/architecture/application-sql.md` «Голови»): обробник
    // виконується посеред команди.
    expect(
      await forms({
        [HANDLER_FILE]: undefined,
        "custom-tables/T/T.meta.json": customTable("T"),
        [TABLE_SQL]: handler("SET ROLE simetra_owner;"),
      })
    ).toEqual([[TABLE_SQL, "setStatement"]])
    expect(
      await forms({
        [HANDLER_FILE]: handler("PERFORM set_config('app.x', '1', true);"),
      })
    ).toEqual([])
  })

  describe("a beforeWrite handler leaves the row mechanics alone", () => {
    const handler = (body: string) =>
      `CREATE FUNCTION app.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ ${body} $$;`
    // Процедури, які кличе обробник, — функції моделі; `CALL` обробнику
    // заборонено (`docs/architecture/application-sql.md` «Голови»), але
    // присвоєння механіки через `INOUT` судиться окремо. Процедура — борг, тож
    // перелік приймає його: предмет тут — присвоєння, а не ратчет.
    const routines = {
      "sql/app/routines.sql": ["bump", "swap", "log"]
        .map(
          (name) =>
            `CREATE PROCEDURE app.${name}(INOUT v int) LANGUAGE plpgsql AS $$ BEGIN END $$;`
        )
        .join("\n"),
    }
    const found = async (
      body: string,
      overrides: Record<string, unknown> = {},
      extra: Record<string, unknown> = {}
    ) =>
      (
        await compile(
          await acceptDebt(
            metaFiles(
              entries(overrides, {
                [HANDLER_FILE]: handler(body),
                ...routines,
                ...extra,
              })
            )
          )
        )
      ).diagnostics.map((d) => [
        d.code,
        d.file,
        d.pointer,
        d.params?.problem ?? d.params?.detail,
      ])
    // Оператор поза переліком обробника (`docs/architecture/application-sql.md`
    // «Голови») — окрема перевірка голів: присвоєння механіки судиться й тоді.
    const head = (detail: string) => [
      "sql.head-not-allowed",
      HANDLER_FILE,
      "",
      detail,
    ]
    const assigns = (problem: string) => [
      [
        "subscription.handler-assigns-mechanics",
        SUBSCRIPTION,
        "/handler",
        problem,
      ],
    ]

    it.each([
      ["BEGIN NEW.version := 1; RETURN NEW; END", "new.version"],
      ["BEGIN NEW.Updated_At := now(); RETURN NEW; END", "new.updated_at"],
      ["BEGIN NEW := OLD; RETURN NEW; END", "new"],
      ["BEGIN SELECT OLD.* INTO NEW; RETURN NEW; END", "new"],
      // Postgres приймає поле запису ціллю GET DIAGNOSTICS.
      [
        "BEGIN GET DIAGNOSTICS NEW.version = ROW_COUNT; RETURN NEW; END",
        "new.version",
        ["getdiag"],
      ],
      [
        "DECLARE r record; BEGIN r := NEW; r.version := 5; RETURN r; END",
        "RETURN r",
      ],
      ["BEGIN RETURN OLD; END", "RETURN OLD"],
      // Псевдонім дерево не несе зовсім, а змінна `new` затіняє запис тригера:
      // `RETURN new` тоді повертає інше, ніж бачить перевірка.
      [
        "DECLARE new ALIAS FOR OLD; BEGIN RETURN new; END",
        "declares a variable named NEW",
      ],
      [
        "BEGIN DECLARE new app.t := OLD; BEGIN RETURN new; END; END",
        "declares a variable named NEW",
      ],
      // Параметр `INOUT` процедури пише в аргумент без цілі в дереві.
      [
        "BEGIN CALL app.bump(NEW.version); RETURN NEW; END",
        "CALL app.bump(NEW.version)",
        ["call"],
      ],
      [
        "BEGIN CALL app.swap(NEW); RETURN NEW; END",
        "CALL app.swap(NEW)",
        ["call"],
      ],
      // `INTO` у безіменний рядок: ціль — розв'язана змінна, а не текст автора.
      [
        "DECLARE r ALIAS FOR NEW; BEGIN SELECT 1 INTO r.version; RETURN NEW; END",
        "new.version",
      ],
      [
        "DECLARE a int; r ALIAS FOR NEW; BEGIN SELECT 1, 2 INTO a, r.version; RETURN NEW; END",
        "new.version",
      ],
      [
        "DECLARE c CURSOR FOR SELECT 1; r ALIAS FOR NEW; BEGIN OPEN c; FETCH c INTO r.version; RETURN NEW; END",
        "new.version",
        ["open", "fetch"],
      ],
      [
        "DECLARE a int; c CURSOR FOR SELECT 1, 2; r ALIAS FOR NEW; BEGIN OPEN c; FETCH c INTO a, r.version; RETURN NEW; END",
        "new.version",
        ["open", "fetch"],
      ],
      [
        "<<b>> DECLARE a int; r ALIAS FOR NEW; BEGIN SELECT 1, 2 INTO a, b.r.version; RETURN NEW; END",
        "new.version",
      ],
      [
        "DECLARE r ALIAS FOR NEW; BEGIN INSERT INTO app.log (n) VALUES (1) RETURNING n INTO r.version; RETURN NEW; END",
        "new.version",
        ["InsertStmt"],
      ],
      // Ціль псевдоніма дерево не зберігає, а `NEW` живе й під міткою функції.
      [
        "DECLARE r ALIAS FOR NEW; BEGIN CALL app.bump(r.version); RETURN NEW; END",
        "CALL app.bump(r.version)",
        ["call"],
      ],
      [
        "BEGIN CALL app.bump(stamp.new.version); RETURN NEW; END",
        "CALL app.bump(stamp.new.version)",
        ["call"],
      ],
      [
        "BEGIN CALL app.swap(stamp.new); RETURN NEW; END",
        "CALL app.swap(stamp.new)",
        ["call"],
      ],
    ] as [string, string, string[]?][])(
      "%s",
      async (body, problem, heads = []) => {
        expect(await found(body)).toEqual([
          ...assigns(problem),
          ...heads.map(head),
        ])
      }
    )

    // Авторство — механіка (`docs/architecture/write-core.md` «Авторство й
    // порядок `BEFORE`-тригерів»): під командою його примушує тригер авторства,
    // тож обробник його не присвоює.
    it.each([
      ["BEGIN NEW.created_by_id := NULL; RETURN NEW; END", "new.created_by_id"],
      ["BEGIN NEW.updated_by_id := NULL; RETURN NEW; END", "new.updated_by_id"],
    ])("an authored source: %s", async (body, problem) => {
      expect(await found(body, {}, AUTHORED)).toEqual(assigns(problem))
    })

    // Колонку переходу пише лише її дія: грант `INSERT` присвоєння в тригері не
    // судить. Мутація: `beforeWriteMechanics` без `transitionWrittenOf`.
    it.each(["posted", "posted_at", "posted_by_id", "deletion_mark"])(
      "a document source: %s belongs to the transition",
      async (column) => {
        const act = {
          "catalogs/Users/Users.meta.json":
            AUTHORED["catalogs/Users/Users.meta.json"],
          "documents/Act/Act.meta.json": document("Act", {
            attributes: [attribute("note", { type: "String", length: 20 })],
          }),
        }
        const on = {
          sources: [{ kind: "Document", name: "Act" }],
          whenChanged: ["note"],
        }
        expect(
          await found(`BEGIN NEW.${column} := NULL; RETURN NEW; END`, on, act)
        ).toEqual(assigns(`new.${column}`))
        // Контроль: власний реквізит обробник змінює
        expect(
          await found("BEGIN NEW.note := NULL; RETURN NEW; END", on, act)
        ).toEqual([])
      }
    )

    it.each([
      [
        "BEGIN IF TG_OP = 'INSERT' THEN NEW.posted_at := now(); END IF; RETURN NEW; END",
        "new.posted_at",
      ],
      [
        "BEGIN IF TG_OP = 'UPDATE' THEN NEW.posted_at := now(); END IF; RETURN NEW; END",
        "new.posted_at",
      ],
      ["BEGIN NEW := OLD; RETURN NEW; END", "new"],
    ])("a document source: %s", async (body, problem) => {
      expect(
        await found(
          body,
          {
            sources: [{ kind: "Document", name: "Act" }],
            whenChanged: undefined,
          },
          { "documents/Act/Act.meta.json": document("Act") }
        )
      ).toEqual(assigns(problem))
    })

    // Заборона — за фактом виду, а не за назвою колонки.
    it("attributes named posted and published of a kind without those transitions are free", async () => {
      expect(
        await found(
          "BEGIN NEW.posted := true; NEW.published := true; RETURN NEW; END",
          {},
          {
            "catalogs/Contract/Contract.meta.json": catalog("Contract", {
              attributes: ["number", "posted", "published"].map((name) =>
                attribute(name, { type: "Boolean" })
              ),
            }),
          }
        )
      ).toEqual([])
    })

    // Без «Користувачів» колонки `postedBy` немає, тож її фізичне ім'я вільне.
    it("an attribute that took the free physical name posted_by_id is the application's", async () => {
      expect(
        await found(
          "BEGIN NEW.posted_by_id := NULL; RETURN NEW; END",
          {
            sources: [{ kind: "Document", name: "Act" }],
            whenChanged: undefined,
          },
          {
            "documents/Act/Act.meta.json": document("Act", {
              attributes: [
                attribute("poster", {
                  type: "UUID",
                  physicalName: "posted_by_id",
                }),
              ],
            }),
          }
        )
      ).toEqual([])
    })

    // Без прав проєкту компілятор відхиляє й сам `publicRead`; предмет тут —
    // лише обробник.
    it("a source with conditional publicRead: published belongs to the transition", async () => {
      expect(
        await found(
          "BEGIN NEW.published := true; RETURN NEW; END",
          {},
          {
            "catalogs/Contract/Contract.meta.json": catalog("Contract", {
              publicRead: { role: "authenticated", published: true },
              attributes: [attribute("number", { type: "String", length: 20 })],
            }),
          }
        )
      ).toContainEqual(assigns("new.published")[0])
    })

    it("dynamic SQL INTO NEW is stopped by the closed shell first", async () => {
      expect(
        await found("BEGIN EXECUTE 'SELECT 1' INTO NEW; RETURN NEW; END")
      ).toEqual([
        [
          "subscription.handler-not-closed",
          SUBSCRIPTION,
          "/handler",
          "dynamicSql",
        ],
      ])
    })

    it("an unparsable body is stopped by the closed shell", async () => {
      expect(
        await found("BEGIN SELEKT 1; NEW.version := 1; RETURN NEW; END")
      ).toEqual([
        ["subscription.handler-not-closed", SUBSCRIPTION, "/handler", "body"],
      ])
    })

    it("other columns of NEW, RETURN NEW and RETURN NULL are fine", async () => {
      expect(
        await found("BEGIN NEW.number := upper(NEW.number); RETURN NEW; END")
      ).toEqual([])
      // Присвоєння механіки `CALL` не робить, але обробник `CALL` не виконує.
      expect(
        await found("BEGIN CALL app.log(NEW.number); RETURN NEW; END")
      ).toEqual([head("call")])
      expect(
        await found(
          "BEGIN IF NEW.number = '' THEN RETURN NULL; END IF; RETURN NEW; END"
        )
      ).toEqual([])
    })

    it("an AFTER event or a source without mechanics is not checked", async () => {
      const body = "BEGIN NEW.version := 1; RETURN OLD; END"
      expect(await found(body, { event: "onWrite" })).toEqual([])
      expect(
        await found(
          body,
          {
            sources: [{ kind: "CustomTable", name: "Ledger" }],
            whenChanged: undefined,
          },
          {
            // Власна колонка `version` таблиці — не механіка.
            "custom-tables/Ledger/Ledger.meta.json": customTable("Ledger", {
              columns: [
                {
                  id: uuid(7101),
                  name: "id",
                  physicalName: "id",
                  type: "UUID",
                  notNull: true,
                },
                {
                  id: uuid(7102),
                  name: "version",
                  physicalName: "version",
                  type: "Integer",
                },
              ],
            }),
          }
        )
      ).toEqual([])
    })

    it("a handler shared with a beforeWrite subscription on mechanics is checked", async () => {
      const other = "event-subscriptions/AuditContract/AuditContract.meta.json"
      expect(
        await found(
          "BEGIN NEW.version := 1; RETURN NEW; END",
          { event: "onWrite" },
          {
            [other]: subscription({
              id: uuid(7002),
              name: "AuditContract",
              physicalName: "audit_contract",
            }),
          }
        )
      ).toEqual([
        [
          "subscription.handler-assigns-mechanics",
          other,
          "/handler",
          "new.version",
        ],
      ])
    })

    describe("and the rights carrier copies", () => {
      // Копія шляху `TaskComment` (власність через `task`) і її перший крок.
      const COPY = makeObjectName("task_id", undefined, "assignee_id")
      const carrierFound = async (body: string, event = "beforeWrite") => {
        const files = policyDomain({ [COUNT_COMMENT_FILE]: { event } })
        files.set(
          COUNT_COMMENT_SQL_FILE,
          `CREATE FUNCTION public.count_comment() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ ${body} $$;`
        )
        // Викликані обробником — функції моделі: `log` — функція-запит
        // (`docs/architecture/application-sql.md` «Голови»), процедура — борг.
        files.set(
          "sql/public/routines.sql",
          "CREATE PROCEDURE public.bump(INOUT v uuid) LANGUAGE plpgsql AS $$ BEGIN END $$;\n" +
            "CREATE FUNCTION public.log(r jsonb) RETURNS void LANGUAGE sql VOLATILE SET search_path = '' AS $$ SELECT $$;"
        )
        return (await compile(await acceptDebt(files))).diagnostics.map((d) => [
          d.code,
          d.file,
          d.pointer,
          d.params?.column,
        ])
      }
      const at = (code: string, column: string) => [
        code,
        COUNT_COMMENT_FILE,
        "/handler",
        column,
      ]
      const assigns = (column: string) => [
        at("subscription.handler-assigns-carrier", column),
      ]
      const reads = (column: string) => [
        at("subscription.handler-reads-carrier", column),
      ]
      // `CALL` і `INSERT` обробнику заборонено
      // (`docs/architecture/application-sql.md` «Голови») — окрема перевірка.
      const statement = [
        "sql.head-not-allowed",
        COUNT_COMMENT_SQL_FILE,
        "",
        undefined,
      ]

      it.each([
        [`BEGIN NEW.${COPY} := NULL; RETURN NEW; END`, assigns(COPY)],
        ["BEGIN NEW.task_id := NULL; RETURN NEW; END", assigns("task_id")],
        // Параметр `INOUT` процедури пише в перший крок шляху.
        [
          "BEGIN CALL public.bump(NEW.task_id); RETURN NEW; END",
          [...assigns("task_id"), statement],
        ],
        [
          `BEGIN IF NEW.${COPY} IS NULL THEN RETURN NULL; END IF; RETURN NEW; END`,
          reads(COPY),
        ],
        [`BEGIN NEW.description := NEW.${COPY}; RETURN NEW; END`, reads(COPY)],
        [
          `BEGIN INSERT INTO public.comment_counter (comment_id) VALUES (NEW.${COPY}); RETURN NEW; END`,
          [...reads(COPY), statement],
        ],
        [`DECLARE c uuid := NEW.${COPY}; BEGIN RETURN NEW; END`, reads(COPY)],
        // Запис цілком — звичайний патерн журналу; копії в ньому не читаються
        // як окреме значення.
        ["BEGIN PERFORM public.log(to_jsonb(NEW)); RETURN NEW; END", []],
        ["BEGIN PERFORM public.log(NEW); RETURN NEW; END", []],
        ["DECLARE r record; BEGIN SELECT NEW.* INTO r; RETURN NEW; END", []],
        [
          "BEGIN NEW.description := upper(NEW.description); RETURN NEW; END",
          [],
        ],
      ])("%s", async (body, expected) => {
        expect(await carrierFound(body)).toEqual(expected)
      })

      it("an AFTER handler is not checked: Postgres ignores its row", async () => {
        expect(
          await carrierFound(
            `BEGIN NEW.task_id := NEW.${COPY}; RETURN NEW; END`,
            "onWrite"
          )
        ).toEqual([])
      })
    })

    // Ключ запису тримає лише колонковий грант, а присвоєння тригера він не
    // судить (доказ на базі — `command-grants.db.test.ts`).
    describe("and the record key of an independent register", () => {
      const PRICE = { kind: "InformationRegister", name: "SubjectPrice" }
      const TASK = { kind: "Catalog", name: "TaskComment" }
      const keyFound = async (
        body: string,
        sources: unknown[] = [PRICE],
        event = "beforeWrite"
      ) => {
        const files = policyDomain(periodicRegister(), postingK3Layer(), {
          [COUNT_COMMENT_FILE]: { event, sources },
        })
        files.set(
          COUNT_COMMENT_SQL_FILE,
          `CREATE FUNCTION public.count_comment() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ ${body} $$;`
        )
        // Шар проведення попереджає про вид скоупу без читача — не предмет тут.
        return (await compile(await acceptDebt(files))).diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.file, d.pointer, d.params?.problem])
      }
      const refused = (problem: string, code = "record-key") => [
        [
          `subscription.handler-assigns-${code}`,
          COUNT_COMMENT_FILE,
          "/handler",
          problem,
        ],
      ]

      it.each([
        ["the scope", "NEW.org_id := NULL;", "new.org_id"],
        ["a dimension", "NEW.region_id := NULL;", "new.region_id"],
        [
          "the type of a polymorphic dimension",
          "NEW.subject_type := 'region';",
          "new.subject_type",
        ],
        [
          "the id of a polymorphic dimension",
          "NEW.Subject_Id := NULL;",
          "new.subject_id",
        ],
        ["the period", "NEW.period := now();", "new.period"],
        ["the whole row", "NEW := OLD;", "new"],
      ])("refuses to assign %s", async (_, statement, problem) => {
        expect(await keyFound(`BEGIN ${statement} RETURN NEW; END`)).toEqual(
          refused(problem)
        )
      })

      it("refuses to return another row", async () => {
        expect(await keyFound("BEGIN RETURN OLD; END")).toEqual(
          refused("RETURN OLD")
        )
      })

      it("leaves resources, attributes and an AFTER event alone", async () => {
        expect(
          await keyFound(
            "BEGIN NEW.price := 1; NEW.comment := 'x'; RETURN NEW; END"
          )
        ).toEqual([])
        expect(
          await keyFound(
            "BEGIN NEW.region_id := NULL; RETURN NEW; END",
            [PRICE],
            "onWrite"
          )
        ).toEqual([])
      })

      it("tells the mechanics of another source from the key", async () => {
        const both = [TASK, PRICE]
        expect(
          await keyFound("BEGIN NEW.version := 1; RETURN NEW; END", both)
        ).toEqual(refused("new.version", "mechanics"))
        expect(
          await keyFound("BEGIN NEW.period := now(); RETURN NEW; END", both)
        ).toEqual(refused("new.period"))
      })
    })
  })

  // Рух обчислює лише запит рухів (ADR-0206).
  describe("a register with a recorder", () => {
    const HOURS = { kind: "AccumulationRegister", name: "TaskHours" }
    const NOTE = { kind: "InformationRegister", name: "ReportNote" }
    const PRICE = { kind: "InformationRegister", name: "SubjectPrice" }
    const COMMENT = { kind: "Catalog", name: "TaskComment" }
    const sourceFound = async (sources: unknown[], event = "beforeWrite") => {
      const files = policyDomain(periodicRegister(), postingK3Layer(), {
        [COUNT_COMMENT_FILE]: { event, sources },
      })
      return (await compile(await acceptDebt(files))).diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.pointer, d.params])
    }
    const refused = (
      [index, source]: readonly [number, string],
      event: string
    ) => [
      "subscription.source-movements",
      COUNT_COMMENT_FILE,
      `/sources/${index}`,
      { source, event },
    ]

    it.each([
      [
        "an accumulation register",
        [HOURS],
        [0, "AccumulationRegister.TaskHours"],
      ],
      [
        "a subordinate information register",
        [NOTE],
        [0, "InformationRegister.ReportNote"],
      ],
      [
        "one of several sources",
        [COMMENT, HOURS, PRICE],
        [1, "AccumulationRegister.TaskHours"],
      ],
    ] as const)(
      "is no source of an event before the row: %s",
      async (_, sources, at) => {
        for (const event of ["beforeWrite", "beforeDelete"])
          expect(await sourceFound([...sources], event)).toEqual([
            refused(at, event),
          ])
      }
    )

    it("keeps the events after the row, and an independent register keeps all", async () => {
      for (const event of ["onWrite", "onDelete"])
        expect(await sourceFound([HOURS, NOTE], event)).toEqual([])
      for (const event of ["beforeWrite", "beforeDelete"])
        expect(await sourceFound([PRICE], event)).toEqual([])
    })
  })

  // Скоуп рядка називає команда: `docs/architecture/write-core.md`.
  describe("a beforeWrite handler and the scope", () => {
    const COMMENT = { kind: "Catalog", name: "TaskComment" }
    const TASK = { kind: "Document", name: "Task" }
    const ROOT = { kind: "Catalog", name: "Organization" }
    const USERS = { kind: "Catalog", name: "Users" }
    const RATE = { kind: "Constant", name: "Rate" }
    const scopeFound = async (
      body: string,
      sources: unknown[] = [COMMENT],
      event = "beforeWrite",
      layer: Layer = {}
    ) => {
      const files = policyDomain(layer, {
        [COUNT_COMMENT_FILE]: { event, sources },
      })
      files.set(
        COUNT_COMMENT_SQL_FILE,
        `CREATE FUNCTION public.count_comment() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ ${body} $$;`
      )
      files.set(
        "sql/public/routines.sql",
        "CREATE PROCEDURE public.bump(INOUT v uuid) LANGUAGE plpgsql AS $$ BEGIN END $$;\n" +
          "CREATE FUNCTION public.pick() RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT NULL::uuid $$;"
      )
      return (await compile(await acceptDebt(files))).diagnostics
        .filter(
          (d) => d.severity === "error" && d.code !== "sql.head-not-allowed"
        )
        .map((d) => [d.code, d.file, d.pointer, d.params?.problem])
    }
    const refused = (problem: string, code = "scope") => [
      [
        `subscription.handler-assigns-${code}`,
        COUNT_COMMENT_FILE,
        "/handler",
        problem,
      ],
    ]

    it.each([
      ["a catalog", COMMENT, "org_id"],
      ["a document", TASK, "org_id"],
      ["the key of a scope root", ROOT, "id"],
    ])("refuses to assign it in %s", async (_, source, column) => {
      expect(
        await scopeFound(`BEGIN NEW.${column} := NULL; RETURN NEW; END`, [
          source,
        ])
      ).toEqual(refused(`new.${column}`))
    })

    it.each([
      ["SELECT … INTO", "SELECT public.pick() INTO NEW.org_id;", "new.org_id"],
      [
        "one of several targets",
        "SELECT 'x', NULL::uuid INTO NEW.description, NEW.org_id;",
        "new.org_id",
      ],
      ["a quoted name", 'NEW."org_id" := NULL;', "new.org_id"],
      ["a helper with INOUT", "CALL public.bump(NEW.org_id);", undefined],
    ])("refuses %s", async (_, statement, problem) => {
      const found = await scopeFound(`BEGIN ${statement} RETURN NEW; END`)
      expect(found.map(([code]) => code)).toEqual([
        "subscription.handler-assigns-scope",
      ])
      if (problem !== undefined) expect(found).toEqual(refused(problem))
    })

    // Підміну рядка називає механіка, а без неї (константа) — сам скоуп.
    it("refuses to replace the row", async () => {
      const body = "BEGIN NEW := OLD; RETURN NEW; END"
      expect(await scopeFound(body)).toEqual(refused("new", "mechanics"))
      expect(
        await scopeFound(body, [RATE], "beforeWrite", {
          "constants/Rate/Rate.meta.json": {
            id: uuid(7990),
            kind: "Constant",
            name: "Rate",
            physicalName: "rate_const",
            kindLabel: "rate_const",
            scope: "org",
            type: "Integer",
          },
        })
      ).toEqual(refused("new"))
    })

    // Глобальний корінь колонки скоупу не має: його ключ називає вид скоупу.
    it("refuses the key of the users catalog as a scope root", async () => {
      const own = "BEGIN NEW.id := NULL; RETURN NEW; END"
      expect(await scopeFound(own, [USERS])).toEqual([])
      expect(
        await scopeFound(own, [USERS], "beforeWrite", {
          [PROJECT_FILE]: {
            scopeKinds: [
              ORG_SCOPE_KIND,
              {
                id: uuid(7991),
                name: "person",
                physicalName: "person_id",
                root: { object: USERS },
                setFunction: { schema: "public", name: "my_person" },
              },
            ],
          },
        })
      ).toEqual(refused("new.id"))
    })

    it("one source with a scope is enough", async () => {
      expect(
        await scopeFound("BEGIN NEW.org_id := NULL; RETURN NEW; END", [
          USERS,
          COMMENT,
        ])
      ).toEqual(refused("new.org_id"))
    })

    it("leaves an attribute, a read and an AFTER event alone", async () => {
      expect(
        await scopeFound(
          "BEGIN IF NEW.org_id IS NULL THEN RAISE EXCEPTION 'x'; END IF; NEW.description := 'x'; RETURN NEW; END"
        )
      ).toEqual([])
      expect(
        await scopeFound(
          "BEGIN NEW.org_id := NULL; RETURN NEW; END",
          [COMMENT],
          "onWrite"
        )
      ).toEqual([])
    })
  })

  it("a subscription on an enumeration is an error", async () => {
    expect(
      await codes(
        entries(
          {
            sources: [{ kind: "Enumeration", name: "Color" }],
            whenChanged: undefined,
          },
          {
            "enumerations/Color/Color.meta.json": {
              id: uuid(7002),
              kind: "Enumeration",
              name: "Color",
              physicalName: "color",
              values: [],
            },
          }
        )
      )
    ).toEqual([["subscription.source-not-table", SUBSCRIPTION, "/sources/0"]])
  })

  it("the trigger base name is assigned once", async () => {
    const result = await compile(
      metaFiles(entries({ physicalName: "stamp_contract_v2" })),
      { baseline: metaFiles(entries()) }
    )
    expect(
      result.diagnostics.map((d) => [d.code, d.file, d.pointer, d.params])
    ).toEqual([
      [
        "identity.assigned-once-changed",
        SUBSCRIPTION,
        "/physicalName",
        {
          field: "physicalName",
          before: "stamp_contract",
          after: "stamp_contract_v2",
        },
      ],
    ])
  })

  it("a subscription cannot be referenced", async () => {
    expect(
      await codes(
        entries(
          {},
          {
            "catalogs/Contract/Contract.meta.json": catalog("Contract", {
              attributes: [
                attribute("number", { type: "String", length: 20 }),
                attribute("hook", {
                  type: "Ref",
                  ref: { kind: "EventSubscription", name: "StampContract" },
                }),
              ],
            }),
          }
        )
      )
    ).toEqual([
      [
        "reference.not-referenceable",
        "catalogs/Contract/Contract.meta.json",
        "/attributes/1/ref",
      ],
    ])
  })
})

describe("subscriptions on the tenant creation tables", () => {
  // Функція гранту вставляє рядки членства й призначення творця від імені
  // власника (`docs/architecture/rights-administration.md` «Системні об'єкти
  // прав»): SQL-підписка на цю вставку йшла б повз команду, а хук команди
  // членства бачить ту саму чернетку. Подія запису завжди має тригер `INSERT`
  // (з `whenChanged` — окремий), тож лише подія видалення вставки не зачіпає.
  const tenantSubscription = (
    source: [kind: string, name: string],
    event: string
  ) => {
    const files = policyDomain(tenantSelfService(), tenantOperator(), {
      [SUBSCRIPTION]: subscription({
        sources: [{ kind: source[0], name: source[1] }],
        event,
        whenChanged: undefined,
      }),
    })
    files.set(HANDLER_FILE, HANDLER_SQL)
    return files
  }
  const rootCodes = async (files: Map<string, string>) =>
    (await compile(await acceptDebt(files))).diagnostics
      .filter((d) => d.code.startsWith("rights.root-"))
      .map((d) => [d.code, d.file, d.pointer, d.params])

  it.each([
    ["the membership catalog", "OrgMember", "beforeWrite"],
    ["the membership catalog", "OrgMember", "onWrite"],
    ["the role assignments", "OrgRoleAssignments", "beforeWrite"],
    ["the role assignments", "OrgRoleAssignments", "onWrite"],
  ])(
    "a write subscription on %s of a root creator kind is an error (%s, %s)",
    async (_, name, event) => {
      expect(
        await rootCodes(tenantSubscription(["Catalog", name], event))
      ).toEqual([
        [
          "rights.root-creator-subscription",
          SUBSCRIPTION,
          "/sources/0",
          { source: name, scopeKind: "org" },
        ],
      ])
    }
  )

  it.each([
    ["a delete event on the membership catalog", "OrgMember", "onDelete"],
    [
      "a delete event on the role assignments",
      "OrgRoleAssignments",
      "beforeDelete",
    ],
    [
      "a write event on the members of a kind without a root creator",
      "BranchMember",
      "onWrite",
    ],
  ])("%s is fine", async (_, name, event) => {
    expect(
      await rootCodes(tenantSubscription(["Catalog", name], event))
    ).toEqual([])
  })
})

describe("subscriptions on the membership catalog of a kind with invitations", () => {
  // Прийняття оновлює рядок членства від власника таблиць (спека запрошень
  // §8): SQL-обробник ішов би від його імені. Подія запису завжди має тригер
  // `UPDATE`, а `whenChanged` її не звільняє — умова судить колонки після
  // тригерів `BEFORE`, тож правило не вгадує, що прийняття їх не змінить.
  const memberSubscription = (
    source: string,
    event: string,
    fields: { invitations?: boolean; whenChanged?: string[] } = {}
  ) => {
    const files = policyDomain(
      fields.invitations === false
        ? {}
        : { [PROJECT_FILE]: { invitations: { expiresInHours: 72 } } },
      {
        [SUBSCRIPTION]: subscription({
          sources: [{ kind: "Catalog", name: source }],
          event,
          whenChanged: fields.whenChanged,
        }),
      }
    )
    files.set(HANDLER_FILE, HANDLER_SQL)
    return files
  }
  const invitationCodes = async (files: Map<string, string>) =>
    (await compile(await acceptDebt(files))).diagnostics
      .filter((d) => d.code === "rights.invitation-subscription")
      .map((d) => [d.code, d.severity, d.file, d.pointer, d.params])

  it.each([
    ["beforeWrite", undefined],
    ["onWrite", undefined],
    ["onWrite", ["description"]],
  ])(
    "a %s subscription (whenChanged %s) is an error",
    async (event, whenChanged) => {
      expect(
        await invitationCodes(
          memberSubscription("OrgMember", event, { whenChanged })
        )
      ).toEqual([
        [
          "rights.invitation-subscription",
          "error",
          SUBSCRIPTION,
          "/sources/0",
          { source: "OrgMember", scopeKind: "org" },
        ],
      ])
    }
  )

  it.each([
    ["a delete event on the membership catalog", "OrgMember", "onDelete", {}],
    [
      "a write event on the role assignments",
      "OrgRoleAssignments",
      "onWrite",
      {},
    ],
    [
      "a write event without invitations",
      "OrgMember",
      "onWrite",
      { invitations: false },
    ],
  ])("%s is fine", async (_, source, event, fields) => {
    expect(
      await invitationCodes(memberSubscription(source, event, fields))
    ).toEqual([])
  })
})
