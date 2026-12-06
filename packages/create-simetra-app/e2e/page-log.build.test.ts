// Помічники журналу сторінки (`page-log.ts`) на записаному журналі: кожен
// шлях хибно-зеленого — червоний (кадр після читання, кадр іншого каналу,
// читання до кадру з відповіддю після, старе останнє читання).
import { describe, expect, it } from "vitest"
import { DEFAULT_CORE_LIMITS } from "simetra/data"
import {
  BATCH_WINDOW_MS,
  RIGHTS_REACTION_MS,
  SIGNAL_REACTION_MS,
  boundCondition,
  parseCentrifugoFrame,
  stateFromReadAfterFrame,
  subscriptionReady,
  type LoggedFrame,
  type LoggedRequest,
  type PageLog,
} from "./page-log"

const CHANNEL = "simetra-object:client"
const OTHER = "simetra-object:country"
const T0 = 1_000_000
const INTERVAL = DEFAULT_CORE_LIMITS.revalidateIntervalMs

const read = (
  sentAt: number,
  items: LoggedRequest["items"],
  text = "{}",
  respondedAt: number | null = sentAt + 50
): LoggedRequest => ({
  sentAt,
  url: "/_serverFn/x",
  kind: "data",
  items,
  ...(respondedAt === null ? {} : { respondedAt }),
  status: 200,
  text,
})
const LIST = { type: "query", object: "o1", view: '{"object":"o1","list":1}' }
const CARD = { type: "query", object: "o1", view: '{"object":"o1","id":"r"}' }
const RIGHTS = { type: "rights" }

const frame = (
  at: number,
  direction: "sent" | "received",
  payload: string,
  socket = 1
): LoggedFrame => ({
  at,
  socket,
  direction,
  commands: parseCentrifugoFrame(payload, direction),
})
const pub = (at: number, channel: string) =>
  frame(
    at,
    "received",
    JSON.stringify({ push: { channel, pub: { data: {} } } })
  )
const subscribe = (at: number, id: number, channel: string) => [
  frame(at, "sent", JSON.stringify({ id, subscribe: { channel } })),
  frame(at + 10, "received", JSON.stringify({ id, subscribe: {} })),
]

describe("parseCentrifugoFrame", () => {
  it("splits commands, skips pings and keeps the channel of a publication", () => {
    const payload = `{}\n${JSON.stringify({ push: { channel: CHANNEL, pub: {} } })}`
    expect(parseCentrifugoFrame(payload, "received")).toEqual([
      { kind: "other" },
      { kind: "pub", channel: CHANNEL },
    ])
  })

  it("tells a subscribe error from a subscribe reply", () => {
    expect(
      parseCentrifugoFrame('{"id":2,"error":{"code":103}}', "received")
    ).toEqual([{ kind: "reply", id: 2, error: true }])
    expect(parseCentrifugoFrame('{"id":2,"subscribe":{}}', "received")).toEqual(
      [{ kind: "reply", id: 2, replyTo: "subscribe" }]
    )
  })
})

describe("subscriptionReady", () => {
  const frames = subscribe(T0, 2, CHANNEL)

  it("needs the subscribe reply and a finished read sent after it", () => {
    const log: PageLog = {
      frames,
      requests: [read(T0 + 100, [LIST])],
    }
    expect(subscriptionReady(log, CHANNEL)).toBe(true)
  })

  it("refuses a subscribe on another channel", () => {
    expect(
      subscriptionReady({ frames, requests: [read(T0 + 100, [LIST])] }, OTHER)
    ).toBe(false)
  })

  it("refuses an error reply", () => {
    const failed = [
      frame(
        T0,
        "sent",
        JSON.stringify({ id: 2, subscribe: { channel: CHANNEL } })
      ),
      frame(T0 + 10, "received", '{"id":2,"error":{"code":103}}'),
    ]
    expect(
      subscriptionReady(
        { frames: failed, requests: [read(T0 + 100, [LIST])] },
        CHANNEL
      )
    ).toBe(false)
  })

  it("refuses when the join-wave read was sent before the reply", () => {
    expect(
      subscriptionReady({ frames, requests: [read(T0 - 100, [LIST])] }, CHANNEL)
    ).toBe(false)
  })

  it("refuses when the join-wave read has no response yet", () => {
    expect(
      subscriptionReady(
        {
          frames,
          requests: [read(T0 + 100, [LIST], "{}", null)],
        },
        CHANNEL
      )
    ).toBe(false)
  })

  it("does not take a reply of another socket's command id", () => {
    const mixed = [
      frame(
        T0,
        "sent",
        JSON.stringify({ id: 2, subscribe: { channel: CHANNEL } }),
        1
      ),
      frame(T0 + 10, "received", '{"id":2,"subscribe":{}}', 2),
    ]
    expect(
      subscriptionReady(
        { frames: mixed, requests: [read(T0 + 100, [LIST])] },
        CHANNEL
      )
    ).toBe(false)
  })
})

