import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  COMMAND_SETTING,
  DOCUMENT_DAY_SETTING,
  DOCUMENT_MOMENT_ISOLATION_ERROR,
} from "simetra/model"
import {
  PROJECT_FILE,
  ROLE_FILE,
  TASK_WRITER_ID,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  writeRoles,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  attribute,
  document,
  expectClean,
  uuid,
} from "../../src/compiler/__tests__/helpers"
import { DOCUMENT_DAY_LOCK_SPACE } from "../../src/compiler/document-moment-units"
import { signUp } from "./auth"
import {
  claimsFor,
  commandAs,
  setLocalSetting,
  superuserClient,
  waitForLock,
} from "./connection"
import { attempt } from "./numbering.support"
import {
  assignmentRow,
  deploy,
  insert,
  profileLayer,
  type Seed,
} from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Момент документа ставить база. Рівень DB, бо знімок оператора після замка,
 * читання повз RLS, порядок тригерів, переходи часу й гонку двох транзакцій
 * вирішує Postgres. База тегована: двом сесіям потрібна закомічена модель. Кожен
 * кейс відкочує свою транзакцію або бере свій день.
 *
 * Документи без автонумерації: рядок лічильника ставив би сесії в чергу раніше
 * за замок дня. Нумерований — лише `Act`, для періоду номера.
 */

const db = taggedModelDatabase("doc_moment")
const OWN_WRITER_ID = uuid(8801)
const ACT_ID = uuid(8802)

const register = (id: number, name: string, recorders: string[]) => ({
  id: uuid(id),
  kind: "AccumulationRegister",
  name,
  physicalName: name.toLowerCase(),
  kindLabel: name.toLowerCase(),
  registerType: "Turnover",
  scope: "org",
  recorderTypes: recorders.map((r) => ({ kind: "Document", name: r })),
  resources: [attribute("qty", { type: "Numeric", precision: 15, scale: 3 })],
})

const moving = (name: string, registers: string[]) =>
  document(name, {
    scope: "org",
    numbering: { autonumber: false },
    registerMovements: registers.map((r) => ({
      kind: "AccumulationRegister",
      name: r,
    })),
    posting: {
      movements: registers.map((r) => ({
        register: { kind: "AccumulationRegister", name: r },
        source: "document",
        fields: { qty: "1" },
      })),
    },
  })

/**
 * `Receipt` і `Issue` спільного регістра не мають: їх єднає лише `Transfer`.
 * `Memo` без рухів — сам собі група.
 */
const documentsLayer = (): Layer => ({
  [PROJECT_FILE]: { timezone: "Europe/Kyiv" },
  "accumulation-registers/Stock/Stock.meta.json": register(8811, "Stock", [
    "Receipt",
    "Transfer",
  ]),
  "accumulation-registers/Cash/Cash.meta.json": register(8812, "Cash", [
    "Transfer",
    "Issue",
  ]),
  "documents/Receipt/Receipt.meta.json": moving("Receipt", ["Stock"]),
  "documents/Transfer/Transfer.meta.json": moving("Transfer", [
    "Stock",
    "Cash",
  ]),
  "documents/Issue/Issue.meta.json": moving("Issue", ["Cash"]),
  "documents/Memo/Memo.meta.json": document("Memo", {
    scope: "org",
    numbering: { autonumber: false },
  }),
  "documents/Act/Act.meta.json": document("Act", {
    id: ACT_ID,
    scope: "org",
    numbering: { numberPeriodicity: "Year" },
  }),
  // Бачить і пише лише свої: чужа задача того дня для нього невидима
  [ROLE_FILE("TaskOwnWriter")]: role(
    OWN_WRITER_ID,
    "TaskOwnWriter",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Document", "Task"]),
          ["read", "create", "update"],
          "own"
        ),
        // Ядро звіряє видимість цілі посилання: виконавець — учасник
        grant(objects(["Catalog", "OrgMember"]), ["read"], "any"),
      ],
    }
  ),
})

const NOON = "2025-12-10T10:00:00.000000"
const DAY = "2025-12-10"
const UTC = `to_char(date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS at`

let tx: pg.Client
let other: pg.Client
let observer: pg.Client
const ids: Seed = {}

