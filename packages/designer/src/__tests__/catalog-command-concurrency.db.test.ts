import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import {
  compile,
  hierarchyNames,
  type CompileResult,
  type CompiledModel,
} from "simetra/compiler"
import {
  ROLE_FILE,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  TICKET_CHECKLIST_TABLE,
  TICKET_TABLE,
  TICKET_TARGETS_READER_ID,
  TICKET_WRITER_ID,
  commandCoreLayer,
  ticketTree,
  policyDomain,
  profileLayer,
  ticketMoveToHandler,
  ticketParentHandler,
  withSql,
  writeRoles,
  waitForLock,
} from "../../../simetra/test/support"
import {
  failureOf,
  openCommand,
  session,
  withObserver,
} from "./command-sessions.support"
import {
  committed,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  withModelTarget,
  type RuntimeActor,
} from "./support/db"

/**
 * Паралельні правки ядра довідника й цикл ієрархії.
 * Замок рядка, advisory-замок ієрархії й знімок `READ COMMITTED` вирішує
 * Postgres, і лише між двома з'єднаннями над закоміченими даними: точка
 * збереження однієї транзакції (`commandAs`) відкотила б і замок. Тому ціль
 * — модель, застосована до цілі з ідентичністю (`withModelTarget`), засів
 * закомічений, кожна команда — власна транзакція сесії, як її виконає
 * `runCommand`.
 */

const LINES = TICKET_CHECKLIST_TABLE
const INVALID_PARENT = {
  code: "22023",
  message: "command.invalid",
  detail: "parent_id",
}
const HIERARCHY = hierarchyNames({ schema: "public", name: TICKET_TABLE })

type Actor = RuntimeActor

/**
 * Свіжі рядки `Ticket` для кейсу (`[ключ, ключ батька | null]`, батько —
 * раніше в переліку): кейси ділять закомічену базу, тож кожен бере свої.
 */
async function seedTickets(
  owner: pg.Client,
  actor: Actor,
  rows: [string, string | null][]
): Promise<Record<string, string>> {
  const ids: Record<string, string> = {}
  await committed(owner, async () => {
    for (const [key, parent] of rows) {
      ids[key] = randomUUID()
      await owner.query(
        `INSERT INTO public.${TICKET_TABLE} (id, org_id, parent_id) VALUES ($1, $2, $3)`,
        [ids[key], actor.org, parent === null ? null : ids[parent]]
      )
    }
  })
  return ids
}

async function versionOf(owner: pg.Client, id: string): Promise<string> {
  const { rows } = await owner.query<{ v: string }>(
    `SELECT version::text AS v FROM public.${TICKET_TABLE} WHERE id = $1`,
    [id]
  )
  return rows[0]!.v
}

/** Команда зміни тікета `root` у сесії (`openCommand`). */
const openUpdate = (
  client: pg.Client,
  actor: Actor,
  root: string,
  isolation?: string
) =>
  openCommand(
    client,
    actor.user,
    { action: "update", object: TICKET_TABLE, root },
    isolation
  )

const saveSql = `SELECT public.${TICKET_TABLE}_save($1::jsonb, $2::bigint, $3::jsonb) AS r`
/** Параметри `save`; `expected` — база CAS за полями, немає — перевірка версії. */
const saveParams = (
  item: Record<string, unknown>,
  version: string,
  expected?: Record<string, unknown>
) => [
  JSON.stringify(item),
  version,
  expected === undefined ? null : JSON.stringify(expected),
]

/** Одна команда в сесії з відкатом наприкінці: її помилка чи `undefined`. */
async function attempt(
  client: pg.Client,
  actor: Actor,
  root: string,
  sql: string,
  params: unknown[],
  isolation?: string
): Promise<unknown> {
  try {
    await openUpdate(client, actor, root, isolation)
    // Наявний цикл у даних не має завісити обхід: тайм-аут перетворює
    // зависання на червоний кейс, а не на зависле прогоном
    await client.query("SET LOCAL statement_timeout = '5s'")
    return await failureOf(client.query(sql, params))
  } finally {
    await client.query("ROLLBACK").catch(() => undefined)
  }
}

