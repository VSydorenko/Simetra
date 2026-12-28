import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CommandError,
  type RightsRow,
} from "simetra/model"
import { mutationStatus, onMutationStatus } from "../mutation-status"
import { answerOf } from "../rights"
import type { ServerPort } from "../source"
import type { FakeSource } from "../testing/fake-source"
import type { Mutation, MutationStatus, RegisterWriteOperation } from "../types"
import { S, registerReads, settle, setup } from "./core-support"
import { watchResult } from "./result-support"
import {
  DAY,
  FILTER,
  LIMITS,
  NEXT_DAY,
  RATES,
  limits,
  mergeRate,
  rateRow,
  rates,
  ratesView,
  readOnly,
  setRates,
} from "./register-write-support"
import { T, USER, grant, readRow, snapshotOf } from "./rights-support"

/*
 * Запис регістра з клієнта (`docs/superpowers/specs/2026-12-22-register-record-write-design.md`
 * §5.5, кейси 30–34 §5.6). Сигналів у ядра немає: нове значення мусить дати
 * саме осідання запису.
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

type RunRequest = Parameters<ServerPort["run"]>[0]

/** Ядро з курсами: кожен `run` записано, `hold` тримає відповіді. */
async function opened(options: Parameters<typeof setup>[0] = {}) {
  const sent: RunRequest[] = []
  const held: (() => void)[] = []
  const port = { hold: false }
  const h = setup({
    ...{ epoch: "e".repeat(64), registers: [rates, limits, readOnly] },
    now: () => Date.now(),
    server: (fake): ServerPort => ({
      ...fake.server,
      run: async (request) => {
        sent.push(request)
        if (port.hold) await new Promise<void>((go) => held.push(go))
        return fake.server.run(request)
      },
    }),
    ...options,
  })
  setRates(h.fake, rateRow("41"))
  h.fake.setRegisterRows(RATES, "sliceLast", [rateRow("41")])
  h.fake.setRegisterRows(LIMITS, "records", [rateRow("9")])
  const view = h.core.result(ratesView())
  const { seen, unsubscribe } = watchResult(view)
  await settle()
  expect(shown(view)).toEqual(["ready", "41"])
  return {
    ...{ ...h, view, seen, unsubscribe, sent, port },
    release() {
      port.hold = false
      for (const go of held.splice(0)) go()
    },
    reads: (register = RATES) => registerReads(h.fake, register).length,
    stored: () => h.fake.registerRows(RATES, "records"),
  }
}

type Handle = ReturnType<Awaited<ReturnType<typeof setup>>["core"]["result"]>
const shown = (view: Handle) => {
  const { status, rows } = view.getSnapshot()
  return [status, ...rows.map((row) => row.values.rate)]
}
const firstRow = (view: Handle) => view.getSnapshot().rows[0]!.values
const stateOf = (m: Mutation) => mutationStatus(m).state
/** Дріт: тіло операцій `run` за логічними іменами колонок фікстури. */
const operations = (request: RunRequest) =>
  (request.batch ?? [request.operation]) as unknown as Record<string, unknown>[]

const refusal = (code: CommandError["code"], fate: "not_applied" | "unknown") =>
  expect.objectContaining({ code, fate })

const refusing = (error: CommandError) => ({
  server: (fake: FakeSource): ServerPort => ({
    ...fake.server,
    run: () => Promise.reject(new CommandFailure(error)),
  }),
})