beforeAll(async () => {
  const result = await compileRights(
    policyDomain(writeRoles(), documentsLayer(), profileLayer())
  )
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  await db.create()
  tx = await db.connect()
  other = await db.connect()
  observer = await superuserClient(db.database)
  await tx.query("BEGIN")
  await deploy(tx, result.model!)
  const create = async (name: string, table: string, values = {}) => {
    ids[name] = randomUUID()
    await insert(tx, table, { id: ids[name], ...values })
  }
  await create("A", "organization")
  await create("B", "organization")
  for (const [user, archetype] of [
    ["writer", TASK_WRITER_ID],
    ["own", OWN_WRITER_ID],
    ["nobody", undefined],
  ] as const) {
    ids[user] = await signUp(tx)
    await create(`${user}@A`, "org_member", {
      org_id: ids.A,
      user_id: ids[user],
    })
    if (archetype !== undefined)
      await insert(tx, "org_role_assignments", {
        org_id: ids.A,
        ...assignmentRow(ids[`${user}@A`]!, { archetype }),
      })
  }
  await tx.query("COMMIT")
  // Пояс сесії — не пояс проєкту: межі дня не сміють на нього спертись
  for (const client of [tx, other])
    await client.query("SET TimeZone = 'America/New_York'")
}, 180_000)

afterAll(async () => {
  for (const client of [tx, other]) {
    await client?.query("ROLLBACK").catch(() => undefined)
    await client?.end()
  }
  await observer?.end()
  await db.drop()
}, 60_000)

/** Транзакція, яку кейс завжди відкочує. */
async function rolledBack(client: pg.Client, fn: () => Promise<void>) {
  await client.query("BEGIN")
  try {
    await fn()
  } finally {
    await client.query("ROLLBACK")
  }
}

/** Контекст фази й день, як їх ставить T3. */
async function phase(
  client: pg.Client,
  object: string,
  root: string,
  day: string,
  action: "create" | "update" = "create"
) {
  await setLocalSetting(
    client,
    COMMAND_SETTING,
    JSON.stringify({ action, object, root })
  )
  await setLocalSetting(client, DOCUMENT_DAY_SETTING, day)
}

/** Рядок без дати чи з готовим моментом; повертає записаний момент UTC. */
async function write(
  client: pg.Client,
  table: string,
  row: { id?: string; org?: string; at?: string } = {}
): Promise<string> {
  const { rows } = await client.query<{ at: string }>(
    `INSERT INTO public.${table} (id, org_id, date) VALUES ($1, $2, $3) RETURNING ${UTC}`,
    [row.id ?? randomUUID(), row.org ?? ids.A, row.at ?? null]
  )
  return rows[0]!.at
}

/** Новий кореневий документ дня `day` без часу. */
async function writeDay(
  client: pg.Client,
  table: string,
  day: string,
  org = ids.A
) {
  const id = randomUUID()
  await phase(client, table, id, day)
  return { id, at: await write(client, table, { id, org }) }
}