/**
 * Дві команди двома сесіями: перша виконує крок і тримає транзакцію, друга
 * стає в чергу на замок (`waitForLock`), перша комітить. Результат — помилка
 * другої (чи `undefined`).
 */
async function race(
  url: string,
  actor: Actor,
  first: { root: string; sql: string; params: unknown[] },
  second: { root: string; sql: string; params: unknown[] }
): Promise<unknown> {
  const one = await session(url)
  const two = await session(url)
  try {
    await openUpdate(one, actor, first.root)
    await one.query(first.sql, first.params)
    await openUpdate(two, actor, second.root)
    const { rows } = await two.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    const pending = failureOf(
      (async () => {
        await two.query(second.sql, second.params)
        await two.query("COMMIT")
      })()
    )
    await withObserver((observer) => waitForLock(observer, rows[0]!.pid))
    await one.query("COMMIT")
    return await pending
  } finally {
    await one.query("ROLLBACK").catch(() => undefined)
    await two.query("ROLLBACK").catch(() => undefined)
    await one.end()
    await two.end()
  }
}

/**
 * Ціль з моделлю (`withModelTarget`), засіяний актор і сесія для одиночних
 * команд кейсів. Роль команд сесії беруть за `session_user` адреси тестів,
 * тож членства власника в ній не треба.
 */
async function withCommandTarget(
  model: CompiledModel,
  body: (
    url: string,
    owner: pg.Client,
    actor: Actor,
    probe: pg.Client
  ) => Promise<void>
): Promise<void> {
  await withModelTarget(model, async (url) => {
    const owner = await session(url)
    try {
      const actor = await seedRuntimeActor(owner, [
        TICKET_WRITER_ID,
        TICKET_TARGETS_READER_ID,
      ])
      const probe = await session(url)
      try {
        await body(url, owner, actor, probe)
      } finally {
        await probe.end()
      }
    } finally {
      await owner.end()
    }
  })
}

async function compiled(
  result: Promise<CompileResult>
): Promise<CompiledModel> {
  const { model, diagnostics } = await result
  expect(diagnostics).toEqual([])
  return model!
}

/**
 * Чекає, доки крок `pending` сесії `pid` завершиться або стане в чергу на
 * замок. На відміну від `waitForLock`, завершення — теж результат: правильне
 * ядро не чекає, а мутація чекає, і кейс має бачити обидва.
 */
async function settledOrWaiting(
  observer: pg.Client,
  pid: number,
  pending: Promise<unknown>
): Promise<void> {
  let settled = false
  // Обидві гілки: `finally` породив би ще один відхилений проміс без обробника.
  const done = () => {
    settled = true
  }
  pending.then(done, done)
  for (let waited = 0; waited < 10_000; waited += 50) {
    if (settled) return
    const { rows } = await observer.query<{ wait_event_type: string | null }>(
      "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
      [pid]
    )
    if (rows[0]?.wait_event_type === "Lock") return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`backend ${pid} neither finished nor waited on a lock`)
}