describe("a register write", () => {
  it("settles without a key and rows, and shows the new value without signals", async () => {
    const h = await opened()
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    expect(mutationStatus(m)).toEqual({
      ...{ id: m.id, state: "pending", cancel: undefined },
    })
    expect(shown(h.view)).toEqual(["ready", "41"])
    const result = await m.settled
    expect(result).toEqual({
      ...{ ok: true, key: undefined, rows: [undefined] },
      ...{ writtenVersions: [undefined], versionEpoch: undefined },
    })
    expect(mutationStatus(m)).toEqual({ id: m.id, state: "settled", result })
    await settle()
    expect(shown(h.view)).toEqual(["ready", "43"])
    expect(h.stored()).toEqual([rateRow("43")])
  })

  it("sends one run with the kernel hash of the register and no version epoch", async () => {
    const h = await opened()
    await h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))]).settled
    expect(h.sent).toEqual([
      {
        operation: {
          ...{ action: "write", object: rates.id, mode: "merge" },
          filter: { org_col: FILTER.org, currency_col: "USD" },
          records: [{ period_col: DAY, rate_col: "43" }],
          expected: [{ period_col: DAY, rate_col: "41" }],
        },
        kernels: { [rates.id]: rates.kernelHash },
      },
    ])
  })

  it("a change of the key is one package with a row per operation", async () => {
    const h = await opened()
    const m = h.core.writeRecords(RATES, [
      {
        ...{ mode: "replace", filter: { ...FILTER, period: DAY }, records: [] },
        expected: [rateRow("41")],
      },
      {
        ...{ mode: "merge", filter: FILTER, expected: [] },
        records: [{ period: NEXT_DAY, rate: "41", note: "bank" }],
      },
    ])
    expect(await m.settled).toMatchObject({ rows: [undefined, undefined] })
    expect(h.sent).toHaveLength(1)
    expect(h.stored()).toEqual([rateRow("41", { period: NEXT_DAY })])
  })

  // Кейс 30: база — значення в мить початку правки, а не рядок вигляду.
  it("sends the values the edit began with, though the view shows newer ones", async () => {
    const h = await opened()
    const seen = firstRow(h.view)
    setRates(h.fake, rateRow("42"))
    h.view.refresh()
    await settle()
    expect(shown(h.view)).toEqual(["ready", "42"])
    const m = h.core.writeRecords(RATES, [mergeRate("43", seen)])
    expect(await m.settled).toMatchObject({
      error: refusal("command.conflict", "not_applied"),
    })
    expect(operations(h.sent[0]!)[0]).toMatchObject({
      expected: [{ rate_col: "41" }],
    })
    expect(h.stored()).toEqual([rateRow("42")])
  })
})

describe("a register write over a record the user has not seen", () => {
  // Суми збіглися, тож сервер різниці ключів не побачив би.
  const EUR = rateRow("41", { currency: "EUR" })
  const filter = { ...FILTER, currency: "EUR" }

  it.each<RegisterWriteOperation>([
    {
      ...{ mode: "merge", filter, records: [{ period: DAY, rate: "43" }] },
      expected: [rateRow("41")],
    },
    {
      ...{ mode: "replace", filter: { ...filter, period: DAY }, records: [] },
      expected: [rateRow("41")],
    },
  ])("$mode throws before the transport and writes nothing", async (op) => {
    const h = await opened()
    setRates(h.fake, rateRow("41"), EUR)
    expect(() => h.core.writeRecords(RATES, [op])).toThrow(
      expect.objectContaining({ code: "data.perform-payload-invalid" })
    )
    await settle()
    expect(h.sent).toEqual([])
    expect(h.stored()).toEqual([rateRow("41"), EUR])
  })
})

