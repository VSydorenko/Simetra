import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  SESSION_CLAIMS_SETTING,
  defineObjectModule,
  quoteIdent,
  type Filter,
  type ObjectModule,
  type Operation,
  type OrderBy,
  type RuntimeCatalog,
  CommandFailure,
} from "simetra/model"
import {
  fromPgPool,
  type CommandDatabase,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  GAUGE_TABLE,
  setLocalSetting,
  superuserClient,
} from "../../../simetra/test/support"
import {
  ownerLoginOf,
  seedMarker,
  sessionOf,
  withCopy,
  withGroupRole,
  withRuntimeLogin,
} from "./support/db"

import {
  AMOUNT,
  BIG,
  type Env,
  GAUGE,
  GAUGE_LOG,
  gaugeCreate,
  header,
  heldEnv,
  MODULE_KEY,
  refusal,
  REQUEST_ROLE,
  runtimeOver,
} from "./command-runtime.support"
/**
 * Рантайм команд (`simetra/server`) над тінню рушія: справжній `pg.Pool`
 * тегованої ролі входу (форма `simetra_runtime`: членства лише з `SET`). Видимість рядків (RLS), замки, права
 * ядра й стан сесії між транзакціями вирішує Postgres — порт-фейк unit-тестів
 * T3 цього не доводить. Засів закомічений: кожна команда — окрема транзакція
 * окремого з'єднання пулу. Ціль — одна на файл (одне розгортання), кейси йдуть
 * послідовно й беруть свіжі рядки. Спільна підготовка —
 * `command-runtime.support.ts`.
 */

