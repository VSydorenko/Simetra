import { isDeepStrictEqual } from "node:util"
import type { RightsSnapshot } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SyncState, SyncTarget } from "../core"
import type { ViewSpec } from "../types"
import {
  TASK,
  key,
  seed,
  settle,
  setup,
  watch,
  type CoreHarness,
} from "./core-support"

/*
 * Характеризація службових цілей `main` для SK-3 (план задача 6, Р-SK3-8):
 * строк знімка прав, черга й політ службових частин у місцях, де стан
 * переходить із замикань `core.ts` у запис цілі. Поведінка `main` не
 * змінюється, тож файл зелений і до переносу, і після нього.
 */

const I = 60_000
const USER = "00000000-0000-4000-8000-0000000000a1"
const V1 = "1".repeat(64)
const SNAPSHOT: RightsSnapshot = {
  userId: USER,
  scopeSets: [],
  rights: [],
  members: [],
  dimensionValues: [],
}
const list: ViewSpec = { kind: "keys", object: TASK, keys: [key(1), key(2)] }
const RIGHTS = { kind: "service", service: "rights" } as const
const VERSION = { kind: "service", service: "version" } as const

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const stateOf = (
  h: CoreHarness,
  target: typeof RIGHTS | typeof VERSION
): SyncState | undefined =>
  h.inspect
    .sync()
    .find((s) => isDeepStrictEqual(s.target as SyncTarget, target))

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

/**
 * Ядро з рядками в сховищі й невидимим виглядом: такт несе лише частину
 * `rights`. `down` відмовляє запит цілком, ще до сервера.
 */
const open = async () => {
  const transport = { down: false }
  const h = setup({
    mode: "auto",
    now: () => Date.now(),
    limits: { revalidateIntervalMs: I },
    rightsSnapshot: true,
    server: (fake) => ({
      ...fake.server,
      read: (...args: Parameters<typeof fake.server.read>) =>
        transport.down
          ? Promise.reject(new Error("transport down"))
          : fake.server.read(...args),
    }),
  })
  seed(h.fake, 1, 4)
  h.fake.rightsSnapshot = SNAPSHOT
  h.fake.rightsVersion = V1
  const view = h.core.view(list)
  watch(view)
  await settle()
  expect(view.getSnapshot().status).toBe("ready")
  h.core.setVisible(list, false)
  return { ...h, transport }
}

describe("the rights deadline on main counts from every sending, whatever its outcome", () => {
  it("a failed rights part: the next part goes I after its sending, not on the next tick", async () => {
    const h = await open()
    h.fake.rightsError = { code: "command.unavailable" }
    await advance(I)
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    expect(h.log).toContainEqual({ kind: "rights-failed" })
    // Строк — від відправки збійної частини: такту з таймером 0 мс немає.
    expect(stateOf(h, RIGHTS)).toMatchObject({ due: Date.now() + I })
    await advance(I - 1)
    expect(h.fake.rightsReads).toHaveLength(2)
    await advance(1)
    expect(h.fake.rightsReads).toEqual([undefined, V1, V1])
  })

  it("a request refused as a whole: the deadline still counts from its sending", async () => {
    const h = await open()
    // Запит не доходить до фейкового сервера: журналу, з яким О1 звіряє події,
    // у цьому випадку немає.
    h.reads.stop()
    h.transport.down = true
    const from = h.fake.rightsReads.length
    await advance(I)
    expect(h.log).toContainEqual({ kind: "rights-failed" })
    expect(stateOf(h, RIGHTS)).toMatchObject({ due: Date.now() + I })
    h.transport.down = false
    await advance(I - 1)
    expect(h.fake.rightsReads).toHaveLength(from)
    await advance(1)
    expect(h.fake.rightsReads).toHaveLength(from + 1)
  })

  it("a confirmation without a snapshot: the deadline counts from its sending", async () => {
    const h = await open()
    const before = h.core.rights()
    await advance(I)
    // Сервер підтвердив `known`: знімок той самий, епоха відправки — стара.
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    expect(h.core.rights()).toEqual(before)
    expect(stateOf(h, RIGHTS)).toMatchObject({
      proof: before!.rightsEpoch,
      due: Date.now() + I,
    })
  })
})

describe("the service queues on main", () => {
  it("rights: one tail with the cause of the first call, read once after the flight", async () => {
    const h = await open()
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const sent = h.fake.rightsReads.length
    const flight = stateOf(h, RIGHTS)!.flights
    expect(flight).toEqual([{ kind: "service", epoch: expect.any(Number) }])
    h.core.requestRights()
    h.core.requestRights()
    expect(stateOf(h, RIGHTS)).toMatchObject({
      flights: flight,
      queued: [
        {
          kind: "service",
          cause: { reason: "requirement", requirement: "rights-unconfirmed" },
        },
      ],
    })
    h.fake.releaseRights()
    await settle()
    // Хвіст пішов одним запитом і зараз летить сам.
    expect(h.fake.rightsReads).toHaveLength(sent + 1)
    expect(stateOf(h, RIGHTS)).toMatchObject({ queued: [] })
    expect(stateOf(h, RIGHTS)!.flights).toHaveLength(1)
    expect(stateOf(h, RIGHTS)!.flights[0]!.epoch).toBeGreaterThan(
      flight[0]!.epoch!
    )
    h.fake.releaseRights()
    await settle()
    expect(stateOf(h, RIGHTS)).toMatchObject({ flights: [], queued: [] })
    expect(h.fake.rightsReads).toHaveLength(sent + 1)
  })

  it("version: one tail, read once after the flight; no epoch, cause, proof or due", async () => {
    const h = await open()
    // Версія йде в одному запиті з частиною `rights`, яку фейк тримає.
    h.fake.holdRights = true
    const from = h.fake.requests.length
    h.core.requestVersion()
    h.core.requestRights()
    await settle()
    h.core.requestVersion()
    h.core.requestVersion()
    expect(stateOf(h, VERSION)).toEqual({
      target: VERSION,
      requirements: [{ kind: "version-unconfirmed" }],
      flights: [{ kind: "service" }],
      queued: [{ kind: "service" }],
      deferral: "promised",
    })
    h.fake.releaseRights()
    await settle()
    // Хвіст — ще один запит лише з `version`.
    expect(h.fake.requests.slice(from)).toEqual([2, 1])
    expect(stateOf(h, VERSION)).toEqual({
      target: VERSION,
      requirements: [],
      flights: [],
      queued: [],
    })
  })
})
