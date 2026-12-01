import type { RightsSnapshot } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ServiceTarget } from "../readers"
import type { Session } from "../session"
import { createGate } from "../sync/flight"
import { settlePass } from "../sync/settle-pass"
import { createTargetState } from "../sync/target-state"
import { settleTarget } from "../subsets"
import { TASK, key, seed, settle, setup, watch } from "./core-support"
import type { ViewSpec } from "../types"

/*
 * Осідання службових цілей (план SK-3, задача 6): відповідь частини не
 * відкриває порожньої області запису (на `main` вона нічого не комітила), а
 * запис служби змінює лише перехід «політ осів» через шов кроку 7.
 */

// Лічильник `commit` сесії: кожен `commit` будить слухачів пачки (flush).
const commits = vi.hoisted(() => ({ count: 0 }))
vi.mock("../session", async (importOriginal) => {
  const real = await importOriginal<typeof import("../session")>()
  return {
    ...real,
    createSession: (...args: Parameters<typeof real.createSession>) => {
      const session = real.createSession(...args)
      const commit = session.commit.bind(session)
      return {
        ...session,
        commit: (...a: Parameters<typeof commit>) => {
          commits.count++
          return commit(...a)
        },
      }
    },
  }
})

// Виклики шва кроку 7 над службовими цілями: ціль (запис живий, його читають
// після осідання) і наслідок.
const seam = vi.hoisted(() => ({
  calls: [] as { target: unknown; outcome: string }[],
}))
vi.mock("../subsets", async (importOriginal) => {
  const real = await importOriginal<typeof import("../subsets")>()
  const wrapped: typeof real.settleTarget = (s, flight, outcome, ...rest) => {
    if ("part" in s) seam.calls.push({ target: s, outcome })
    return real.settleTarget(s, flight, outcome, ...rest)
  }
  return { ...real, settleTarget: wrapped }
})

const I = 60_000
const V2 = "2".repeat(64)
const USER = "00000000-0000-4000-8000-0000000000a1"
const V1 = "1".repeat(64)
const SNAPSHOT: RightsSnapshot = {
  userId: USER,
  scopeSets: [],
  rights: [],
  members: [],
  heldContainers: [],
  dimensionValues: [],
}
const list: ViewSpec = { kind: "keys", object: TASK, keys: [key(1), key(2)] }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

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
  h.core.setVisible(list, false)
  return { ...h, transport }
}

/** Скільки `commit` зробила сесія за дію. */
const commitsOf = async (act: () => Promise<void>) => {
  const before = commits.count
  await act()
  return commits.count - before
}

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

describe("a service answer opens no write region of its own", () => {
  it("a rights confirmation without a snapshot commits nothing", async () => {
    const h = await open()
    expect(await commitsOf(() => advance(I))).toBe(0)
    expect(h.fake.rightsReads).toEqual([undefined, V1])
  })

  it("a failed rights part commits nothing", async () => {
    const h = await open()
    h.fake.rightsError = { code: "command.unavailable" }
    expect(await commitsOf(() => advance(I))).toBe(0)
    expect(h.log).toContainEqual({ kind: "rights-failed" })
  })

  it("a rights request refused as a whole commits nothing", async () => {
    const h = await open()
    h.reads.stop()
    h.transport.down = true
    expect(await commitsOf(() => advance(I))).toBe(0)
    expect(h.log).toContainEqual({ kind: "rights-failed" })
  })

  it("a failed version part commits nothing", async () => {
    const h = await open()
    h.transport.down = true
    h.reads.stop()
    expect(
      await commitsOf(async () => {
        h.core.requestVersion()
        await settle()
      })
    ).toBe(0)
  })

  it("an applied version part commits once, the commit of applyVersion, as on main", async () => {
    const h = await open()
    expect(
      await commitsOf(async () => {
        h.core.requestVersion()
        await settle()
      })
    ).toBe(1)
    expect(h.fake.requests.at(-1)).toBe(1)
  })
})