describe("the re-read after a register write", () => {
  it("every view of the register waits for a new answer by the time the write is known", async () => {
    const h = await opened()
    const slice = h.core.result(
      ratesView({ source: { virtualTable: "sliceLast" } })
    )
    const other = h.core.result({ ...ratesView(), object: LIMITS })
    watchResult(slice)
    watchResult(other)
    await settle()
    const before = h.reads()
    h.fake.hold = (read) => read.register !== undefined
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    // Слухач чує мутацію синхронно з осіданням: перестановку кроків видно йому.
    const heard: unknown[] = []
    onMutationStatus(m, ({ state }) => {
      heard.push([
        state,
        h.view.getSnapshot().status,
        slice.getSnapshot().status,
      ])
    })
    await m.settled
    expect(heard).toEqual([["settled", "refreshing", "refreshing"]])
    expect(shown(h.view)).toEqual(["refreshing", "41"])
    expect(shown(other)).toEqual(["ready", "9"])
    await settle()
    // Два читання на два вигляди регістра, сусіднього не читають.
    expect(h.reads()).toBe(before + 2)
    expect(h.reads(LIMITS)).toBe(1)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(shown(h.view)).toEqual(["ready", "43"])
  })

  // Кейс 32: читання, старше за запис, вимоги не знімає.
  it("a read in flight when the write settles does not answer for it", async () => {
    const h = await opened()
    h.fake.hold = (read) => read.register !== undefined
    h.view.refresh()
    await settle()
    const old = h.fake.take()
    const before = h.fake.clock
    await h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))]).settled
    expect(shown(h.view)).toEqual(["refreshing", "41"])
    old.answer(before)
    await settle()
    expect(shown(h.view)).toEqual(["refreshing", "41"])
    expect(h.fake.pending).toHaveLength(1)
    h.fake.take().answer()
    await settle()
    expect(shown(h.view)).toEqual(["ready", "43"])
  })

  it("a view nobody watches reads when it is watched again", async () => {
    const h = await opened()
    h.unsubscribe()
    const before = h.reads()
    await h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))]).settled
    await settle()
    expect(h.reads()).toBe(before)
    watchResult(h.view)
    await settle()
    expect(h.reads()).toBe(before + 1)
    expect(shown(h.view)).toEqual(["ready", "43"])
  })
})

// Форма бере нову базу з вигляду: склад, прочитаний до запису, вона мусить
// відрізнити й тоді, коли він показаний як готовий.
describe("`isUnconfirmed` of a view", () => {
  /** Кожен почутий знімок: стан, ознака й показані значення. */
  const heardOf = ({
    seen,
  }: Pick<Awaited<ReturnType<typeof opened>>, "seen">) =>
    seen.map(({ status, isUnconfirmed, rows }) => [
      ...[status, isUnconfirmed],
      ...rows.map((row) => row.values.rate),
    ])
  const write = (h: Awaited<ReturnType<typeof opened>>) =>
    h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))]).settled

  it("a hidden tab: ready and unconfirmed until the read after it returns", async () => {
    const h = await opened()
    h.core.suspend()
    h.seen.length = 0
    const before = h.reads()
    await write(h)
    expect(heardOf(h)).toEqual([["ready", true, "41"]])
    await settle()
    expect(heardOf(h)).toEqual([["ready", true, "41"]])
    expect(h.reads()).toBe(before)
    h.core.resume()
    await settle()
    expect(h.reads()).toBe(before + 1)
    expect(heardOf(h).at(-1)).toEqual(["ready", false, "43"])
  })

  it("an older read lands as ready and unconfirmed; the newer one confirms", async () => {
    const h = await opened()
    h.fake.hold = (read) => read.register !== undefined
    h.view.refresh()
    await settle()
    const old = h.fake.take()
    const before = h.fake.clock
    await write(h)
    h.seen.length = 0
    old.answer(before)
    await settle()
    expect(heardOf(h)).toEqual([
      ["ready", true, "41"],
      ["refreshing", true, "41"],
    ])
    h.fake.take().answer()
    await settle()
    expect(heardOf(h).at(-1)).toEqual(["ready", false, "43"])
  })

  it("a failed read leaves it, the next successful one lifts it", async () => {
    const h = await opened()
    h.fake.hold = (read) => read.register !== undefined
    await write(h)
    await settle()
    h.fake.take().fail("command.unavailable")
    await settle()
    expect(heardOf(h).at(-1)).toEqual(["error", true, "41"])
    h.fake.hold = undefined
    h.view.refresh()
    await settle()
    expect(heardOf(h).at(-1)).toEqual(["ready", false, "43"])
  })

  it("a read of the user without a change never sets it", async () => {
    const h = await opened()
    h.view.refresh()
    await settle()
    expect(h.seen.map((x) => x.status)).toContain("refreshing")
    expect(h.seen.map((x) => x.isUnconfirmed)).not.toContain(true)
    expect(h.view.getSnapshot().isUnconfirmed).toBe(false)
  })
})

