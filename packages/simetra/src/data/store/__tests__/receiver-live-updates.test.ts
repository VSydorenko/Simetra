import {
  ZERO_UUID,
  channelTopic,
  type RightsSnapshot,
  type SignalTransport,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import { S, TASK, key, seed, settle, setup, task } from "./core-support"

/*
 * `liveUpdatesLost` (`docs/architecture/realtime.md` «Відмова й розрив»):
 * деякий утримуваний канал не приєднано 10 с поспіль.
 */

const USER = "00000000-0000-4000-8000-0000000000a1"
const snapshot: RightsSnapshot = {
  userId: USER,
  scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
  rights: [
    {
      level: "scope",
      levelId: null,
      scope: S,
      container: null,
      object: "task",
      action: "read",
      extent: "any",
      dimensionId: null,
    },
  ],
  members: [],
  heldContainers: [],
  dimensionValues: [],
}
const CHANGES = channelTopic({
  kind: "changes",
  scopeKindId: SCOPE_KIND_ID,
  scope: S,
  object: task.id,
})
const GLOBAL = channelTopic({
  kind: "rights",
  scopeKindId: ZERO_UUID,
  scope: ZERO_UUID,
})

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

/** A core that holds the change channel of Task and three rights channels. */
async function harness() {
  const transport = createFakeSignalTransport()
  const h = setup({ rightsSnapshot: true, signals: transport })
  h.fake.rightsSnapshot = snapshot
  h.fake.rightsVersion = "1".repeat(64)
  seed(h.fake, 1, 1)
  h.core
    .view({ kind: "keys", object: TASK, keys: [key(1)] })
    .subscribe(() => {})
  await settle()
  const channels = [...transport.subscribed().keys()]
  expect(channels).toHaveLength(4)
  expect(channels).toContain(CHANGES)
  const seen: boolean[] = []
  h.core.onLiveUpdatesChange(() => seen.push(h.core.liveUpdatesLost))
  const join = (...names: string[]) => {
    for (const channel of names) transport.join(channel, true)
  }
  const joinAll = () => join(...channels)
  return { ...h, transport, channels, seen, join, joinAll }
}

describe("liveUpdatesLost", () => {
  it("turns true after 10 s when no channel ever joins, without any error of the port", async () => {
    const h = await harness()
    await pass(9_999)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([])
    await pass(1)
    expect(h.core.liveUpdatesLost).toBe(true)
    expect(h.seen).toEqual([true])
  })

  it("stays silent when the channels join just before 10 s", async () => {
    const h = await harness()
    await pass(9_999)
    h.joinAll()
    await pass(30_000)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([])
  })

  it("counts a later break of the connection from its own start", async () => {
    const h = await harness()
    await pass(5_000)
    h.joinAll()
    await pass(3_000)
    h.transport.fail({ kind: "transport" })
    await pass(9_999)
    expect(h.core.liveUpdatesLost).toBe(false)
    await pass(1)
    expect(h.core.liveUpdatesLost).toBe(true)
    expect(h.seen).toEqual([true])
  })

  it("does not start the delay again for another broken channel", async () => {
    const h = await harness()
    h.joinAll()
    h.transport.fail({ kind: "transport", channel: CHANGES })
    await pass(6_000)
    h.transport.fail({ kind: "transport", channel: GLOBAL })
    h.join(CHANGES)
    await pass(3_999)
    expect(h.core.liveUpdatesLost).toBe(false)
    await pass(1)
    expect(h.core.liveUpdatesLost).toBe(true)
  })

  it("turns false in the same turn as the last channel joins, and not earlier", async () => {
    const h = await harness()
    await pass(10_000)
    h.join(...h.channels.filter((c) => c !== CHANGES))
    expect(h.core.liveUpdatesLost).toBe(true)
    expect(h.seen).toEqual([true])
    h.join(CHANGES)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([true, false])
  })

  it("stays false without a signal transport", async () => {
    const h = setup({ rightsSnapshot: true })
    h.fake.rightsSnapshot = snapshot
    h.core.requestRights()
    await pass(30_000)
    expect(h.core.liveUpdatesLost).toBe(false)
  })

  it("does not count a refused channel: the only unjoined one refused", async () => {
    const h = await harness()
    h.join(...h.channels.filter((c) => c !== CHANGES))
    h.transport.fail({ kind: "auth", channel: CHANGES })
    await pass(30_000)
    expect(h.transport.subscribed().has(CHANGES)).toBe(false)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([])
  })

  it("returns to false when the lost channel is refused", async () => {
    const h = await harness()
    h.join(...h.channels.filter((c) => c !== CHANGES))
    await pass(10_000)
    h.transport.fail({ kind: "auth", channel: CHANGES })
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([true, false])
  })

  it("starts no delay when stopped in the middle of taking channels", async () => {
    const fake = createFakeSignalTransport()
    const subscribe = vi.fn<SignalTransport["subscribe"]>(
      (channels, onSignal, onError) => {
        const off = fake.subscribe(channels, onSignal, onError)
        // Транспорт відмовляє назавжди ще всередині `subscribe`.
        onError({ kind: "auth", final: true })
        return off
      }
    )
    const h = setup({
      rightsSnapshot: true,
      signals: { ...fake, subscribe },
    })
    h.fake.rightsSnapshot = snapshot
    const seen: boolean[] = []
    h.core.onLiveUpdatesChange(() => seen.push(h.core.liveUpdatesLost))
    h.core.requestRights()
    await settle()
    // Цикл узяв і решту каналів уже після зупинки.
    expect(subscribe.mock.calls.length).toBeGreaterThan(1)
    expect(h.core.liveUpdatesLost).toBe(false)
    await pass(10_000)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(seen).toEqual([])
  })

  it("isolates a throwing listener", async () => {
    const transport: SignalTransport = createFakeSignalTransport()
    const h = setup({ rightsSnapshot: true, signals: transport })
    h.fake.rightsSnapshot = snapshot
    h.core.onLiveUpdatesChange(() => {
      throw new Error("listener")
    })
    let calls = 0
    const off = h.core.onLiveUpdatesChange(() => calls++)
    h.core.requestRights()
    await settle()
    await pass(10_000)
    expect(calls).toBe(1)
    expect(h.log.map((e) => e.kind)).toContain("listener-failed")
    off()
  })

  it("drops the delay when the receiver stops during an outage", async () => {
    const h = await harness()
    await pass(5_000)
    h.core.stopSignals()
    await pass(30_000)
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([])
  })

  it("tells a subscriber false when stopped from inside a commit, and only after it", async () => {
    const h = await harness()
    await pass(10_000)
    let insideCommit: boolean[] = []
    h.core.commit(() => {
      h.core.stopSignals()
      insideCommit = [...h.seen]
    }, h.core.token())
    expect(insideCommit).toEqual([true])
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([true, false])
  })

  it("tells a subscriber false when the core closes without stopSignals", async () => {
    const h = await harness()
    await pass(10_000)
    h.core.close("disposed")
    expect(h.core.liveUpdatesLost).toBe(false)
    expect(h.seen).toEqual([true, false])
  })
})