/** Замки дня, які тримає друга сесія. */
async function heldDayLocks(): Promise<number> {
  const { rows: own } = await other.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid"
  )
  const { rows } = await observer.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = ${DOCUMENT_DAY_LOCK_SPACE} AND pid = $1`,
    [own[0]!.pid]
  )
  return rows[0]!.n
}

const SAVE = "SELECT public.task_save($1::jsonb, $2::bigint, NULL::jsonb) AS r"

/** Створення задачі ядром від користувача; день — у налаштуванні. */
const saveTask = (user: string) => {
  const id = randomUUID()
  return commandAs(
    tx,
    claimsFor("user", ids[user]!),
    { action: "create", object: "task", root: id },
    SAVE,
    {
      params: [
        JSON.stringify({
          id,
          org_id: ids.A,
          date: null,
          ...(user === "own" ? { assignee_id: ids["own@A"] } : {}),
        }),
        null,
      ],
      after: `SELECT ${UTC} FROM public.task WHERE id = '${id}'`,
    }
  )
}

describe("the moment of a document in Postgres", () => {
  // Пояс Києва: UTC+2 узимку, +3 улітку; доба 2025-03-30 — 23 години, 2025-10-26
  // — 25. Останній документ групи — у `Receipt`, новий — в `Issue`.
  it.each([
    ["an empty day", DAY, null, NOON],
    ["a second and its fraction", DAY, "10:00:30.5", "10:01:30.000000"],
    ["less than a minute left", DAY, "21:59:00", "21:59:59.000000"],
    ["the last second repeats", DAY, "21:59:59", "21:59:59.000000"],
    ["never before the last one", DAY, "21:59:59.7", "21:59:59.700000"],
    ["the last microsecond", DAY, "21:59:59.999999", "21:59:59.999999"],
    ["the first instant counts", DAY, "2025-12-09T22:00:00", "2025-12-09T22:01:00.000000"], // prettier-ignore
    ["the day before does not", DAY, "2025-12-09T21:59:59.999999", NOON],
    ["the day after does not", DAY, "22:00:00", NOON],
    ["23 hours: noon", "2025-03-30", null, "09:00:00.000000"],
    ["23 hours: the end", "2025-03-30", "20:59:30", "20:59:59.000000"],
    ["25 hours: noon", "2025-10-26", null, "10:00:00.000000"],
    ["25 hours: the end", "2025-10-26", "21:59:30", "21:59:59.000000"],
    ["25 hours: the repeated hour", "2025-10-26", "00:59:30", "01:00:30.000000"], // prettier-ignore
  ])("bounds of the day: %s", async (_, day, last, expected) => {
    const full = (time: string) =>
      time.includes("T") ? time : `${day}T${time}`
    await rolledBack(tx, async () => {
      if (last !== null) await write(tx, "receipt", { at: `${full(last)}Z` })
      expect((await writeDay(tx, "issue", day)).at).toBe(full(expected))
    })
  })

  it("the order is shared by documents joined through a third one; a document without registers is alone; another scope is not counted", async () => {
    await rolledBack(tx, async () => {
      expect((await writeDay(tx, "receipt", DAY)).at).toBe(NOON)
      expect((await writeDay(tx, "issue", DAY)).at).toBe(
        "2025-12-10T10:01:00.000000"
      )
      expect((await writeDay(tx, "transfer", DAY)).at).toBe(
        "2025-12-10T10:02:00.000000"
      )
      expect((await writeDay(tx, "memo", DAY)).at).toBe(NOON)
      expect((await writeDay(tx, "receipt", DAY, ids.B)).at).toBe(NOON)
    })
  })

  it("an unposted document marked for deletion counts", async () => {
    await rolledBack(tx, async () => {
      await tx.query(
        "INSERT INTO public.memo (id, org_id, date, deletion_mark) VALUES (gen_random_uuid(), $1, $2, true)",
        [ids.A, "2025-12-10T14:00:00Z"]
      )
      expect((await writeDay(tx, "memo", DAY)).at).toBe(
        "2025-12-10T14:01:00.000000"
      )
    })
  })

  // Другий чекає на перший і бере наступну хвилину: `max` — з нового знімка
  // після замка, інакше обидва дістали б полудень.
  it("two sessions writing one other day get different times", async () => {
    const day = "2025-12-11"
    const { rows } = await other.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    await tx.query("BEGIN")
    await other.query("BEGIN")
    try {
      const first = await writeDay(tx, "receipt", day)
      const second = writeDay(other, "issue", day)
      // Без замка другий завершився б одразу: доказ — час нижче, а не чекання
      await Promise.race([
        second,
        waitForLock(observer, rows[0]!.pid).catch(() => undefined),
      ])
      await tx.query("COMMIT")
      expect(first.at).toBe("2025-12-11T10:00:00.000000")
      expect((await second).at).toBe("2025-12-11T10:01:00.000000")
    } finally {
      await tx.query("ROLLBACK")
      await other.query("ROLLBACK")
    }
  })

  it("another scope and another day do not wait for the lock of the day", async () => {
    await rolledBack(other, async () => {
      await writeDay(other, "memo", DAY)
      expect(await heldDayLocks()).toBe(1)
      await rolledBack(tx, async () => {
        await tx.query("SET LOCAL lock_timeout = '2s'")
        expect((await writeDay(tx, "memo", DAY, ids.B)).at).toBe(NOON)
        expect((await writeDay(tx, "memo", "2025-12-12")).at).toBe(
          "2025-12-12T10:00:00.000000"
        )
      })
    })
  })

  it("outside READ COMMITTED another day is refused, today passes", async () => {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
    try {
      const id = randomUUID()
      await phase(tx, "memo", id, DAY)
      expect(
        await attempt(
          tx,
          "INSERT INTO public.memo (id, org_id) VALUES ($1, $2)",
          [id, ids.A]
        )
      ).toEqual({
        code: DOCUMENT_MOMENT_ISOLATION_ERROR.errcode,
        message: DOCUMENT_MOMENT_ISOLATION_ERROR.message,
      })
      await setLocalSetting(tx, DOCUMENT_DAY_SETTING, "")
      expect(await write(tx, "memo")).toMatch(/^\d{4}-/)
    } finally {
      await tx.query("ROLLBACK")
    }
  })

  // День «сьогодні» названо явно: гілка дня теж не сміє брати замка
  it("today takes no lock and two documents of one transaction differ", async () => {
    const { rows } = await tx.query<{ day: string }>(
      "SELECT ((now() AT TIME ZONE 'Europe/Kyiv')::date)::text AS day"
    )
    const today = rows[0]!.day
    await rolledBack(other, async () => {
      await writeDay(other, "receipt", today)
      await rolledBack(tx, async () => {
        await tx.query("SET LOCAL lock_timeout = '2s'")
        const first = await writeDay(tx, "receipt", today)
        await setLocalSetting(tx, DOCUMENT_DAY_SETTING, "")
        const second = await write(tx, "receipt")
        expect(second > first.at).toBe(true)
        const { rows: near } = await tx.query<{ ok: boolean }>(
          "SELECT bool_and(clock_timestamp() - date < interval '1 minute') AS ok FROM public.receipt WHERE id = $1",
          [first.id]
        )
        expect(near[0]!.ok).toBe(true)
      })
    })
  })

  it("the day goes only to the root row of the phase", async () => {
    await rolledBack(tx, async () => {
      const root = randomUUID()
      await phase(tx, "memo", root, DAY)
      // Інший рядок того самого виду й рядок іншого виду з тим самим ключем
      for (const at of [
        await write(tx, "memo"),
        await write(tx, "receipt", { id: root }),
      ])
        expect(at > "2025-12-11").toBe(true)
      expect(await write(tx, "memo", { id: root })).toBe(NOON)
    })
  })

  it("an update with a day takes a new time and does not count itself; without a day an empty date is refused", async () => {
    await rolledBack(tx, async () => {
      const { id } = await writeDay(tx, "memo", DAY)
      const clear = `UPDATE public.memo SET date = NULL WHERE id = '${id}'`
      // Єдиний документ дня: знову полудень, а не хвилина після себе
      await phase(tx, "memo", id, DAY, "update")
      const { rows } = await tx.query<{ at: string }>(
        `${clear} RETURNING ${UTC}`
      )
      expect(rows[0]!.at).toBe(NOON)
      await write(tx, "memo", { at: "2025-12-10T15:00:00Z" })
      const moved = await tx.query<{ at: string }>(`${clear} RETURNING ${UTC}`)
      expect(moved.rows[0]!.at).toBe("2025-12-10T15:01:00.000000")
      await setLocalSetting(tx, DOCUMENT_DAY_SETTING, "")
      expect(await attempt(tx, clear)).toMatchObject({
        code: "23502",
        table: "memo",
        column: "date",
      })
      // Повний момент тригера не будить, навіть коли день названо
      await setLocalSetting(tx, DOCUMENT_DAY_SETTING, DAY)
      const kept = await tx.query<{ at: string }>(
        `UPDATE public.memo SET date = '2025-12-05T00:00:00Z' WHERE id = '${id}' RETURNING ${UTC}`
      )
      expect(kept.rows[0]!.at).toBe("2025-12-05T00:00:00.000000")
    })
  })

  it("the period of the number sees the date the trigger set", async () => {
    await rolledBack(tx, async () => {
      // Перший номер року вже видано. Нумерація до дати взяла б його вдруге з
      // лічильника без періоду
      await write(tx, "act", { at: "2024-06-01T10:00:00Z" })
      const { id } = await writeDay(tx, "act", "2024-01-01")
      const { rows } = await tx.query<{ period: string; number: string }>(
        `SELECT n.period::text, n.number FROM simetra.numbers n WHERE n.object = $1 AND n.row_id = $2`,
        [ACT_ID, id]
      )
      expect(rows).toEqual([{ period: "2024-01-01", number: "00000000002" }])
    })
  })

  describe("through the command kernel", () => {
    it("a document the user cannot see still counts", async () => {
      await rolledBack(tx, async () => {
        const hidden = randomUUID()
        await tx.query(
          "INSERT INTO public.task (id, org_id, date, assignee_id) VALUES ($1, $2, $3, $4)",
          [hidden, ids.A, "2025-12-10T14:00:00Z", ids["writer@A"]]
        )
        // Стан кейсу: задачу справді не видно
        const seen = await commandAs(
          tx,
          claimsFor("user", ids.own!),
          undefined,
          "SELECT id FROM public.task WHERE id = $1",
          { params: [hidden] }
        )
        expect(seen).toEqual({ rows: [] })
        await setLocalSetting(tx, DOCUMENT_DAY_SETTING, DAY)
        expect(await saveTask("own")).toMatchObject({
          after: [{ at: "2025-12-10T14:01:00.000000" }],
        })
      })
    })

    it("without the right the refusal does not wait for the lock of the day", async () => {
      await rolledBack(other, async () => {
        const held = await writeDay(other, "task", DAY)
        expect(held.at).toBe(NOON)
        // Стан кейсу: замок дня справді тримають
        expect(await heldDayLocks()).toBe(1)
        await rolledBack(tx, async () => {
          await tx.query("SET LOCAL lock_timeout = '500ms'")
          await setLocalSetting(tx, DOCUMENT_DAY_SETTING, DAY)
          expect(await saveTask("nobody")).toMatchObject({
            code: COMMAND_CORE_ERRORS.forbidden.errcode,
            detail: COMMAND_CORE_ERRORS.forbidden.noRight,
          })
        })
      })
    })
  })
})