/** Що лишається від конфлікту після дії людини чи закриття. */
const BARE_CONFLICT = {
  ...{ code: "command.conflict", reason: "fields", fate: "not_applied" },
  object: { kind: "InformationRegister", name: "Rates" },
}

/** Осідання й дія, яка прибирає відмову. */
async function refused(m: Mutation) {
  const result = await m.settled
  if (result.ok) throw new Error("the write was not refused")
  const status = mutationStatus(m) as Extract<
    MutationStatus,
    { state: "conflict" | "failed" | "unknown" }
  >
  expect(mutationStatus(m)).toBe(status)
  return { result, status }
}

describe("a refused register write", () => {
  it("conflict: nothing is written, the view shows the foreign value, only cancel", async () => {
    const h = await opened()
    setRates(h.fake, rateRow("50"))
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    const { result, status } = await refused(m)
    expect(status).toEqual({
      ...{ id: m.id, state: "conflict", overwrite: undefined },
      error: {
        ...{ code: "command.conflict", reason: "fields", fate: "not_applied" },
        object: { kind: "InformationRegister", name: "Rates" },
        operationIndex: 0,
      },
      cancel: expect.any(Function) as unknown,
    })
    expect(shown(h.view)).toEqual(["refreshing", "41"])
    await settle()
    expect(shown(h.view)).toEqual(["ready", "50"])
    expect(h.sent).toHaveLength(1)
    const heard: string[] = []
    onMutationStatus(m, ({ state }) => heard.push(state))
    if (status.state !== "conflict") throw new Error("not a conflict")
    expect(status.cancel()).toBe(true)
    expect(status.cancel()).toBe(false)
    expect(heard).toEqual(["settled"])
    expect(mutationStatus(m)).toEqual({
      ...{ id: m.id, state: "settled" },
      result: { ok: false, error: BARE_CONFLICT },
    })
    // Відданий через `settled` результат — справа його тримача.
    expect(result.error).toMatchObject({ operationIndex: 0 })
    expect(await m.settled).toBe(result)
  })

  it("the refusal of the second operation names it, and the first is not written", async () => {
    const h = await opened()
    const taken = rateRow("42", { period: NEXT_DAY })
    setRates(h.fake, rateRow("41"), taken)
    const { status } = await refused(
      h.core.writeRecords(RATES, [
        {
          ...{ mode: "replace", filter: { ...FILTER, period: DAY } },
          ...{ records: [], expected: [rateRow("41")] },
        },
        {
          ...{ mode: "merge", filter: FILTER, expected: [] },
          records: [{ period: NEXT_DAY, rate: "41" }],
        },
      ])
    )
    expect(status.error).toMatchObject({ operationIndex: 1 })
    expect(h.stored()).toEqual([rateRow("41"), taken])
  })

  // Кейс 33: запис міг дійти, тож стан один, а повтору клієнт не робить.
  it.each([
    ["applied", "command.internal", "applied", "43"],
    ["unknown", "command.unavailable", "unknown", "43"],
    ["lost", "command.internal", "unknown", "43"],
    ["before the server", "command.internal", "unknown", "41"],
  ] as const)(
    "a lost answer (%s): unknown, read again, no second run",
    async (end, code, fate, value) => {
      const h = await opened()
      if (end === "before the server") h.fake.breaksBeforeRun = true
      else h.fake.afterWrite = end
      const edit = mergeRate("43", rateRow("41"))
      const m = h.core.writeRecords(RATES, [edit])
      const { status } = await refused(m)
      expect(status).toEqual({
        ...{ id: m.id, state: "unknown", error: { code, fate } },
        dismiss: expect.any(Function) as unknown,
      })
      expect(shown(h.view)).toEqual(["refreshing", "41"])
      await settle()
      expect(shown(h.view)).toEqual(["ready", value])
      await vi.advanceTimersByTimeAsync(200_000)
      expect(h.sent).toHaveLength(1)
      // Повтор зі старою базою: дійшов перший запис — конфлікт, ні — запис.
      h.fake.afterWrite = undefined
      h.fake.breaksBeforeRun = false
      const again = await h.core.writeRecords(RATES, [edit]).settled
      expect(again.ok).toBe(value === "41")
      if (!again.ok) expect(again.error.code).toBe("command.conflict")
      expect(h.stored()).toEqual([rateRow("43")])
      if (status.state !== "unknown") throw new Error("not unknown")
      expect(status.dismiss()).toBe(true)
      expect(stateOf(m)).toBe("settled")
    }
  )

  it("any other refusal: failed with its error as it came, and no re-read", async () => {
    const error: CommandError = {
      ...{ code: "command.constraint", fate: "not_applied" },
      ...{ path: "records.0.rate", pathKind: "record", operationIndex: 0 },
      attributes: ["rate"],
      object: { kind: "InformationRegister", name: "Rates" },
    }
    const h = await opened(refusing(error))
    const before = h.reads()
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    const { status } = await refused(m)
    expect(status).toEqual({
      ...{ id: m.id, state: "failed", error, retry: undefined },
      cancel: expect.any(Function) as unknown,
    })
    await settle()
    expect(h.reads()).toBe(before)
    expect(shown(h.view)).toEqual(["ready", "41"])
    // Шлях і реквізити відмови описують набране: після дії їх немає.
    if (status.state !== "failed") throw new Error("not failed")
    status.cancel()
    const { code, fate, object } = error
    expect(mutationStatus(m)).toEqual({
      ...{ id: m.id, state: "settled" },
      result: { ok: false, error: { code, fate, object } },
    })
  })

  it("a dismissed `unknown` keeps no text of the refusal", async () => {
    const h = await opened(
      refusing({
        code: "command.internal",
        fate: "unknown",
        message: { en: "41.5 USD" },
        problems: [
          { code: "rate-high", path: "rate", message: { en: "41.5 USD" } },
        ],
        problemsTruncated: true,
      })
    )
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    const { result, status } = await refused(m)
    expect(result.error).toMatchObject({
      message: { en: "41.5 USD" },
      problems: [{ message: { en: "41.5 USD" } }],
      problemsTruncated: true,
    })
    if (status.state !== "unknown") throw new Error("not unknown")
    status.dismiss()
    expect(mutationStatus(m)).toEqual({
      ...{ id: m.id, state: "settled" },
      result: {
        ok: false,
        error: { code: "command.internal", fate: "unknown" },
      },
    })
  })

  it("a value the type of the attribute does not take never reaches the server", async () => {
    const h = await opened()
    const { status } = await refused(
      h.core.writeRecords(RATES, [mergeRate("much", rateRow("41"))])
    )
    expect(status).toMatchObject({
      state: "failed",
      error: {
        ...{ code: "command.invalid", fate: "not_applied" },
        ...{ path: "records.0.rate", pathKind: "record" },
      },
    })
    expect(h.sent).toEqual([])
  })
})