describe("command runtime over the engine target", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  const runtime = (
    database: CommandDatabase,
    options: Partial<CommandRuntimeOptions> = {}
  ): Promise<CommandRuntime> => runtimeOver(env, database, options)

  const exists = async (table: string, id: string): Promise<boolean> =>
    (await env.owner.query(`SELECT 1 FROM public.${table} WHERE id = $1`, [id]))
      .rowCount === 1

  /** Версія рядка `Gauge` у базі — читанням власника, повз рантайм. */
  const storedVersion = async (id: string): Promise<number> =>
    Number(
      (
        await env.owner.query<{ v: string }>(
          `SELECT version::text AS v FROM public.${GAUGE_TABLE} WHERE id = $1`,
          [id]
        )
      ).rows[0]!.v
    )

  /** Рядки ТЧ `lines` у базі — читанням власника, повз рантайм. */
  const linesOf = async (id: string) =>
    (
      await env.owner.query(
        "SELECT id, line_number, qty::text AS qty, note FROM public.gauge_lines WHERE parent_id = $1 ORDER BY line_number",
        [id]
      )
    ).rows

  const createGauge = (id: string, extra: Record<string, unknown> = {}) =>
    gaugeCreate(env, id, extra)

  // Рядок ядра й рядок читання — з бази, через той самий `decodeRow`; збіг
  // значень без втрат (Numeric на 20 цифр, BigInt понад 2^53, Json, Bytes,
  // мітка перерахування, пара) доводить лише Postgres
  // (`docs/architecture/data-read.md` «Кодек»).
  it("create → update → markDeletion: values without loss, equal to runtime.read", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const id = randomUUID()
    const line = randomUUID()
    const second = randomUUID()
    const payload = { a: [1, "x", null, { b: true }] }
    const created = await rt.run(env.me.session, {
      ...createGauge(id, {
        amount: AMOUNT,
        counter: BIG,
        payload,
        blob: "\\x00ff",
        level: "High",
        subject: { type: "Catalog.Region", id: env.region },
        marks: [1n, BIG],
      }),
      tabularSections: { lines: [{ ref: line, qty: "1.5", note: "first" }] },
    })
    const row = created.operations[0]!.row
    expect(row).toMatchObject({
      ref: id,
      org: env.me.org,
      amount: AMOUNT,
      counter: BIG,
      payload,
      blob: "\\x00ff",
      level: "High",
      subject: { type: "Catalog.Region", id: env.region },
      marks: [1n, BIG],
      deletionMark: false,
      version: expect.any(Number),
    })
    // Рядки ТЧ — точно, за іменами каталогу: ключ рядка під `keyName` ТЧ,
    // власник і номер рядка — як у типі рядка кодогену, `Numeric` з повним
    // масштабом колонки.
    expect(row!.tabularSections).toEqual({
      lines: [
        {
          ref: line,
          parent: id,
          lineNumber: 1,
          org: env.me.org,
          qty: "1.5000000000",
          note: "first",
        },
      ],
    })
    const read = async () => rt.read(env.me.session, { object: GAUGE, id })
    expect(await read()).toEqual({ rows: [header(row!)] })
    // Серверне читання повертає лише шапку (`to_jsonb` рядка таблиці об'єкта),
    // тож ТЧ у базі звіряє незалежний `SELECT` власника.
    expect(await linesOf(id)).toEqual([
      { id: line, line_number: 1, qty: "1.5000000000", note: "first" },
    ])
    expect(created.changes).toEqual([
      {
        object: GAUGE,
        scopeKind: env.catalog.objects.find((o) => o.name === "Gauge")!
          .scopeKindId,
        scope: env.me.org,
        id,
        version: row!.version,
        operation: "create",
      },
    ])

    const updated = await rt.run(env.me.session, {
      action: "update",
      object: GAUGE,
      id,
      expectedVersion: row!.version as number,
      values: { amount: "-0.5", counter: -BIG, level: "Low", marks: [] },
      tabularSections: {
        lines: [
          { ref: second, qty: AMOUNT, note: "second" },
          { ref: line, qty: "-2.25", note: "edited" },
        ],
      },
    })
    const next = updated.operations[0]!.row
    expect(next!.tabularSections).toEqual({
      lines: [
        {
          ref: second,
          parent: id,
          lineNumber: 1,
          org: env.me.org,
          qty: AMOUNT,
          note: "second",
        },
        {
          ref: line,
          parent: id,
          lineNumber: 2,
          org: env.me.org,
          qty: "-2.2500000000",
          note: "edited",
        },
      ],
    })
    expect(await linesOf(id)).toEqual([
      { id: second, line_number: 1, qty: AMOUNT, note: "second" },
      { id: line, line_number: 2, qty: "-2.2500000000", note: "edited" },
    ])
    expect(next).toMatchObject({
      amount: "-0.5000000000",
      counter: -BIG,
      level: "Low",
      marks: [],
    })
    expect(next!.version).toBeGreaterThan(row!.version as number)
    expect(await read()).toEqual({ rows: [header(next!)] })

    const marked = await rt.run(env.me.session, {
      action: "markDeletion",
      object: GAUGE,
      id,
      expectedVersion: next!.version as number,
      mark: true,
    })
    const last = marked.operations[0]!.row
    expect(last).toMatchObject({ deletionMark: true })
    expect(await read()).toEqual({ rows: [header(last!)] })
  })

  // Чужий рядок RLS ховає так само, як відсутній: відмова не має розкрити,
  // що рядок існує (`docs/architecture/rights.md` «Політики запису й ядро
  // команди»).
  it("update of a foreign and of a missing row is the same no-right refusal", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const update = (id: string): Operation => ({
      action: "update",
      object: GAUGE,
      id,
      expectedVersion: 1,
      values: { amount: "1" },
    })
    const foreign = await refusal(rt.run(env.me.session, update(env.foreign)))
    expect(foreign).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
    })
    expect(await refusal(rt.run(env.me.session, update(randomUUID())))).toEqual(
      foreign
    )
  })

  // Контекст кожної фази ставиться окремим оператором безпосередньо перед її
  // ядром: зовнішня фаза під контекстом фази `ctx.run` дістала б відмову ядра
  // (`docs/architecture/rights.md` «Політики запису й ядро команди»).
  it("onWrite with ctx.run writes both rows, each under its own phase context", async () => {
    const log = randomUUID()
    const module = defineObjectModule({
      onWrite: async ({ ctx }) => {
        await ctx.run({
          action: "create",
          object: GAUGE_LOG,
          id: log,
          values: { description: "Log", org: env.me.org, note: "from hook" },
        })
      },
    })
    const rt = await runtime(fromPgPool(env.direct), {
      objectModules: { [MODULE_KEY]: module as ObjectModule<object> },
    })
    const id = randomUUID()
    const result = await rt.run(env.me.session, createGauge(id))
    expect(
      result.changes.map((c) => [c.object.name, c.id, c.operation])
    ).toEqual([
      ["Gauge", id, "create"],
      ["GaugeLog", log, "create"],
    ])
    expect(await exists(GAUGE_TABLE, id)).toBe(true)
    expect(await exists("gauge_log", log)).toBe(true)
  })

  // Звірка — факт входу (ADR-0204): поля судить замок, тож правка іншого поля
  // проходить і з хуком, а хук читає вже чужу зміну.
  it("expectedValues on an object with beforeWrite: a concurrent change of another field passes, and the hook reads it; the same field is conflict fields", async () => {
    const seen: unknown[] = []
    const plain = await runtime(fromPgPool(env.direct))
    const hooked = await runtime(fromPgPool(env.direct), {
      objectModules: {
        [MODULE_KEY]: defineObjectModule({
          beforeWrite: async ({ ctx, draft }) => {
            const { rows } = await ctx.read({ object: GAUGE, id: ctx.id })
            seen.push(rows[0]?.reading)
            return draft
          },
        }) as ObjectModule<object>,
      },
    })
    const id = randomUUID()
    const created = (
      await plain.run(env.me.session, createGauge(id, { amount: "1" }))
    ).operations[0]!.row!
    const stale = created.version as number
    const other = (
      await plain.run(env.me.session, {
        action: "update",
        object: GAUGE,
        id,
        expectedVersion: stale,
        values: { reading: 7 },
      })
    ).operations[0]!.row!
    const change: Operation = {
      action: "update",
      object: GAUGE,
      id,
      expectedVersion: stale,
      values: { amount: "2" },
      expectedValues: { amount: "1" },
    }
    const done = (await hooked.run(env.me.session, change)).operations[0]!
    expect(done.row).toMatchObject({ amount: "2.0000000000", reading: 7 })
    expect(done.previousVersion).toBe(other.version)
    expect(seen).toEqual([7])
    // Та сама база вдруге: поле вже інше, і хук не йде.
    for (const rt of [hooked, plain])
      expect(await refusal(rt.run(env.me.session, change))).toEqual({
        fate: "not_applied",
        code: "command.conflict",
        reason: "fields",
        object: GAUGE,
        currentVersion: done.writtenVersion,
      })
    expect(seen).toEqual([7])
  })

  // «До» — версія рядка під замком (`docs/architecture/posting.md` «Версія
  // «до»»): її знає лише ядро в базі. Чужа зміна іншого поля стоїть між
  // читанням клієнта й записом у кожному сценарії: звірка за полями проходить
  // із застарілою версією, звірка за версією відмовляє їй і вимагає чинної.
  // Очікувану версію дає `SELECT` власника після чужої зміни.
  it.each<{
    name: string
    hooked: boolean
    judgedBy: "fields" | "version"
    write: Record<string, unknown>
    outcome: Record<string, unknown>
  }>([
    {
      name: "update by fields",
      hooked: false,
      judgedBy: "fields",
      write: {
        action: "update",
        values: { amount: "2" },
        expectedValues: { amount: "1" },
      },
      outcome: { amount: "2.0000000000", reading: 7 },
    },
    {
      name: "update by version",
      hooked: false,
      judgedBy: "version",
      write: { action: "update", values: { amount: "2" } },
      outcome: { amount: "2.0000000000", reading: 7 },
    },
    {
      name: "update with expectedValues on an object with beforeWrite",
      hooked: true,
      judgedBy: "fields",
      write: {
        action: "update",
        values: { amount: "2" },
        expectedValues: { amount: "1" },
      },
      outcome: { amount: "2.0000000000", reading: 7 },
    },
    {
      name: "markDeletion on an object with beforeWrite",
      hooked: true,
      judgedBy: "version",
      write: { action: "markDeletion", mark: true },
      outcome: { deletionMark: true, amount: "1.0000000000", reading: 7 },
    },
    {
      name: "markDeletion",
      hooked: false,
      judgedBy: "version",
      write: { action: "markDeletion", mark: true },
      outcome: { deletionMark: true, amount: "1.0000000000", reading: 7 },
    },
  ])(
    "previousVersion after a foreign change is the version under the lock: $name",
    async ({ hooked, judgedBy, write, outcome }) => {
      const plain = await runtime(fromPgPool(env.direct))
      const rt = hooked
        ? await runtime(fromPgPool(env.direct), {
            objectModules: {
              [MODULE_KEY]: defineObjectModule({
                beforeWrite: ({ draft }) => draft,
              }) as ObjectModule<object>,
            },
          })
        : plain
      const id = randomUUID()
      await plain.run(env.me.session, createGauge(id, { amount: "1" }))
      const stale = await storedVersion(id)
      await plain.run(env.me.session, {
        action: "update",
        object: GAUGE,
        id,
        expectedVersion: stale,
        values: { reading: 7 },
      })
      const current = await storedVersion(id)
      expect(current).not.toBe(stale)
      const operation = (expectedVersion: number) =>
        ({ ...write, object: GAUGE, id, expectedVersion }) as Operation

      if (judgedBy === "version") {
        expect(
          await refusal(rt.run(env.me.session, operation(stale)))
        ).toMatchObject({
          code: "command.conflict",
          reason: "version",
          currentVersion: current,
        })
      }
      const done = await rt.run(
        env.me.session,
        operation(judgedBy === "fields" ? stale : current)
      )
      expect(done.operations[0]!.row).toMatchObject(outcome)
      expect(await storedVersion(id)).not.toBe(current)
      expect(done.operations.map((o) => o.previousVersion)).toEqual([current])
      expect(done.operations.map((o) => o.writtenVersion)).toEqual([
        await storedVersion(id),
      ])
    }
  )

  // Зсув позицій видно лише на рядках з різними версіями: схема передачі
  // судить довжину масиву, а не порядок.
  it("previousVersion and writtenVersion of a batch of two updates follow the operation positions", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const [a, b] = [randomUUID(), randomUUID()]
    await rt.run(env.me.session, [createGauge(a), createGauge(b)])
    const before = [await storedVersion(a), await storedVersion(b)]
    expect(before[0]).not.toBe(before[1])
    const update = (id: string, expectedVersion: number): Operation => ({
      action: "update",
      object: GAUGE,
      id,
      expectedVersion,
      values: { amount: "2" },
    })
    const done = await rt.run(env.me.session, [
      update(a, before[0]!),
      update(b, before[1]!),
    ])
    expect(done.operations.map(({ row: r }) => r!.ref)).toEqual([a, b])
    expect(done.operations.map((o) => o.previousVersion)).toEqual(before)
    const after = [await storedVersion(a), await storedVersion(b)]
    expect(after[0]).not.toBe(after[1])
    expect(done.operations.map((o) => o.writtenVersion)).toEqual(after)
  })

  // І-3а: `onWrite` пише той самий рядок. Наслідок для клієнта — `conflict` від
  // ядра за версією «після» й ціле значення хука — доводить лише Postgres.
  it("writtenVersion is the version before onWrite: the next command with it conflicts and the hook's value stays", async () => {
    const id = randomUUID()
    let nested = false
    const rt = await runtime(fromPgPool(env.direct), {
      objectModules: {
        [MODULE_KEY]: defineObjectModule({
          async onWrite({ ctx, row }) {
            if (nested) return
            nested = true
            await ctx.run({
              action: "update",
              object: GAUGE,
              id,
              expectedVersion: (row as { version: number }).version,
              values: { reading: 7 },
            })
          },
        }) as ObjectModule<object>,
      },
    })
    const done = await rt.run(env.me.session, createGauge(id))
    const stored = await storedVersion(id)
    const written = done.operations[0]!.writtenVersion
    // Запис хука пішов далі за версію операції.
    expect(done.changes.map((c) => c.version)).toEqual([written, stored])
    expect(written).not.toBe(stored)
    expect(
      await refusal(
        rt.run(env.me.session, {
          action: "update",
          object: GAUGE,
          id,
          expectedVersion: written as number,
          values: { reading: 1 },
        })
      )
    ).toMatchObject({
      code: "command.conflict",
      reason: "version",
      currentVersion: stored,
    })
    expect(
      (await rt.read(env.me.session, { object: GAUGE, id })) as unknown
    ).toMatchObject({ rows: [{ reading: 7, version: stored }] })
  })

  // Відмову дає ядро другого об'єкта всередині фази першого: чия вона, видно
  // лише на справжній вкладеній фазі. За назвою клієнт лишає введене.
  it("a version conflict of another object changed by a hook names that object", async () => {
    const log = randomUUID()
    const plain = await runtime(fromPgPool(env.direct))
    const { version } = (
      await plain.run(env.me.session, {
        action: "create",
        object: GAUGE_LOG,
        id: log,
        values: { description: "Log", org: env.me.org, note: "seed" },
      })
    ).operations[0]!.row as { version: number }
    const rt = await runtime(fromPgPool(env.direct), {
      objectModules: {
        [MODULE_KEY]: defineObjectModule({
          onWrite: async ({ ctx }) => {
            await ctx.run({
              action: "update",
              object: GAUGE_LOG,
              id: log,
              expectedVersion: version + 1,
              values: { note: "stale" },
            })
          },
        }) as ObjectModule<object>,
      },
    })
    const id = randomUUID()
    expect(await refusal(rt.run(env.me.session, createGauge(id)))).toEqual({
      code: "command.conflict",
      reason: "version",
      object: GAUGE_LOG,
      currentVersion: version,
      fate: "not_applied",
    })
    expect(await exists(GAUGE_TABLE, id)).toBe(false)
  })

  // Відмову ядра фази `ctx.run` дає Postgres; перехоплена хуком, вона однаково
  // завершує команду відкатом (`docs/architecture/server-transaction.md`
  // «Інваріанти оболонки»).
  it("a hook that catches the ctx.run refusal: the command fails with it, no afterCommit, nothing written", async () => {
    let afterCommit = false
    let caught: unknown
    const module = defineObjectModule({
      onWrite: async ({ ctx }) => {
        ctx.afterCommit(() => {
          afterCommit = true
        })
        try {
          await ctx.run({
            action: "update",
            object: GAUGE_LOG,
            id: randomUUID(),
            expectedVersion: 1,
            values: { note: "missing" },
          })
        } catch (error) {
          caught = error
        }
      },
    })
    const rt = await runtime(fromPgPool(env.direct), {
      objectModules: { [MODULE_KEY]: module as ObjectModule<object> },
    })
    const id = randomUUID()
    const error = await refusal(rt.run(env.me.session, createGauge(id)))
    expect(error).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
    })
    // Відмова `ctx.run` у хуку — без долі (межа виклику її ще не судила);
    // та сама відмова на межі — `not_applied`.
    expect(error).toEqual({
      ...(caught as CommandFailure).error,
      fate: "not_applied",
    })
    expect(afterCommit).toBe(false)
    expect(await exists(GAUGE_TABLE, id)).toBe(false)
  })

  // Пакет — одна транзакція: друга фаза під контекстом першої дістала б
  // відмову ядра, а відмова другої відкочує й першу (Postgres).
  it("a batch of two phases on different rows commits both", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const [a, b] = [randomUUID(), randomUUID()]
    const result = await rt.run(env.me.session, [
      createGauge(a),
      createGauge(b),
    ])
    expect(result.operations.map(({ row: r }) => r!.ref)).toEqual([a, b])
    expect(await exists(GAUGE_TABLE, a)).toBe(true)
    expect(await exists(GAUGE_TABLE, b)).toBe(true)
  })

  it("a batch whose second phase is forbidden fails with command.forbidden and writes nothing", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const a = randomUUID()
    const error = await refusal(
      rt.run(env.me.session, [
        createGauge(a),
        {
          action: "update",
          object: GAUGE,
          id: env.foreign,
          expectedVersion: 1,
          values: { amount: "1" },
        },
      ])
    )
    expect(error).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
    })
    expect(await exists(GAUGE_TABLE, a)).toBe(false)
  })

  // Межу `nonNegative` тримає лише CHECK бази: `23514` з іменем обмеження
  // стає реквізитом за колонкою CHECK каталогу
  // (`docs/architecture/server-command.md` «Помилки»).
  it("a value outside nonNegative is command.constraint check on the attribute", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    const id = randomUUID()
    const error = await refusal(
      rt.run(env.me.session, createGauge(id, { reading: -1 }))
    )
    expect(error).toEqual({
      fate: "not_applied",
      code: "command.constraint",
      kind: "check",
      object: GAUGE,
      attributes: ["reading"],
    })
    expect(await exists(GAUGE_TABLE, id)).toBe(false)
  })

  // Користувача claims без ідентичності знає лише `current_user_id()` бази:
  // `NULL` — жодної фази й жодного хука (`docs/architecture/server-command.md`
  // «Сесія команди»).
  it("claims without a user: command.unauthenticated, no phase, no hook", async () => {
    let hooks = 0
    const module = defineObjectModule({
      beforeWrite: ({ draft }) => {
        hooks++
        return draft
      },
    })
    const rt = await runtime(fromPgPool(env.direct), {
      objectModules: { [MODULE_KEY]: module as ObjectModule<object> },
    })
    const id = randomUUID()
    expect(
      await refusal(rt.run(sessionOf(randomUUID()), createGauge(id)))
    ).toEqual({ fate: "not_applied", code: "command.unauthenticated" })
    expect(hooks).toBe(0)
    expect(await exists(GAUGE_TABLE, id)).toBe(false)
  })

  // Видимість рядків вирішують політики RLS під роллю запиту
  // (`docs/architecture/data-read.md` «Інваріанти безпеки»): серверне читання
  // бачить рівно те, що `SELECT` PostgREST з тими самими claims; запасний шлях
  // (`readFallback`) — те саме.
  it("runtime.read sees what a SELECT under the request role sees, the fallback too", async () => {
    const rt = await runtime(fromPgPool(env.direct))
    await rt.run(env.me.session, createGauge(randomUUID()))
    await rt.run(env.me.session, createGauge(randomUUID(), { reading: 5 }))
    await rt.run(env.me.session, createGauge(randomUUID(), { reading: 1 }))
    // Друга форма: дерево з `or`/`not`, сортування й лічильник — та сама
    // множина, що `WHERE` того самого змісту під роллю запиту.
    const where: Filter = {
      or: [
        { attribute: "reading", op: "isNull" },
        { not: { attribute: "reading", op: "gte", value: 3 } },
      ],
    }
    const client = new pg.Client({ connectionString: env.login })
    await client.connect()
    let visible: string[]
    let filtered: string[]
    try {
      await client.query("BEGIN")
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(env.me.session)
      )
      await client.query(`SET LOCAL ROLE ${REQUEST_ROLE}`)
      const ids = async (condition: string) =>
        (
          await client.query<{ id: string }>(
            `SELECT id FROM public.${GAUGE_TABLE}${condition} ORDER BY id`
          )
        ).rows.map((r) => r.id)
      visible = await ids("")
      filtered = await ids(" WHERE reading IS NULL OR NOT (reading >= 3)")
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    expect(visible.length).toBeGreaterThan(0)
    expect(visible).not.toContain(env.foreign)
    expect(filtered.length).toBeGreaterThan(0)
    expect(filtered.length).toBeLessThan(visible.length)
    const page = { object: GAUGE, limit: 200 }
    const sortedPage = {
      object: GAUGE,
      where,
      orderBy: [
        { attribute: "reading", direction: "desc", nulls: "last" },
      ] satisfies OrderBy,
      limit: 200,
    }
    const counted = { object: GAUGE, where, count: true } as const
    const reads = async (rt: CommandRuntime) => ({
      page: await rt.read(env.me.session, page),
      sorted: await rt.read(env.me.session, sortedPage),
      count: await rt.read(env.me.session, counted),
    })
    const read = await reads(rt)
    expect(read.page.rows.map((r) => r.ref)).toEqual(visible)
    expect(read.sorted.rows.map((r) => r.ref as string).sort()).toEqual(
      filtered
    )
    expect(read.count).toEqual({ count: filtered.length })

    const fallbackPool = new pg.Pool({ connectionString: env.commandOnly })
    try {
      const fallback = await runtime(fromPgPool(fallbackPool), {
        readFallback: true,
      })
      expect(await reads(fallback)).toEqual(read)
    } finally {
      await fallbackPool.end()
    }
  })

  // Застосований каталог рантайму й членство ролі входу знає лише база.
  describe("createCommandRuntime judges the applied runtime catalog", () => {
    const other = "0".repeat(64)
    // Кожен кейс повертає marker середовища: наступні кейси файлу стартують
    // рантайм на ньому.
    const withApplied = async (
      applied: RuntimeCatalog,
      fn: () => Promise<void>
    ) => {
      await seedMarker(env.owner, applied)
      try {
        await fn()
      } finally {
        await seedMarker(env.owner, env.catalog)
      }
    }

    it("starts against another snapshot hash with a compatible catalog", async () => {
      await withApplied({ ...env.catalog, snapshotHash: other }, async () => {
        const rt = await runtime(fromPgPool(env.direct))
        expect(
          await rt.read(env.me.session, { object: GAUGE, limit: 1 })
        ).toMatchObject({ rows: expect.any(Array) })
      })
    })

    it("refuses an incompatible catalog with its section and id", async () => {
      const gauge = env.catalog.objects.find((o) => o.name === GAUGE.name)!
      const applied = {
        ...env.catalog,
        snapshotHash: other,
        objects: env.catalog.objects.filter((o) => o.id !== gauge.id),
      }
      await withApplied(applied, async () => {
        expect(await refusal(runtime(fromPgPool(env.direct)))).toEqual({
          code: "command.model-mismatch",
          reason: "incompatible",
          section: "objects",
          id: gauge.id,
          hashes: { catalog: env.model.hash, applied: other },
        })
      })
    })

    // Відповіді функції каталогу (`NULL` без рядка, `{"catalog": null}`,
    // каталог, якого схема не розбирає) дає лише справжня база: жодна не
    // стартує рантайм без суду (І-3).
    it("refuses a marker without a catalog, an unparsable catalog and no marker row", async () => {
      const mismatch = (reason: string, extra: object = {}) => ({
        code: "command.model-mismatch",
        reason,
        ...extra,
        hashes: { catalog: env.model.hash, applied: null },
      })
      const start = () => refusal(runtime(fromPgPool(env.direct)))
      try {
        await env.owner.query(
          "UPDATE simetra.marker SET runtime_catalog = NULL"
        )
        expect(await start()).toEqual(mismatch("catalog-not-recorded"))
        await env.owner.query(
          `UPDATE simetra.marker SET runtime_catalog = '{"snapshotHash": 7}'`
        )
        expect(await start()).toEqual(
          mismatch("incompatible", { section: "format" })
        )
        await env.owner.query("DELETE FROM simetra.marker")
        expect(await start()).toEqual(mismatch("not-applied"))
      } finally {
        await seedMarker(env.owner, env.catalog)
      }
    })

    // Без схеми платформи (`3F000`) і без функції каталогу (`42883`) — база
    // до платформи й база до правила: окрема копія, бо схему платформи
    // середовища файлу прибрати не можна.
    it("refuses a database without the platform schema and without the catalog function", async () => {
      await withCopy("", (copy, database) =>
        withRuntimeLogin(
          copy,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            const su = await superuserClient(database)
            const start = () => refusal(runtime(fromPgPool(pool)))
            const mismatch = (reason: string) => ({
              code: "command.model-mismatch",
              reason,
              hashes: { catalog: env.model.hash, applied: null },
            })
            try {
              expect(await start()).toEqual(mismatch("not-applied"))
              const schema = quoteIdent(PLATFORM_SCHEMA)
              await su.query(
                `create schema ${schema} authorization ${quoteIdent(PROVIDER_OWNER_ROLES)}`
              )
              try {
                // Без `USAGE` виклик упав би `42501`, а не на відсутній функції.
                await su.query(
                  `grant usage on schema ${schema} to ${quoteIdent(PLATFORM_ROLES.command)}`
                )
                expect(await start()).toEqual(mismatch("catalog-not-recorded"))
              } finally {
                await su.query(`drop schema ${schema} cascade`)
              }
            } finally {
              await su.end()
              await pool.end()
            }
          },
          "cat_absent"
        )
      )
    })
  })

  it("createCommandRuntime: a login role outside the request role is command.read-role-missing", async () => {
    const pool = new pg.Pool({ connectionString: env.commandOnly })
    try {
      expect(await refusal(runtime(fromPgPool(pool)))).toEqual({
        code: "command.read-role-missing",
        role: REQUEST_ROLE,
      })
    } finally {
      await pool.end()
    }
  })

  // Гейт ролі входу судить `session_user` пулу, тож кожен кейс — окремий пул
  // на DSN своєї ролі входу, а не спільна сесія тестів (там `session_user` —
  // суперкористувач стека).
  const gate = async (url: string) => {
    const pool = new pg.Pool({ connectionString: url })
    try {
      return await refusal(runtime(fromPgPool(pool)))
    } finally {
      await pool.end()
    }
  }
  const privileged = (reason: string) => ({
    code: "command.privileged-login",
    reason,
  })
  const owner = PROVIDER_OWNER_ROLES
  // Членства ролі входу рантайму поруч із привілеєм: без гейта такий вхід
  // створив би рантайм, тож відмову дає саме гейт.
  const RUNTIME_ROLES = [PLATFORM_ROLES.command, REQUEST_ROLE]

  it("login gate: the owner login of the profile is privileged-login owner", async () => {
    expect(await gate(ownerLoginOf(env.login))).toEqual(privileged("owner"))
  })

  // Власник схеми платформи з будь-яким іменем: гейт бачить `nspowner`, а не
  // ім'я ролі власника профілю.
  it("login gate: the owner of the platform schema under another name is privileged-login owner", async () => {
    await withCopy("", (copy, database) =>
      withRuntimeLogin(
        copy,
        [],
        async (login) => {
          const role = decodeURIComponent(new URL(login).username)
          expect(role).not.toBe(owner)
          const su = await superuserClient(database)
          try {
            await su.query(
              `create schema ${quoteIdent(PLATFORM_SCHEMA)} authorization ${quoteIdent(role)}`
            )
            try {
              expect(await gate(login)).toEqual(privileged("owner"))
            } finally {
              // Схема тримала б роль від `DROP ROLE`
              await su.query(`drop schema ${quoteIdent(PLATFORM_SCHEMA)}`)
            }
          } finally {
            await su.end()
          }
        },
        "gate_own"
      )
    )
  })

  it("login gate: a member of the owner through a middle role is privileged-login owner", async () => {
    await withGroupRole("gate_mid", { memberOf: [owner] }, (middle) =>
      withRuntimeLogin(
        env.login,
        [...RUNTIME_ROLES, middle],
        async (login) => {
          expect(await gate(login)).toEqual(privileged("owner"))
        },
        "gate_via"
      )
    )
  })

  it.each([
    ["INHERIT TRUE, SET TRUE", true],
    ["INHERIT FALSE, SET TRUE", false],
  ])(
    "login gate: a member of a BYPASSRLS role (%s) is privileged-login bypassrls",
    async (_, inherit) => {
      await withGroupRole("gate_rls", { bypassRls: true }, (bypass) =>
        withRuntimeLogin(
          env.login,
          [...RUNTIME_ROLES, bypass],
          async (login) => {
            expect(await gate(login)).toEqual(privileged("bypassrls"))
          },
          "gate_rls_in",
          { inherit }
        )
      )
    }
  )

  it.each([
    // Роль входу провайдера стека — за фіксованим ім'ям профілю: теговану
    // роль `auth` гейт не бачить.
    ["provider-login", PROVIDER_LOGIN_ROLES[0]!],
    ["server-files", "pg_read_server_files"],
    ["read-all-data", "pg_read_all_data"],
    ["write-all-data", "pg_write_all_data"],
  ])(
    "login gate: a member of %s role %s is refused with that reason",
    async (reason, role) => {
      await withRuntimeLogin(
        env.login,
        [...RUNTIME_ROLES, role],
        async (login) => {
          expect(await gate(login)).toEqual(privileged(reason))
        },
        "gate_role"
      )
    }
  )

  // Власник бази — член `pg_database_owner` лише неявно, у своїй базі: тож
  // окрема копія, якою володіє тегована роль входу, і вхід саме в неї.
  it("login gate: the owner of the current database is privileged-login database-owner", async () => {
    await withCopy("", (copy, database) =>
      withRuntimeLogin(
        copy,
        [],
        async (login) => {
          const role = decodeURIComponent(new URL(login).username)
          const su = await superuserClient(database)
          try {
            await su.query(
              `alter database ${quoteIdent(database)} owner to ${quoteIdent(role)}`
            )
            try {
              expect(await gate(login)).toEqual(privileged("database-owner"))
            } finally {
              // Володіння базою тримало б роль від `DROP ROLE`
              await su.query(
                `alter database ${quoteIdent(database)} owner to ${quoteIdent(owner)}`
              )
            }
          } finally {
            await su.end()
          }
        },
        "gate_dbo"
      )
    )
  })

  // Гейт — перший оператор, роль до нього не перемикається. Вхід,
  // привілейований і без членства в ролі команд, дістає `privileged-login`, а
  // не `internal` від відмови `SET LOCAL ROLE`.
  it("login gate: a privileged login without the command role is privileged-login, not internal", async () => {
    await withRuntimeLogin(
      env.login,
      [owner],
      async (login) => {
        expect(await gate(login)).toEqual(privileged("owner"))
      },
      "gate_nocmd"
    )
  })

  // Членство доводить факт `pg_has_role(…, 'SET')`, а не помилка
  // `SET LOCAL ROLE`; грант без `SET` — `false` в тій самій транзакції.
  it("membership of the request role with SET FALSE is read-role-missing, and readFallback replaces it", async () => {
    await withRuntimeLogin(
      env.login,
      [PLATFORM_ROLES.command, REQUEST_ROLE],
      async (login) => {
        const role = decodeURIComponent(new URL(login).username)
        const su = await superuserClient(new URL(login).pathname.slice(1))
        try {
          await su.query(
            `revoke ${quoteIdent(REQUEST_ROLE)} from ${quoteIdent(role)}`
          )
          await su.query(
            `grant ${quoteIdent(REQUEST_ROLE)} to ${quoteIdent(role)} with inherit true, set false`
          )
        } finally {
          await su.end()
        }
        const pool = new pg.Pool({ connectionString: login })
        try {
          expect(await refusal(runtime(fromPgPool(pool)))).toEqual({
            code: "command.read-role-missing",
            role: REQUEST_ROLE,
          })
          await expect(
            runtime(fromPgPool(pool), { readFallback: true })
          ).resolves.toHaveProperty("run")
        } finally {
          await pool.end()
        }
      },
      "set_false"
    )
  })

  it("a login without membership in the files role is read-role-missing with that role", async () => {
    await withRuntimeLogin(
      env.login,
      [PLATFORM_ROLES.command, REQUEST_ROLE],
      async (login) => {
        expect(await gate(login)).toEqual({
          code: "command.read-role-missing",
          role: PLATFORM_ROLES.files,
        })
      },
      "nofiles",
      { withoutFiles: true }
    )
  })

  it("login gate: the simetra_runtime form of the login role creates the runtime", async () => {
    await expect(runtime(fromPgPool(env.direct))).resolves.toHaveProperty("run")
  })

  // Роль і claims команди — `SET LOCAL` і `set_config(…, true)`: після `COMMIT`
  // з'єднання пулу не несе їх у чужу транзакцію
  // (`docs/architecture/server-transaction.md` «Рядок режиму»). `max: 1` дає
  // наступній транзакції те саме з'єднання, а `pid` це доводить. DB-рівень, бо
  // межу дії налаштування вирішує Postgres.
  it("the next transaction on the same backend sees neither the role nor the claims", async () => {
    const pool = new pg.Pool({ connectionString: env.login, max: 1 })
    try {
      const pids: string[] = []
      const rt = await runtime(withBackendPid(fromPgPool(pool), pids))
      pids.length = 0
      await rt.run(env.me.session, createGauge(randomUUID()))
      expect(pids).toHaveLength(1)
      const state = await nextTransaction(pool)
      expect(state.pid).toBe(pids[0])
      expect(state.user).toBe(new URL(env.login).username)
      // Раз поставлений у сесії GUC лишається визначеним: після `COMMIT` це
      // `''`, а не `NULL`.
      expect([null, ""]).toContain(state.claims)
      expect(state.currentUserId).toBeNull()
    } finally {
      await pool.end()
    }
  })
})

