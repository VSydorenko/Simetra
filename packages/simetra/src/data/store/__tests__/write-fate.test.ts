import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import { mutationStatus } from "../mutation-status"
import { retryable } from "../write-fate"
import { TASK, settle } from "./core-support"
import { K, harness, holdReads, mounted, type Harness } from "./overlay-harness"

/*
 * Доля запису на джерелах ядра (П4-B §7.3, #880): кожна помилка запису несе
 * `fate`, а закриття осідає спробу її власною долею за ознакою «передано
 * джерелу». Стан мутації тут не судиться — лише поле помилки.
 */

const update = (h: Harness, version: number) =>
  h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })

/** A mounted card whose one update the server answered with `error`, held in the journal. */
async function answered(error: CommandError) {
  const h = harness()
  const { version } = await mounted(h)
  h.port.refuse = error
  const m = update(h, version)
  expect(await m.settled).toEqual({ ok: false, error })
  await settle()
  h.port.refuse = undefined
  expect(h.inspect.mutations()).toHaveLength(1)
  return { h, m }
}

describe("close over an attempt the server answered: the fate of that answer", () => {
  it.each([
    [{ code: "command.busy", fate: "not_applied" }, "not_applied"],
    // Відповіді немає (504): запис міг стати.
    [{ code: "command.unavailable", fate: "unknown" }, "unknown"],
  ] as const)("%o → dropped with fate %s", async (error, fate) => {
    const { h, m } = await answered(error)
    h.core.close("disposed")
    expect(mutationStatus(m)).toMatchObject({
      state: "dropped",
      error: { code: "command.unavailable", reason: "disposed", fate },
    })
  })

  it("an answer without fate reads as unknown at the close", async () => {
    const { h, m } = await answered({ code: "command.busy" })
    h.core.close("session-changed")
    expect(mutationStatus(m)).toMatchObject({
      state: "dropped",
      error: {
        code: "command.unauthenticated",
        reason: "session-changed",
        fate: "unknown",
      },
    })
  })
})

describe("close over a re-send of the version path", () => {
  it("the first run refused not_applied, its re-send in flight: dropped with fate unknown, not the first answer's", async () => {
    const h = harness()
    const { version } = await mounted(h)
    // Чужа зміна іншого поля: повтор версійного шляху піде з новою версією.
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.refuse = {
      code: "command.conflict",
      reason: "version",
      fate: "not_applied",
    }
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    // Перечитування дало нову версію; другий `run` летить без відповіді.
    h.port.refuse = undefined
    h.port.hold = true
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(h.port.runs).toBe(2)
    h.core.close("disposed")
    expect(await m.settled).toEqual({
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "disposed",
        fate: "unknown",
      },
    })
  })
})

describe("a rejected source.run (П4-B §7.3, row ґ)", () => {
  it("settles command.internal with fate unknown: the run may have reached the server", async () => {
    const h = harness(undefined, {}, () => {
      throw new Error("a defect of the write path")
    })
    const { version } = await mounted(h)
    const m = update(h, version)
    expect(await m.settled).toEqual({
      ok: false,
      error: { code: "command.internal", fate: "unknown" },
    })
    expect(h.port.runs).toBe(1)
  })
})

// `retry` (Р-880-6): нічого не записано й код з таблиці повторюваних кодів
// T0. Кожна ознака — окремий рядок: друга не затуляє першої.
describe("retryable: not_applied and a retryable code", () => {
  it.each([
    [{ code: "command.unavailable", fate: "not_applied" }, true],
    [{ code: "command.busy", fate: "not_applied" }, true],
    [{ code: "command.unavailable", fate: "unknown" }, false],
    [{ code: "command.busy", fate: "applied" }, false],
    [{ code: "command.busy" }, false],
    [{ code: "command.invalid", fate: "not_applied" }, false],
    [{ code: "command.internal", fate: "not_applied" }, false],
  ] as const)("%o → %s", (error, expected) => {
    expect(retryable(error)).toBe(expected)
  })
})