describe("a rights answer settles the record of its service target", () => {
  const rightsCalls = () =>
    seam.calls.filter((c) => (c.target as ServiceTarget).part === "rights")
  const pending = () =>
    (rightsCalls()[0]!.target as ServiceTarget).targetState.answerPending

  beforeEach(() => {
    seam.calls.length = 0
  })

  it("applied: the held answer settles the record, the part no longer awaits an answer", async () => {
    const h = await open()
    h.fake.holdRights = true
    h.fake.rightsVersion = V2
    h.fake.rightsSnapshot = { ...SNAPSHOT }
    seam.calls.length = 0
    await advance(I)
    expect(rightsCalls()).toEqual([])
    h.fake.releaseRights()
    await settle()
    expect(rightsCalls().map((c) => c.outcome)).toEqual(["applied"])
    expect(pending()).toBe(false)
  })

  it("failed: the failure settles the record", async () => {
    const h = await open()
    h.fake.rightsError = { code: "command.unavailable" }
    seam.calls.length = 0
    await advance(I)
    expect(rightsCalls().map((c) => c.outcome)).toEqual(["failed"])
    expect(pending()).toBe(false)
  })

  it("closed: a closed session settles nothing (the pass is quiet)", async () => {
    const h = await open()
    h.fake.holdRights = true
    seam.calls.length = 0
    await advance(I)
    h.core.close("disposed")
    h.fake.releaseRights()
    await settle()
    expect(rightsCalls()).toEqual([])
  })
})

describe("the pass without a write region", () => {
  const session = (): Pick<Session, "commit"> => ({
    commit: vi.fn(() => true),
  })
  const target = () => {
    const gate = createGate({
      token: () => ({ valid: true }),
      now: () => 7,
      epoch: () => 3,
    })
    const admitted = gate.admit(
      { reason: "requirement", requirement: "version-unconfirmed" },
      { kind: "service", service: "version" },
      "S1"
    )
    if (!("flight" in admitted)) throw new Error("not admitted")
    return admitted.flight({ kind: "service" })
  }

  it("calls the step-7 seam without a commit, for every outcome", () => {
    const calls: string[] = []
    const s = session()
    const flight = target()
    for (const outcome of ["applied", "discarded-by-epoch"] as const)
      settlePass(s, [{ flight, outcome }], {
        token: { valid: true },
        what: "service",
        writeless: true,
        gate: () => (outcome === "applied" ? "apply" : "discard"),
        settleTarget: (_f, result) => calls.push(result),
      })
    settlePass(s, [{ flight, failure: { error: undefined } }], {
      token: { valid: true },
      what: "service",
      writeless: true,
      settleTarget: (_f, result) => calls.push(result),
    })
    expect(calls).toEqual(["applied", "discarded-by-epoch", "failed"])
    expect(s.commit).not.toHaveBeenCalled()
  })
})

describe("the record of a service target", () => {
  const flightAt = (startedAt: number) => {
    const gate = createGate({
      token: () => ({ valid: true }),
      now: () => startedAt,
      epoch: () => 5,
    })
    const admitted = gate.admit(
      { reason: "requirement", requirement: "version-unconfirmed" },
      { kind: "service", service: "version" },
      "S1"
    )
    if (!("flight" in admitted)) throw new Error("not admitted")
    return admitted.flight({ kind: "service" })
  }
  const version = (): ServiceTarget => ({
    part: "version",
    targetState: createTargetState(),
  })

  it("every settled version read moves the deadline to the start of its flight", () => {
    const s = version()
    settleTarget(s, flightAt(100), "applied", undefined, { readFailed: false })
    expect(s.targetState.refreshedAt).toBe(100)
    settleTarget(s, flightAt(250), "applied", undefined, { readFailed: false })
    expect(s.targetState.refreshedAt).toBe(250)
  })

  it("a failure counts no pause and keeps the deadline", () => {
    const s = version()
    settleTarget(s, flightAt(100), "applied", undefined, { readFailed: false })
    settleTarget(
      s,
      flightAt(250),
      "failed",
      { error: undefined },
      {
        readFailed: true,
      }
    )
    expect(s.targetState).toMatchObject({
      refreshedAt: 100,
      failures: 0,
      failedAt: undefined,
    })
  })

  it("a rights part keeps the deadline of its sending", () => {
    const s: ServiceTarget = {
      part: "rights",
      targetState: createTargetState(),
    }
    s.targetState = { ...s.targetState, refreshedAt: 400 }
    settleTarget(s, flightAt(100), "applied", undefined, { readFailed: false })
    expect(s.targetState.refreshedAt).toBe(400)
  })
})