describe("catalog command core: concurrency and hierarchy", () => {
  it("serializes tabular-only edits and rejects hierarchy cycles", async () => {
    const handler = ticketMoveToHandler()
    const model = await compiled(
      compile(
        withSql(
          policyDomain(
            writeRoles(),
            commandCoreLayer(),
            ticketTree(),
            handler.layer,
            profileLayer()
          ),
          handler
        )
      )
    )
    await withCommandTarget(model, async (url, owner, actor, probe) => {
      // Правка лише ТЧ теж оновлює шапку (порожній `UPDATE`): інакше
      // друга сесія з тією самою версією не чекала б і не побачила б
      // конфлікту
      {
        const t = await seedTickets(owner, actor, [["K", null]])
        const line = randomUUID()
        await committed(owner, async () => {
          await owner.query(
            `INSERT INTO public.${LINES} (id, org_id, parent_id, line_number) VALUES ($1, $2, $3, 1)`,
            [line, actor.org, t.K]
          )
        })
        const version = await versionOf(owner, t.K!)
        const edit = () => ({
          root: t.K!,
          sql: saveSql,
          params: saveParams(
            {
              id: t.K,
              tabular: { [LINES]: [{ id: line }, { id: randomUUID() }] },
            },
            version
          ),
        })
        expect(await race(url, actor, edit(), edit())).toMatchObject({
          code: "P0001",
          message: "command.conflict",
          detail: "version",
        })
      }

      // Самопосилання й A → B → A через `save`
      {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", "A"],
        ])
        for (const parent of [t.A!, t.B!])
          expect(
            await attempt(
              probe,
              actor,
              t.A!,
              saveSql,
              saveParams(
                { id: t.A, parent_id: parent },
                await versionOf(owner, t.A!)
              )
            )
          ).toMatchObject(INVALID_PARENT)
      }

      // Один оператор міняє місцями двох батьків: `AFTER`-тригер кожного
      // рядка бачить обидві зміни. Автор — власник: інваріант бази для
      // будь-якого автора (мігратор, імпорт), не лише для команди
      {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", null],
        ])
        expect(
          await failureOf(
            owner.query(
              `UPDATE public.${TICKET_TABLE} SET parent_id = CASE id WHEN $1::uuid THEN $2::uuid ELSE $1::uuid END WHERE id IN ($1, $2)`,
              [t.A, t.B]
            )
          )
        ).toMatchObject(INVALID_PARENT)
      }

      // Два паралельні переміщення прямим `UPDATE`: друге чекає на
      // advisory-замок тригера і після `COMMIT` першого бачить цикл.
      // Не через `save`: він бере той самий замок раніше (спека П4 §6.6), і
      // без замка в тригері кейс не почервонів би
      {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", null],
        ])
        const move = (row: string, parent: string) => ({
          root: row,
          sql: `UPDATE public.${TICKET_TABLE} SET parent_id = $2 WHERE id = $1`,
          params: [row, parent],
        })
        expect(
          await race(url, actor, move(t.A!, t.B!), move(t.B!, t.A!))
        ).toMatchObject(INVALID_PARENT)
      }

      // Те саме через `save`: замок ядра серіалізує так само
      {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", null],
        ])
        const move = async (row: string, parent: string) => ({
          root: row,
          sql: saveSql,
          params: saveParams(
            { id: row, parent_id: parent },
            await versionOf(owner, row)
          ),
        })
        expect(
          await race(url, actor, await move(t.A!, t.B!), await move(t.B!, t.A!))
        ).toMatchObject(INVALID_PARENT)
      }

      // Обробник `beforeWrite` присвоює `parent_id` з `move_to`: прямий
      // `UPDATE` іншої колонки. `BEFORE … UPDATE OF parent_id` тут не
      // спрацював би, а `save` присвоює всі ключі зміни, зокрема
      // `parent_id`, — тож лише прямий шлях доводить форму `AFTER`
      {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", "A"],
        ])
        expect(
          await attempt(
            probe,
            actor,
            t.A!,
            `UPDATE public.${TICKET_TABLE} SET move_to = $2 WHERE id = $1`,
            [t.A, t.B]
          )
        ).toMatchObject(INVALID_PARENT)
      }

      // Наявний цикл у даних (прийнята таблиця, імпорт): засів з
      // поіменно вимкненими тригерами ієрархії — `ALL` вимкнув би й FK
      // і вимагав би суперкористувача. Обхід зупиняється на циклі
      {
        const t = await seedTickets(owner, actor, [
          ["C1", null],
          ["C2", "C1"],
          ["E", "C1"],
          ["D", null],
        ])
        await committed(owner, async () => {
          for (const trigger of [HIERARCHY.insert, HIERARCHY.update])
            await owner.query(
              `ALTER TABLE public.${TICKET_TABLE} DISABLE TRIGGER "${trigger}"`
            )
          await owner.query(
            `UPDATE public.${TICKET_TABLE} SET parent_id = $2 WHERE id = $1`,
            [t.C1, t.C2]
          )
          for (const trigger of [HIERARCHY.insert, HIERARCHY.update])
            await owner.query(
              `ALTER TABLE public.${TICKET_TABLE} ENABLE TRIGGER "${trigger}"`
            )
        })
        const moveUnder = async (row: string, parent: string) =>
          attempt(
            probe,
            actor,
            row,
            saveSql,
            saveParams(
              { id: row, parent_id: parent },
              await versionOf(owner, row)
            )
          )
        // Ланцюг C1 → C2 → C1 … не доходить до D: успіх
        expect(await moveUnder(t.D!, t.C1!)).toBeUndefined()
        // Ланцюг від E доходить до C1: відмова, а не зависання
        expect(await moveUnder(t.C1!, t.E!)).toMatchObject(INVALID_PARENT)
      }

      // Поза `READ COMMITTED` обхід після замка не бачить закоміченого
      // переміщення (спека П4 §6.6): зміна батька відхиляється одразу
      for (const isolation of ["REPEATABLE READ", "SERIALIZABLE"]) {
        const t = await seedTickets(owner, actor, [
          ["A", null],
          ["B", null],
        ])
        expect(
          await attempt(
            probe,
            actor,
            t.A!,
            saveSql,
            saveParams(
              { id: t.A, parent_id: t.B },
              await versionOf(owner, t.A!)
            ),
            isolation
          )
        ).toMatchObject({ code: "0A000", message: "hierarchy.isolation" })
      }
    })
  }, 180_000)

  // CAS за полями (спека П4 §6.6, ADR-0096): поля звіряються з рядком під
  // замком, тож друга сесія, що чекала на замок першої, порівнює базу з
  // закоміченим рядком першої. Обидві сесії мають ту саму застарілу версію:
  // перевіряються поля, а не версія. Обробник `beforeWrite` рахує похідне
  // `description` з двох полів, які пишуть різні сесії: під замком над
  // поточним рядком він бачить обидві зміни (послідовна еквівалентність, ADR-0096 «Гарантія»).
  // Окремі кейси: перевірка червоніє й у власному кейсі (мутація — замок «до» без
  // `FOR NO KEY UPDATE` разом з `ELSE v_old.<c>` в `UPDATE` шапки).
  const derivedTarget = async (
    body: (env: {
      url: string
      owner: pg.Client
      actor: Actor
      seed: () => Promise<{ id: string; code: string; version: string }>
      edit: (
        row: { id: string; version: string },
        values: Record<string, unknown>,
        base: Record<string, unknown>
      ) => { root: string; sql: string; params: unknown[] }
      stateOf: (
        id: string
      ) => Promise<
        { code: string; watchers: string[]; description: string } | undefined
      >
    }) => Promise<void>
  ) => {
    const derived = ticketParentHandler(
      "NEW.description := coalesce(NEW.code, '') || '|' || coalesce(pg_catalog.cardinality(NEW.watchers), 0)::text;"
    )
    const model = await compiled(
      compile(
        withSql(
          policyDomain(
            writeRoles(),
            commandCoreLayer(),
            ticketTree(),
            derived.layer,
            profileLayer()
          ),
          derived
        )
      )
    )
    await withCommandTarget(model, async (url, owner, actor) => {
      const seed = async () => {
        const id = randomUUID()
        // `code` — `varchar(9)` фікстури
        const code = `c-${id.slice(0, 7)}`
        await committed(owner, async () => {
          await owner.query(
            `INSERT INTO public.${TICKET_TABLE} (id, org_id, code, watchers) VALUES ($1, $2, $3, '{}')`,
            [id, actor.org, code]
          )
        })
        return {
          id,
          code,
          version: await versionOf(owner, id),
        }
      }
      const edit = (
        row: { id: string; version: string },
        values: Record<string, unknown>,
        base: Record<string, unknown>
      ) => ({
        root: row.id,
        sql: saveSql,
        params: saveParams({ id: row.id, ...values }, row.version, base),
      })
      const stateOf = async (id: string) =>
        (
          await owner.query<{
            code: string
            watchers: string[]
            description: string
          }>(
            `SELECT code, watchers, description FROM public.${TICKET_TABLE} WHERE id = $1`,
            [id]
          )
        ).rows[0]
      await body({ url, owner, actor, seed, edit, stateOf })
    })
  }

  // Те саме поле з тією самою базою: друга — `conflict fields`, рядок має
  // зміну першої
  it("CAS by fields compares under the row lock: the same field is conflict fields", async () => {
    await derivedTarget(async ({ url, owner, actor, seed, edit, stateOf }) => {
      const row = await seed()
      const second = await race(
        url,
        actor,
        edit(row, { code: "first" }, { code: row.code }),
        edit(row, { code: "second" }, { code: row.code })
      )
      expect(second).toMatchObject({
        code: "P0001",
        message: "command.conflict",
        detail: "fields",
        hint: await versionOf(owner, row.id),
      })
      expect(await stateOf(row.id)).toEqual({
        code: "first",
        watchers: [],
        description: "first|0",
      })
    })
  }, 180_000)

  // Різні поля: обидві проходять, рядок має обидві зміни, а похідне поле —
  // значення з обох. Порядок навмисний: друга змінює колонку ключа
  // `code`, тож бере форму `UPDATE` з усіма ключами зміни й присвоює й
  // `watchers` першої; у зворотному порядку форма без ключа `code` не
  // присвоює, і втрачена зміна не була б видна.
  it("CAS by fields on different fields: both land, a derived field sees both changes", async () => {
    await derivedTarget(async ({ url, actor, seed, edit, stateOf }) => {
      const row = await seed()
      const second = await race(
        url,
        actor,
        edit(row, { watchers: [actor.member] }, { watchers: [] }),
        edit(row, { code: "renamed" }, { code: row.code })
      )
      expect(second).toBeUndefined()
      expect(await stateOf(row.id)).toEqual({
        code: "renamed",
        watchers: [actor.member],
        description: "renamed|1",
      })
    })
  }, 180_000)

  // Взаємно нові посилання (спека П4 §6.6): сесія 1 зберігає X з батьком P, сесія 2
  // — P з рядком ТЧ `related_id = X`. RI-перевірка кожної бере `KEY SHARE` на
  // рядок, який друга тримає замком ядра. Під `FOR UPDATE` це `40P01`; під
  // `FOR NO KEY UPDATE` замки сумісні, і обидві команди завершуються — лише
  // коли й `UPDATE` шапки не називає колонок ключа (спека П4 §6.6): самоприсвоєння
  // `code` підняло б замок рядка до `FOR UPDATE`.
  // Модель — без обробника `beforeWrite`: з ним обидві команди брали б
  // advisory-замок ієрархії першими й серіалізувалися б і під `FOR UPDATE`
  it("does not deadlock on mutually new references", async () => {
    const model = await compiled(
      compile(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          ticketTree(),
          profileLayer()
        )
      )
    )
    await withCommandTarget(model, async (url, owner, actor) => {
      const t = await seedTickets(owner, actor, [
        ["X", null],
        ["P", null],
      ])
      const line = randomUUID()
      const one = await session(url)
      const two = await session(url)
      try {
        // Сесія 1 спершу бере замок ядра на X порожньою зміною і тримає
        // транзакцію: так сесія 2 детерміновано тягнеться до X під ним.
        await openUpdate(one, actor, t.X!)
        const first = await one.query<{ r: string }>(
          saveSql,
          saveParams({ id: t.X }, await versionOf(owner, t.X!))
        )
        const version = (JSON.parse(first.rows[0]!.r) as { version: string })
          .version
        await openUpdate(two, actor, t.P!)
        const { rows } = await two.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid"
        )
        const second = failureOf(
          two.query(
            saveSql,
            saveParams(
              {
                id: t.P,
                tabular: { [LINES]: [{ id: line, related_id: t.X }] },
              },
              await versionOf(owner, t.P!)
            )
          )
        )
        // Мутація «FOR UPDATE»: сесія 2 чекає на X, тримаючи P; правильне
        // ядро — сесія 2 вже завершила крок і тримає P.
        await withObserver((observer) =>
          settledOrWaiting(observer, rows[0]!.pid, second)
        )
        const firstRef = await failureOf(
          one.query(saveSql, saveParams({ id: t.X, parent_id: t.P }, version))
        )
        expect(firstRef).toBeUndefined()
        await one.query("COMMIT")
        expect(await second).toBeUndefined()
        await two.query("COMMIT")
        const { rows: state } = await owner.query<{
          parent: string
          related: string
        }>(
          `SELECT (SELECT parent_id FROM public.${TICKET_TABLE} WHERE id = $1) AS parent, (SELECT related_id FROM public.${LINES} WHERE id = $2) AS related`,
          [t.X, line]
        )
        expect(state[0]).toEqual({ parent: t.P, related: t.X })
      } finally {
        await one.query("ROLLBACK").catch(() => undefined)
        await two.query("ROLLBACK").catch(() => undefined)
        await one.end()
        await two.end()
      }
    })
  }, 180_000)

  // Право відкликано між `UPDATE` шапки й замком рядків ТЧ
  // (`docs/architecture/write-core.md` «Рядок не губиться мовчки»). DB, бо
  // доказ — що бачить оператор після чужого `COMMIT`. Пауза — перевірка FK
  // `parent_id`: ціль тримає сесія, яка відкликає право. `parent_id`, а не
  // посилання носія: рядок носія ядро читає ще до `UPDATE`.
  it("refuses a save whose right is revoked before the tabular lock", async () => {
    const model = await compiled(
      compile(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          ticketTree(),
          profileLayer()
        )
      )
    )
    await withCommandTarget(model, async (url, owner) => {
      const save = async (linesOf: (line: string) => { id: string }[]) => {
        const actor = await seedRuntimeActor(owner, [
          TICKET_WRITER_ID,
          TICKET_TARGETS_READER_ID,
        ])
        const t = await seedTickets(owner, actor, [
          ["ROOT", null],
          ["PARENT", null],
        ])
        const line = randomUUID()
        await committed(owner, async () => {
          await owner.query(
            `INSERT INTO public.${LINES} (id, org_id, parent_id, line_number) VALUES ($1, $2, $3, 7)`,
            [line, actor.org, t.ROOT]
          )
        })
        const version = await versionOf(owner, t.ROOT!)
        const saver = await session(url)
        let pending: Promise<unknown> | undefined
        try {
          const pidOf = async (client: pg.Client) =>
            (
              await client.query<{ pid: number }>(
                "SELECT pg_backend_pid() AS pid"
              )
            ).rows[0]!.pid
          const saverPid = await pidOf(saver)
          const ownerPid = await pidOf(owner)
          await seedUnderMaintenance(owner, async () => {
            await owner.query(
              `SELECT 1 FROM public.${TICKET_TABLE} WHERE id = $1 FOR UPDATE`,
              [t.PARENT]
            )
            await openUpdate(saver, actor, t.ROOT!)
            pending = failureOf(
              (async () => {
                await saver.query(
                  saveSql,
                  saveParams(
                    {
                      id: t.ROOT,
                      parent_id: t.PARENT,
                      tabular: { [LINES]: linesOf(line) },
                    },
                    version
                  )
                )
                await saver.query("COMMIT")
              })()
            )
            await withObserver(async (observer) => {
              await waitForLock(observer, saverPid)
              const { rows } = await observer.query<{ blockers: number[] }>(
                "SELECT pg_blocking_pids($1) AS blockers",
                [saverPid]
              )
              expect(rows[0]!.blockers).toEqual([ownerPid])
            })
            // Стан досягнуто: `UPDATE` шапки вже йде, замка рядків ТЧ ще немає
            const { rows: held } = await owner.query<{
              header: boolean
              lines: boolean
            }>(
              `SELECT coalesce(bool_or(l.relation = 'public.${TICKET_TABLE}'::regclass AND l.mode = 'RowExclusiveLock'), false) AS header,
                coalesce(bool_or(l.relation = 'public.${LINES}'::regclass AND l.mode <> 'AccessShareLock'), false) AS lines
              FROM pg_locks l WHERE l.pid = $1 AND l.granted
                AND l.database = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())`,
              [saverPid]
            )
            expect(held).toEqual([{ header: true, lines: false }])
            await owner.query(
              "DELETE FROM public.org_role_assignments WHERE subject = $1 AND archetype = $2",
              [actor.member, TICKET_WRITER_ID]
            )
          })
          const error = await pending
          const { rows: lines } = await owner.query<{
            id: string
            n: number
          }>(
            `SELECT id, line_number AS n FROM public.${LINES} WHERE parent_id = $1`,
            [t.ROOT]
          )
          return {
            refusal:
              error instanceof pg.DatabaseError
                ? [error.code, error.message, error.detail]
                : "saved",
            sameVersion: (await versionOf(owner, t.ROOT!)) === version,
            sameLines:
              lines.length === 1 && lines[0]!.id === line && lines[0]!.n === 7,
          }
        } finally {
          await pending?.catch(() => undefined)
          await saver.query("ROLLBACK").catch(() => undefined)
          await saver.end()
        }
      }
      const refused = {
        refusal: ["42501", "command.forbidden", "no-right"],
        sameVersion: true,
        sameLines: true,
      }
      expect({
        emptied: await save(() => []),
        changed: await save((line) => [{ id: line }]),
      }).toEqual({ emptied: refused, changed: refused })
    })
  }, 180_000)

  // Рядки ТЧ ховає не лише відкликане право, а й межа читання: «Користувача»
  // видно, доки є спільний з ним скоуп. Право `update` при цьому лишається.
  // Пауза — замок таблиці ТЧ: перший оператор, якому вона потрібна, стоїть
  // після `UPDATE` шапки.
  it("refuses a save whose row leaves the read boundary before the tabular lock", async () => {
    const editor = "00000000-0000-4000-8000-000000009981"
    const model = await compiled(
      compile(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          ticketTree(),
          profileLayer(),
          {
            [ROLE_FILE("UsersEditor")]: role(editor, "UsersEditor", "global", {
              grants: [
                grant(objects(["Catalog", "Users"]), ["read", "update"], "any"),
              ],
            }),
          }
        )
      )
    )
    await withCommandTarget(model, async (url, owner, actor) => {
      const target = await seedMember(owner, [actor.org], [])
      const device = randomUUID()
      await seedUnderMaintenance(owner, async () => {
        await owner.query(
          "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
          [randomUUID(), actor.user, editor]
        )
        await owner.query(
          "INSERT INTO public.users_devices (id, parent_id, line_number, label) VALUES ($1, $2, 1, 'phone')",
          [device, target.user]
        )
      })
      const version = async () =>
        (
          await owner.query<{ v: string }>(
            "SELECT version::text AS v FROM public.users WHERE id = $1",
            [target.user]
          )
        ).rows[0]!.v
      const before = await version()
      const saver = await session(url)
      let pending: Promise<unknown> | undefined
      try {
        const { rows } = await saver.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid"
        )
        const pid = rows[0]!.pid
        await seedUnderMaintenance(owner, async () => {
          await owner.query(
            "LOCK TABLE public.users_devices IN ACCESS EXCLUSIVE MODE"
          )
          await openCommand(saver, actor.user, {
            action: "update",
            object: "users",
            root: target.user,
          })
          pending = failureOf(
            (async () => {
              await saver.query(
                "SELECT public.users_save($1::jsonb, $2::bigint, NULL)",
                [
                  JSON.stringify({
                    id: target.user,
                    tabular: { users_devices: [] },
                  }),
                  before,
                ]
              )
              await saver.query("COMMIT")
            })()
          )
          await withObserver((observer) => waitForLock(observer, pid))
          // Стан досягнуто: `UPDATE` шапки виконано, команда чекає таблицю ТЧ
          const { rows: locks } = await owner.query(
            `SELECT l.relation::regclass::text AS name, l.granted FROM pg_locks l
             WHERE l.pid = $1 AND ((l.relation = 'public.users'::regclass AND l.mode = 'RowExclusiveLock') OR NOT l.granted)
             ORDER BY l.granted`,
            [pid]
          )
          expect(locks).toEqual([
            { name: "users_devices", granted: false },
            { name: "users", granted: true },
          ])
          await owner.query("DELETE FROM public.org_member WHERE id = $1", [
            target.members[0],
          ])
        })
        const error = await pending
        const left = await owner.query(
          "SELECT id FROM public.users_devices WHERE parent_id = $1",
          [target.user]
        )
        expect({
          error,
          version: await version(),
          left: left.rows,
        }).toMatchObject({
          error: {
            code: "42501",
            message: "command.forbidden",
            detail: "no-right",
          },
          version: before,
          left: [{ id: device }],
        })
      } finally {
        await pending?.catch(() => undefined)
        await saver.query("ROLLBACK").catch(() => undefined)
        await saver.end()
      }
    })
  }, 180_000)
})