// Кейс 34.
describe("a register write without the transport", () => {
  const edit = [mergeRate("43", rateRow("41"))]

  it("a stale-client refusal marks the register; the next write is not sent", async () => {
    const error: CommandError = {
      ...{ code: "command.stale-client", fate: "not_applied" },
      object: { kind: "InformationRegister", name: "Rates" },
    }
    const h = await opened()
    const server = h.fake.server as { run: ServerPort["run"] }
    server.run = () => Promise.reject(new CommandFailure(error))
    const before = h.reads()
    const first = await refused(h.core.writeRecords(RATES, edit))
    expect(first.status).toMatchObject({ state: "failed", error })
    expect(h.view.getSnapshot()).toMatchObject({ isStale: true, rows: [] })
    const m = h.core.writeRecords(RATES, edit)
    const { status } = await refused(m)
    expect(status).toEqual({
      ...{ id: m.id, state: "failed", error, retry: undefined },
      cancel: expect.any(Function) as unknown,
    })
    await settle()
    expect(h.sent).toHaveLength(1)
    expect(h.reads()).toBe(before)
  })

  it("a closed session refuses, not applied", async () => {
    const h = await opened()
    h.core.close("disposed")
    const m = h.core.writeRecords(RATES, edit)
    expect(await m.settled).toEqual({
      ok: false,
      error: refusal("command.unavailable", "not_applied"),
    })
    expect(stateOf(m)).toBe("refused")
    expect(h.sent).toEqual([])
  })

  it("a close during the run drops the write; the late answer changes nothing", async () => {
    const h = await opened()
    h.port.hold = true
    const m = h.core.writeRecords(RATES, edit)
    await settle()
    const heard: MutationStatus[] = []
    onMutationStatus(m, (status) => heard.push(status))
    h.core.close("session-changed")
    const result = await m.settled
    const error = refusal("command.unauthenticated", "unknown")
    expect(result).toEqual({ ok: false, error })
    const dropped = {
      ...{ id: m.id, state: "dropped", error },
      dismiss: expect.any(Function) as unknown,
    }
    expect(heard).toEqual([dropped])
    const { log } = h
    log.length = 0
    h.release()
    await settle()
    // Сервер запис виконав, а клієнт уже нічого не пише й не читає.
    expect(h.stored()).toEqual([rateRow("43")])
    expect(heard).toHaveLength(1)
    expect(log).toEqual([])
    const status = mutationStatus(m)
    if (status.state !== "dropped") throw new Error("not dropped")
    expect(status.dismiss()).toBe(true)
    expect(mutationStatus(m)).toEqual({ id: m.id, state: "settled", result })
  })

  it("a listener of the view that closes the core by the answer: applied, not lost", async () => {
    const h = await opened()
    h.view.subscribe(() => {
      if (h.view.getSnapshot().status === "refreshing") h.core.close("disposed")
    })
    const m = h.core.writeRecords(RATES, edit)
    expect(await m.settled).toEqual({
      ok: false,
      error: refusal("command.unavailable", "applied" as never),
    })
    expect(stateOf(m)).toBe("dropped")
  })

  it("a refusal the user has not acted on is dropped by the close", async () => {
    const h = await opened()
    setRates(h.fake, rateRow("50"))
    const m = h.core.writeRecords(RATES, edit)
    await refused(m)
    const heard: string[] = []
    onMutationStatus(m, ({ state }) => heard.push(state))
    h.core.close("disposed")
    expect(heard).toEqual(["dropped"])
  })

  it("an action taken before the close comes too late, though nobody read the state since", async () => {
    const h = await opened()
    setRates(h.fake, rateRow("50"))
    const m = h.core.writeRecords(RATES, edit)
    const { status } = await refused(m)
    h.core.close("disposed")
    if (status.state !== "conflict") throw new Error("not a conflict")
    expect(status.cancel()).toBe(false)
    const dropped = mutationStatus(m)
    if (dropped.state !== "dropped") throw new Error("not dropped")
    dropped.dismiss()
    // Від відмови закритої сесії лишається тільки код, причина, доля й регістр.
    expect(mutationStatus(m)).toEqual({
      ...{ id: m.id, state: "settled" },
      result: {
        ok: false,
        error: BARE_CONFLICT,
      },
    })
  })
})

