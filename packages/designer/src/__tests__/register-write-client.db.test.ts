import { randomUUID } from "node:crypto"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import type { DataRequest, MetadataRef } from "simetra/model"
import { buildClientCatalog } from "simetra/compiler"
import {
  createDataRuntime,
  mutationStatus,
  writerOf,
  type DataRuntime,
  type Mutation,
  type RegisterWriteOperation,
} from "simetra/data"
import {
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import {
  ROLE_FILE,
  grant,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { runtimeHandleOf } from "../../../simetra/src/data/runtime/handle"
import { REGION_READER_ID, heldPostingTarget } from "./posting-runtime.support"
import { seedMember, seedRuntimeActor, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Запис регістра з клієнта проти справжнього обробника даних (спека запису
 * регістра §5.6, кейс 36): чужа правка не губиться мовчки. DB, бо `expected`
 * звіряє ядро бази з тим, що саме воно й віддало в читанні: період, число й
 * посилання мусять пройти це коло без втрат, а фейк джерела своїх форм не
 * міняє. Транспорту сигналів немає навмисно: вигляд перечитує лише записувач.
 * Засів один на файл; кожен кейс бере власне місце (`place`).
 */

const PRICES: MetadataRef = { kind: "InformationRegister", name: "Prices" }
const REGISTER = "InformationRegister.Prices"
const REGION: MetadataRef = { kind: "Catalog", name: "Region" }
const WRITER = uuid(99501)
const READER = uuid(99502)

/** Запис пускають лише з браузера того самого джерела, не з процесу сервера. */
const BROWSER = {
  origin: "https://app.test",
  expectedOrigin: "https://app.test",
  secFetchSite: "same-origin",
}

// Фізичні імена посилань інші за логічні: шлях відмови мусить мати логічне.
const toRegion = (n: number, name: string) => ({
  id: uuid(n),
  name,
  physicalName: `${name}_id`,
  type: "Ref",
  ref: REGION,
})

const layer = (): Layer => ({
  "information-registers/Prices/Prices.meta.json": {
    id: uuid(99510),
    kind: "InformationRegister",
    name: "Prices",
    physicalName: "prices",
    kindLabel: "prices",
    scope: "org",
    periodicity: "Day",
    dimensions: [toRegion(99511, "place")],
    resources: [
      {
        id: uuid(99512),
        name: "amount",
        physicalName: "amount",
        type: "Numeric",
        precision: 12,
        scale: 2,
      },
    ],
    attributes: [
      { id: uuid(99513), name: "note", physicalName: "note", type: "Integer" },
      toRegion(99514, "origin"),
    ],
  },
  [ROLE_FILE("PriceWriter")]: role(
    WRITER,
    "PriceWriter",
    { scopeKind: "org" },
    { grants: [grant([PRICES], ["read", "append", "write"], "any")] }
  ),
  [ROLE_FILE("PriceReader")]: role(
    READER,
    "PriceReader",
    { scopeKind: "org" },
    { grants: [grant([PRICES], ["read"], "any")] }
  ),
})

const target = heldPostingTarget(layer())
let url = ""
const login = heldLogin(() => url, "register_client")
let env: Env
let commands: CommandRuntime
let org = ""
/** `A` править через клієнт, `B` — повз нього, `reader` лише читає. */
const users = { A: "", B: "", reader: "" }
/** Місце чужого тенанта: `A` його не бачить. */
let hidden = ""

const region = async (owner: string) => {
  const id = randomUUID()
  await env.owner.query(
    "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
    [id, owner]
  )
  return id
}

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  commands = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
  org = env.users.org!
  const member = async (id: string) =>
    (await seedMember(env.owner, [org], [id, REGION_READER_ID])).user
  users.A = await member(WRITER)
  users.B = await member(WRITER)
  users.reader = await member(READER)
  hidden = await region((await seedRuntimeActor(env.owner, [WRITER])).org)
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const opened: DataRuntime[] = []
afterEach(() => {
  for (const data of opened.splice(0)) data.dispose()
})

const WAIT = { timeout: 10_000, interval: 20 }

/** Клієнт над справжнім обробником; `lose` губить відповідь наступного `run`. */
function client(user: string) {
  const session = sessionOf(user)
  const handler = createDataHandler(commands)
  const runs: Extract<DataRequest["request"], { type: "run" }>[] = []
  const port = { lose: false }
  const data = createDataRuntime({
    catalog: buildClientCatalog(env.catalog, env.model),
    subject: session.sub,
    log: () => {},
    transport: async (body) => {
      const response = await handler(session, body, BROWSER)
      if (body.request.type !== "run") return response
      runs.push(body.request)
      if (!port.lose) return response
      port.lose = false
      // Сервер уже закомітив: губиться саме відповідь, а не команда.
      expect(response).toMatchObject({ ok: true })
      throw new Error("the answer is lost")
    },
  })
  opened.push(data)
  const save = (operations: readonly RegisterWriteOperation[]) =>
    writerOf(data).writeRecords(REGISTER, operations)
  return { data, runs, port, save }
}

/**
 * Вигляд записів місця. `rows` віддає їх лише тоді, коли знімок — відповідь
 * сервера після останнього запису: `ready` і не `isUnconfirmed`.
 */
function shown(data: DataRuntime, place: string) {
  const view = runtimeHandleOf(data).core.result({
    kind: "result",
    object: REGISTER,
    source: "records",
    where: { attribute: "place", op: "eq", value: place },
    orderBy: [{ attribute: "period", direction: "asc" }],
  })
  view.subscribe(() => {})
  return {
    rows: () =>
      vi.waitFor(() => {
        const { status, isUnconfirmed, rows } = view.getSnapshot()
        expect({ status, isUnconfirmed }).toEqual({
          status: "ready",
          isUnconfirmed: false,
        })
        return rows.map((row) => row.values)
      }, WAIT),
  }
}
type Row = Awaited<ReturnType<ReturnType<typeof shown>["rows"]>>[number]

const day = (n: number) => `2026-03-0${n}T12:00:00Z`
/** Повний ключ запису, яким його показав вигляд. */
const keyOf = ({ org: scope, place, period }: Row) => ({
  org: scope,
  place,
  period,
})
const fieldsOf = ({ amount, note, origin }: Row) => ({ amount, note, origin })

/** Правка показаного запису: `expected` — рядок вигляду цілим. */
const edit = (seen: Row, change: object): RegisterWriteOperation => ({
  mode: "merge",
  filter: keyOf(seen),
  records: [{ ...change }],
  expected: [seen],
})
const remove = (seen: Row): RegisterWriteOperation => ({
  mode: "replace",
  filter: keyOf(seen),
  records: [],
  expected: [seen],
})
/** Новий запис: автор бачив, що ключ вільний. */
const add = (
  place: string,
  n: number,
  fields: object
): RegisterWriteOperation => ({
  mode: "merge",
  filter: { org, place, period: day(n) },
  records: [{ ...fields }],
  expected: [],
})

/** Запис користувача `B` повз клієнт `A`: без звірки, останній переміг. */
const byB = (place: string, n: number, fields: object) =>
  commands.run(sessionOf(users.B), {
    action: "write",
    object: PRICES,
    mode: "merge",
    filter: { org, place, period: day(n) },
    records: [{ ...fields }],
  })

/** Збережене в базі власником, повз RLS: `[день, amount, note]`. */
const stored = async (place: string) => {
  const { rows } = await env.owner.query<{
    period: Date
    amount: string
    note: number | null
  }>(
    "SELECT period, amount, note FROM public.prices WHERE place_id = $1 ORDER BY period",
    [place]
  )
  // Початок дня — у поясі проєкту: пів доби далі це той самий день і в UTC.
  return rows.map((r) => [
    new Date(r.period.getTime() + 43_200_000).getUTCDate(),
    r.amount,
    r.note,
  ])
}
const amounts = (rows: readonly Row[]) => rows.map((r) => [r.amount, r.note])

/** Відмова мутації разом зі станом, який бачить форма. */
const refusal = async (mutation: Mutation) => {
  const result = await mutation.settled
  if (result.ok) throw new Error("the write succeeded")
  return { state: mutationStatus(mutation).state, error: result.error }
}
const conflictAt = (operationIndex: number) => ({
  state: "conflict",
  error: {
    code: "command.conflict",
    reason: "fields",
    object: PRICES,
    operation: "write",
    operationIndex,
    fate: "not_applied",
  },
})

/** Місце з одним записом (10.00, нотатка 1), який `A` уже бачить. */
async function seen() {
  const place = await region(org)
  await byB(place, 1, { amount: "10.00", note: 1, origin: place })
  const a = client(users.A)
  const view = shown(a.data, place)
  const [row, ...rest] = await view.rows()
  expect(rest).toEqual([])
  expect(row).toMatchObject({ org, place, amount: "10.00", note: 1 })
  return { ...a, place, view, row: row! }
}

describe("a foreign change under the edit", () => {
  it("of the same field: conflict, the view shows it; the save over it succeeds (#1051)", async () => {
    const { place, view, row, save } = await seen()
    await byB(place, 1, { amount: "20.00" })
    expect(await stored(place)).toEqual([[1, "20.00", 1]])

    expect(await refusal(save([edit(row, { amount: "30.00" })]))).toEqual(
      conflictAt(0)
    )
    expect(await stored(place)).toEqual([[1, "20.00", 1]])
    const [theirs] = await view.rows()
    expect(theirs).toMatchObject({ amount: "20.00", note: 1 })

    expect(
      await save([edit(theirs!, { amount: "30.00" })]).settled
    ).toMatchObject({ ok: true })
    expect(await stored(place)).toEqual([[1, "30.00", 1]])
    expect(amounts(await view.rows())).toEqual([["30.00", 1]])
  })

  it("of another field: both changes stay", async () => {
    const { place, view, row, save } = await seen()
    await byB(place, 1, { note: 2 })
    expect(await stored(place)).toEqual([[1, "10.00", 2]])
    expect(await save([edit(row, { amount: "30.00" })]).settled).toMatchObject({
      ok: true,
    })
    expect(await stored(place)).toEqual([[1, "30.00", 2]])
    expect(amounts(await view.rows())).toEqual([["30.00", 2]])
  })
})

describe("a change of the key", () => {
  const move = (row: Row, place: string, to: number) => [
    remove(row),
    add(place, to, fieldsOf(row)),
  ]

  it("to a free key: the old record is gone, the new one is there", async () => {
    const { place, view, row, save } = await seen()
    expect(await save(move(row, place, 2)).settled).toMatchObject({
      ok: true,
      rows: [undefined, undefined],
    })
    expect(await stored(place)).toEqual([[2, "10.00", 1]])
    expect(amounts(await view.rows())).toEqual([["10.00", 1]])
  })

  it("to a key taken meanwhile: conflict of the second operation, both records as they were", async () => {
    const { place, view, row, save } = await seen()
    await byB(place, 2, { amount: "20.00", note: 2 })
    const both = [
      [1, "10.00", 1],
      [2, "20.00", 2],
    ]
    expect(await stored(place)).toEqual(both)
    expect(await refusal(save(move(row, place, 2)))).toEqual(conflictAt(1))
    expect(await stored(place)).toEqual(both)
    expect(amounts(await view.rows())).toEqual([
      ["10.00", 1],
      ["20.00", 2],
    ])
  })
})

describe("a deletion", () => {
  it("of the record as it was seen removes it", async () => {
    const { place, view, row, save } = await seen()
    expect(await save([remove(row)]).settled).toMatchObject({ ok: true })
    expect(await stored(place)).toEqual([])
    expect(await view.rows()).toEqual([])
  })

  it("after a foreign change of any field is a conflict, the record stays", async () => {
    const { place, view, row, save } = await seen()
    await byB(place, 1, { note: 2 })
    expect(await stored(place)).toEqual([[1, "10.00", 2]])
    expect(await refusal(save([remove(row)]))).toEqual(conflictAt(0))
    expect(await stored(place)).toEqual([[1, "10.00", 2]])
    expect(amounts(await view.rows())).toEqual([["10.00", 2]])
  })
})

it("a repeat with the same expected after a lost answer is a conflict; there is one record", async () => {
  const place = await region(org)
  const { data, port, runs, save } = client(users.A)
  const view = shown(data, place)
  expect(await view.rows()).toEqual([])
  const create = () => save([add(place, 1, { amount: "10.00", note: 1 })])
  port.lose = true
  expect(await refusal(create())).toMatchObject({
    state: "unknown",
    error: { fate: "unknown" },
  })
  // Записувач сам не повторює, а доля видна з перечитаного вигляду.
  expect(runs).toHaveLength(1)
  expect(amounts(await view.rows())).toEqual([["10.00", 1]])
  expect(await refusal(create())).toEqual(conflictAt(0))
  expect(runs).toHaveLength(2)
  expect(await stored(place)).toEqual([[1, "10.00", 1]])
})

it("a role without write: can answers denied, and the server refuses the write", async () => {
  const place = await region(org)
  await byB(place, 1, { amount: "10.00", note: 1 })
  /** Відповідь зі знімка прав: до нього обидві ролі мали б ту саму. */
  const judged = async (data: DataRuntime) => {
    data.onRightsChange(() => {})
    await vi.waitFor(
      () => expect(runtimeHandleOf(data).core.rights()).toBeDefined(),
      WAIT
    )
    return data.can("write", REGISTER, { scope: org })
  }
  expect(await judged(client(users.A).data)).toBe("server-decides")

  const { data, save } = client(users.reader)
  expect(await judged(data)).toBe("denied")
  const [row] = await shown(data, place).rows()
  expect(await refusal(save([edit(row!, { amount: "30.00" })]))).toMatchObject({
    state: "failed",
    error: { code: "command.forbidden", object: PRICES, fate: "not_applied" },
  })
  expect(await stored(place)).toEqual([[1, "10.00", 1]])
})

it("a reference to an invisible target is refused with the logical path", async () => {
  const place = await region(org)
  const { save } = client(users.A)
  const invalid = (path: string) => ({
    state: "failed",
    error: {
      code: "command.invalid",
      path,
      pathKind: "record",
      operationIndex: 0,
      fate: "not_applied",
    },
  })
  expect(
    await refusal(save([add(place, 1, { amount: "10.00", origin: hidden })]))
  ).toMatchObject(invalid("records.0.origin"))
  expect(
    await refusal(save([add(hidden, 1, { amount: "10.00" })]))
  ).toMatchObject(invalid("filter.place"))
  expect(await stored(place)).toEqual([])
  expect(await stored(hidden)).toEqual([])
})
