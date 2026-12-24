import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import { mutationStatus } from "../mutation-status"
import { TASK, settle } from "./core-support"
import {
  K,
  harness,
  holdReads,
  mounted,
  withoutRows,
  type Harness,
} from "./overlay-harness"

/*
 * Доля запису на джерелах ядра (`docs/architecture/client-write.md` «Помилки»): кожна помилка запису несе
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

  it("an ok without a row waits for its confirmation re-read: dropped with fate applied", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = update(h, version)
    await settle()
    // Запис на сервері стоїть, а перечитування підтвердження ще летить.
    expect(h.fake.row(TASK, K)!.values.title).toBe("a")
    expect(h.fake.pending.length).toBeGreaterThan(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    h.core.close("disposed")
    const error = {
      code: "command.unavailable",
      reason: "disposed",
      fate: "applied",
    }
    expect(await m.settled).toEqual({ ok: false, error })
    expect(mutationStatus(m)).toMatchObject({ state: "dropped", error })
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

describe("a rejected source.run", () => {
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
