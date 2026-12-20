import type { DataResponse } from "simetra/model"
import { afterEach, describe, expect, it } from "vitest"
import { failedWrite } from "../../__tests__/support"
import { writerOf } from "../../data-writer"
import type { DataRuntime } from "../../runtime/runtime"
import { mutationStatus } from "../mutation-status"
import { createFakeSource } from "../testing/fake-source"
import { createTestRuntime } from "../testing/test-runtime"
import type { Mutation } from "../types"
import { OBJECTS, TASK, key, seed, settle } from "./core-support"
import { harness, mounted, K } from "./overlay-harness"

/*
 * Стан мутації з долі кожного джерела помилки запису (`docs/architecture/client-write.md` «Помилки»; клієнтська половина
 * сценарію «запис зафіксовано, кодування відповіді впало» — серверна в `data-handler.test.ts`): відповідь проходить справжній рантайм —
 * розбір схеми конверта й `errorFromWire` — над фейковим сервером. Без
 * розкодованого конверта запису стан `unknown`, не `failed`; доля, що не
 * `not_applied`, не дає `retry`.
 */

const EPOCH = "e".repeat(64)
const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

async function opened(epoch: string | null = EPOCH) {
  const fake = createFakeSource({ objects: OBJECTS, epoch })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake })
  runtimes.push(made.runtime)
  await settle()
  const update = () =>
    writerOf(made.runtime).update(
      TASK,
      key(1),
      { title: "mine" },
      { expectedVersion: fake.row(TASK, key(1))!.version }
    )
  return { ...made, update }
}

/** The status of a settled refusal: its state, the error and the action fields that hold an action. */
async function refusedStatus(m: Mutation) {
  const result = await m.settled
  await settle()
  expect(result.ok).toBe(false)
  const status = mutationStatus(m) as unknown as Record<string, unknown>
  const offered = Object.keys(status).filter(
    (k) =>
      k !== "id" && k !== "state" && k !== "error" && status[k] !== undefined
  )
  return { status, offered, result }
}

describe("the state from the fate of each error source", () => {
  it("the write committed, then encoding the answer failed (command.internal applied): unknown, dismiss only, the row written", async () => {
    const t = await opened()
    t.fake.afterWrite = "applied"
    const { status, offered } = await refusedStatus(t.update())
    expect(status.state).toBe("unknown")
    expect((status.error as { fate?: unknown }).fate).toBe("applied")
    expect(status.error).toEqual({ code: "command.internal", fate: "applied" })
    expect(offered).toEqual(["dismiss"])
    expect(t.fake.row(TASK, key(1))!.values.title).toBe("mine")
  })

  it("the server in doubt at COMMIT (command.unavailable unknown): unknown, dismiss only", async () => {
    const t = await opened()
    t.fake.afterWrite = "unknown"
    const { status, offered } = await refusedStatus(t.update())
    expect(status).toMatchObject({
      state: "unknown",
      error: { code: "command.unavailable", fate: "unknown" },
    })
    expect(offered).toEqual(["dismiss"])
  })

  it("a transport exception: unknown, dismiss only", async () => {
    const t = await opened()
    t.fake.afterWrite = "lost"
    const { status, offered } = await refusedStatus(t.update())
    expect(status).toMatchObject({
      state: "unknown",
      error: { code: "command.unavailable", fate: "unknown" },
    })
    expect(offered).toEqual(["dismiss"])
  })

  // Правдоподібні `not_applied` і повторюваний код у недійсному конверті:
  // прочитаний без схеми, він відкрив би `retry` над записом, що стоїть.
  it("an envelope without serverHash with not_applied and a retryable code: unknown, no retry", async () => {
    const t = await opened()
    t.wire.replies.push({
      ok: false,
      error: { code: "command.unavailable", fate: "not_applied" },
    } as unknown as DataResponse)
    const m = t.update()
    const { status, offered } = await refusedStatus(m)
    expect(t.wire.replies).toHaveLength(0)
    expect(t.wire.calls.at(-1)!.request.type).toBe("run")
    expect(status).toMatchObject({
      state: "unknown",
      error: { code: "command.unavailable", fate: "unknown" },
    })
    expect(offered).toEqual(["dismiss"])
  })

  it("an ok answer the client cannot decode (epoch null): applied, unknown, dismiss only", async () => {
    const t = await opened(null)
    const { status, offered } = await refusedStatus(t.update())
    expect(status).toMatchObject({
      state: "unknown",
      error: { code: "command.internal", fate: "applied" },
    })
    expect(offered).toEqual(["dismiss"])
  })

  it("the control: a refusal from a rolled-back transaction with a retryable code is failed with retry", async () => {
    const t = await opened()
    t.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    const { status, offered } = await refusedStatus(t.update())
    expect(status).toMatchObject({
      state: "failed",
      error: { code: "command.busy", fate: "not_applied" },
    })
    expect(offered.sort()).toEqual(["cancel", "retry"])
  })

  it("the source rejected run (no answer from the port): unknown, dismiss only", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.afterWrite = "lost"
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const { status, offered } = await refusedStatus(m)
    expect(status).toMatchObject({
      state: "unknown",
      error: { code: "command.internal", fate: "unknown" },
    })
    expect(offered).toEqual(["dismiss"])
  })
})