describe("a register write over lost rights", () => {
  it("settles once, and the view never shows what was read before the loss", async () => {
    const h = await opened({ rightsSnapshot: true })
    h.port.hold = true
    const m = h.core.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    await settle()
    // Право зникло: сервер рядків більше не дає.
    h.fake.hold = (read) => read.register !== undefined
    grant(h.fake, snapshotOf([]))
    h.core.requestRights()
    await settle()
    expect(shown(h.view)).toEqual(["loading"])
    h.release()
    await m.settled
    expect(stateOf(m)).toBe("settled")
    setRates(h.fake)
    h.seen.length = 0
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(shown(h.view)).toEqual(["ready"])
    expect(h.seen.flatMap(({ rows }) => rows)).toEqual([])
  })
})

// Право на запис судять ті самі рядки знімка, що й читання: клієнт ховає дію
// лише тоді, коли її напевно відхилить база.
describe("the right to write a register", () => {
  const ratesRow = (over: Partial<RightsRow> = {}) =>
    readRow(S, { object: rates.kindLabel, action: "write", ...over })
  const open = { ...rates, publicRead: "anon" as const }
  const { scopeKind, ...plain } = rates
  void scopeKind
  /** Відповідь до знімка прав і після нього. */
  async function asked(
    rows: RightsRow[],
    {
      register = rates,
      scope = S,
      action = "write",
    }: {
      register?: typeof rates
      scope?: string | undefined
      action?: string
    } = {}
  ) {
    const h = setup({ rightsSnapshot: true, registers: [register] })
    grant(h.fake, snapshotOf(rows, [S, T], USER))
    // Змонтований `useCan` — підписник: він і просить перший знімок.
    h.core.onRightsChange(() => {})
    const name = `${register.kind}.${register.name}`
    const ask = () => answerOf(h.core.can(action, name, { scope }))
    const before = ask()
    await settle()
    return [before, ask()]
  }
  const other = { object: "limits" }
  const dimension = { extent: "dimension", dimensionId: T } as const
  const container = { level: "container", container: T } as const

  it.each<[string, RightsRow[], string, Parameters<typeof asked>[1]?]>([
    ["a row of the scope", [ratesRow()], "server-decides"],
    ["a row of another scope", [ratesRow({ scope: T })], "denied"],
    ["a row of a container", [ratesRow(container)], "server-decides"],
    // Чий це контейнер, знімок не каже.
    [
      "a row of a container without a scope",
      [ratesRow({ ...container, scope: null })],
      "server-decides",
    ],
    ["a row by a dimension", [ratesRow(dimension)], "server-decides"],
    ["only `read`", [ratesRow({ action: "read" })], "denied"],
    ["only `append`", [ratesRow({ action: "append" })], "denied"],
    ["a row of another register", [ratesRow(other)], "denied"],
    ["`publicRead` without a row", [], "denied", { register: open }],
    [
      "`publicRead` and a row",
      [ratesRow()],
      "server-decides",
      { register: open },
    ],
    [
      "an unscoped register with a global row",
      [ratesRow({ level: "global", scope: null })],
      "server-decides",
      { register: plain },
    ],
    ["an unscoped register without a row", [], "denied", { register: plain }],
    // Решту дій над регістром клієнт не судить, `append` теж.
    ["`append` itself", [], "server-decides", { action: "append" }],
  ])("%s", async (_name, rows, expected, options) => {
    const [before, after] = await asked(rows, options)
    expect(before).toBe(
      options?.action === undefined ? "awaiting-snapshot" : "server-decides"
    )
    expect(after).toBe(expected)
  })

  it("a register without the operation: denied, whatever the rows and before them", async () => {
    const register = { ...readOnly, kindLabel: rates.kindLabel }
    expect(await asked([ratesRow()], { register })).toEqual([
      "denied",
      "denied",
    ])
  })
})

describe("the types of a register write (case 35)", () => {
  it("merge and replace need `expected`, keepExisting takes none", () => {
    const given = { filter: FILTER, records: [] }
    // @ts-expect-error — `merge` без `expected`
    const merge: RegisterWriteOperation = { ...given, mode: "merge" }
    // @ts-expect-error — `replace` без `expected`
    const replace: RegisterWriteOperation = { ...given, mode: "replace" }
    const all = { ...given, expected: [] }
    // @ts-expect-error — `keepExisting` нічого не звіряє
    const keep: RegisterWriteOperation = { ...all, mode: "keepExisting" }
    expect([merge, replace, keep]).toHaveLength(3)
  })
})