/** Порт, що перед `COMMIT` записує бекенд транзакції. */
function withBackendPid(
  database: CommandDatabase,
  pids: string[]
): CommandDatabase {
  return {
    async connect() {
      const client = await database.connect()
      return {
        async query(text, params) {
          if (text === "COMMIT") {
            const { rows } = await client.query(
              "SELECT pg_backend_pid()::text AS pid",
              []
            )
            pids.push(rows[0]!.pid as string)
          }
          return client.query(text, params)
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
}

/**
 * Стан сесії в наступній транзакції пулу: бекенд, роль, claims і користувач
 * платформи (функцію виконує роль команд — `SET LOCAL ROLE` не змінює claims).
 */
async function nextTransaction(pool: pg.Pool): Promise<{
  pid: string
  user: string
  claims: string | null
  currentUserId: string | null
}> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const { rows } = await client.query<{
      pid: string
      user: string
      claims: string | null
    }>(
      "SELECT pg_backend_pid()::text AS pid, current_user AS user, current_setting($1, true) AS claims",
      [SESSION_CLAIMS_SETTING]
    )
    await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
    const { rows: users } = await client.query<{ id: string | null }>(
      "SELECT simetra.current_user_id() AS id"
    )
    await client.query("COMMIT")
    return { ...rows[0]!, currentUserId: users[0]!.id }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