describe("stateFromReadAfterFrame", () => {
  const want = {
    channel: CHANNEL,
    since: T0,
    withinMs: BATCH_WINDOW_MS,
    carries: (text: string) => text.includes("NEW"),
  }

  it("accepts a read sent after the frame within the bound", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], "NEW")],
      },
      want
    )
    expect(verdict.ok).toBe(true)
  })

  it("refuses a frame that came after the read", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 3_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], "NEW")],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a frame of another channel", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, OTHER)],
        requests: [read(T0 + 1_500, [LIST], "NEW")],
      },
      want
    )
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no publication frame"),
    })
  })

  it("refuses a read sent before the frame whose response came after", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 900, [LIST], "NEW", T0 + 1_400)],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a read sent later than the bound after the frame", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_000 + BATCH_WINDOW_MS + 1, [LIST], "NEW")],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a read whose response lacks the state", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], "OLD")],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("ignores a frame before the start of the scenario", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 - 500, CHANNEL)],
        requests: [read(T0 - 400, [LIST], "NEW")],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("gives rights a longer reaction bound than a row change", () => {
    expect(RIGHTS_REACTION_MS).toBeGreaterThan(BATCH_WINDOW_MS)
  })
})

describe("boundCondition", () => {
  const trigger = T0 + 20_000
  const fresh = [read(T0 + 10_000, [LIST, RIGHTS]), read(T0 + 12_000, [CARD])]

  it("passes when every last read is young enough", () => {
    expect(boundCondition({ frames: [], requests: fresh }, trigger)).toEqual({
      ok: true,
      failures: [],
    })
  })

  it("refuses an old last read of a view", () => {
    const old = [
      read(trigger - 0.9 * INTERVAL + SIGNAL_REACTION_MS, [LIST]),
      read(trigger - 1_000, [RIGHTS]),
    ]
    const verdict = boundCondition({ frames: [], requests: old }, trigger)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures).toHaveLength(1)
    expect(verdict.failures[0]).toContain("view")
  })

  it("accepts a read one millisecond younger than the edge", () => {
    const edge = [
      read(trigger - 0.9 * INTERVAL + SIGNAL_REACTION_MS + 1, [LIST]),
      read(trigger - 1_000, [RIGHTS]),
    ]
    expect(boundCondition({ frames: [], requests: edge }, trigger).ok).toBe(
      true
    )
  })

  it("holds an old rights read against the trigger too", () => {
    const old = [
      read(trigger - 1_000, [LIST]),
      read(trigger - 0.9 * INTERVAL, [RIGHTS]),
    ]
    const verdict = boundCondition({ frames: [], requests: old }, trigger)
    expect(verdict.failures.join()).toContain("rights")
  })

  it("holds the oldest view even when a card was read just now", () => {
    const requests = [
      read(trigger - 0.9 * INTERVAL, [LIST]),
      read(trigger - 100, [CARD, RIGHTS]),
    ]
    expect(boundCondition({ frames: [], requests }, trigger).ok).toBe(false)
  })

  it("refuses a log with no rights read or no view read", () => {
    expect(
      boundCondition({ frames: [], requests: [read(T0, [LIST])] }, trigger)
        .failures
    ).toContain("no rights read before the trigger")
    expect(
      boundCondition({ frames: [], requests: [read(T0, [RIGHTS])] }, trigger)
        .failures
    ).toContain("no view read before the trigger")
  })

  it("ignores reads after the trigger", () => {
    const requests = [...fresh, read(trigger + 10, [LIST, RIGHTS])]
    expect(boundCondition({ frames: [], requests }, trigger).ok).toBe(true)
  })

  it("does not let a read after the trigger refresh an old view", () => {
    const requests = [
      read(trigger - 0.9 * INTERVAL, [LIST]),
      read(trigger - 1_000, [RIGHTS]),
      read(trigger + 10, [LIST]),
    ]
    expect(boundCondition({ frames: [], requests }, trigger).ok).toBe(false)
  })

  it("is undetermined after a new connect following the last read", () => {
    const frames = [
      frame(T0 + 15_000, "sent", JSON.stringify({ id: 1, connect: {} }), 2),
    ]
    const verdict = boundCondition({ frames, requests: fresh }, trigger)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join()).toContain("undetermined")
  })

  it("takes the interval from the argument for another core limit", () => {
    expect(
      boundCondition({ frames: [], requests: fresh }, trigger, {
        revalidateIntervalMs: 10_000,
      }).ok
    ).toBe(false)
  })
})
