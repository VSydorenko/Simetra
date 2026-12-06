// Помічники журналу сторінки (`page-log.ts`) на записаному журналі: кожен
// шлях хибно-зеленого — червоний (кадр після читання, кадр іншого каналу,
// читання до кадру з відповіддю після, старе останнє читання).
import { describe, expect, it } from "vitest"
import { DEFAULT_CORE_LIMITS, MAX_BATCH_MS } from "simetra/data"
import { encodePayload } from "./serialization"
import {
  RIGHTS_REACTION_MS,
  SIGNAL_REACTION_MS,
  boundCondition,
  epochSwitch,
  parseCentrifugoFrame,
  stateFromReadAfterFrame,
  subscriptionReady,
  type LoggedFrame,
  type LoggedRequest,
  type PageLog,
} from "./page-log"

const CHANNEL = "simetra:z:z:o1"
const OTHER = "simetra:z:z:o2"
const USER_CHANNEL = "simetra-user:u1"
const T0 = 1_000_000
const INTERVAL = DEFAULT_CORE_LIMITS.revalidateIntervalMs

/** Відповідь `dataFn` у форматі Start: `{ result: { ok, value: { epoch, items } } }`. */
const response = (epoch: string | null, ok = true, items: unknown[] = []) =>
  JSON.stringify(
    (
      JSON.parse(
        encodePayload({ result: { ok, value: { epoch, items } } })
      ) as { t: { p: { v: unknown[] } } }
    ).t.p.v[0]
  )
const read = (
  sentAt: number,
  items: LoggedRequest["items"],
  text = response(null),
  respondedAt: number | null = sentAt + 50,
  status = 200
): LoggedRequest => ({
  sentAt,
  url: "/_serverFn/x",
  kind: "data",
  items,
  ...(respondedAt === null ? {} : { respondedAt }),
  status,
  text,
})
const EPOCH_A = "a".repeat(64)
const EPOCH_B = "b".repeat(64)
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

  it("refuses a read of another object or a failed read after the reply", () => {
    const other = { type: "query", object: "o9", view: response(null) }
    expect(
      subscriptionReady(
        { frames, requests: [read(T0 + 100, [other, RIGHTS])] },
        CHANNEL
      )
    ).toBe(false)
    expect(
      subscriptionReady(
        {
          frames,
          requests: [read(T0 + 100, [LIST], response(null), T0 + 150, 500)],
        },
        CHANNEL
      )
    ).toBe(false)
    expect(
      subscriptionReady(
        { frames, requests: [read(T0 + 100, [LIST], response(null, false))] },
        CHANNEL
      )
    ).toBe(false)
  })

  it("does not take an undecodable or empty body for a success", () => {
    for (const text of ["", "not json", '{"t":99}']) {
      expect(
        subscriptionReady(
          { frames, requests: [read(T0 + 100, [LIST], text)] },
          CHANNEL
        )
      ).toBe(false)
    }
  })

  it("does not take a refused part for the join wave", () => {
    const refused = response(null, true, [
      { ok: false, error: { code: "x" } },
      { ok: true, value: {} },
    ])
    expect(
      subscriptionReady(
        { frames, requests: [read(T0 + 100, [LIST, RIGHTS], refused)] },
        CHANNEL
      )
    ).toBe(false)
  })

  it("needs a rights read for a rights channel", () => {
    const user = subscribe(T0, 3, USER_CHANNEL)
    expect(
      subscriptionReady(
        { frames: user, requests: [read(T0 + 100, [LIST])] },
        USER_CHANNEL
      )
    ).toBe(false)
    expect(
      subscriptionReady(
        { frames: user, requests: [read(T0 + 100, [LIST, RIGHTS])] },
        USER_CHANNEL
      )
    ).toBe(true)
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
          requests: [read(T0 + 100, [LIST], response(null), null)],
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
    triggerAt: T0,
    withinMs: MAX_BATCH_MS,
    carries: (text: string) => text.includes("NEW"),
  }

  it("accepts a read sent after the frame within the bound", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], response("NEW"))],
      },
      want
    )
    expect(verdict.ok).toBe(true)
  })

  it("refuses a frame that came after the read", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 3_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], response("NEW"))],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses when a read sent before the frame already carried the state", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [
          read(T0 + 500, [LIST], response("NEW")),
          read(T0 + 1_500, [LIST], response("NEW")),
        ],
      },
      want
    )
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringContaining("before the frame"),
    })
  })

  it("refuses a frame later than the reaction bound after the trigger", () => {
    const late = T0 + SIGNAL_REACTION_MS + 1
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(late, CHANNEL)],
        requests: [read(late + 100, [LIST], response("NEW"))],
      },
      want
    )
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringContaining("later than"),
    })
  })

  it("accepts a frame exactly at the reaction bound", () => {
    const edge = T0 + SIGNAL_REACTION_MS
    expect(
      stateFromReadAfterFrame(
        {
          frames: [pub(edge, CHANNEL)],
          requests: [read(edge + 100, [LIST], response("NEW"))],
        },
        want
      ).ok
    ).toBe(true)
  })

  it("refuses a status-200 read with a failed envelope that still carries the state text", () => {
    const failed = response("NEW", false)
    expect(failed).toContain("NEW")
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], failed)],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a read sent just before the trigger and answered after it that carried the state", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [
          read(T0 - 20, [LIST], response("NEW"), T0 + 300),
          read(T0 + 1_500, [LIST], response("NEW")),
        ],
      },
      want
    )
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringContaining("before the frame"),
    })
  })

  it("refuses a frame of another channel", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, OTHER)],
        requests: [read(T0 + 1_500, [LIST], response("NEW"))],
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
        requests: [read(T0 + 900, [LIST], response("NEW"), T0 + 1_400)],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a read sent later than the bound after the frame", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [
          read(T0 + 1_000 + MAX_BATCH_MS + 1, [LIST], response("NEW")),
        ],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("refuses a read whose response lacks the state", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 + 1_000, CHANNEL)],
        requests: [read(T0 + 1_500, [LIST], response("OLD"))],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("ignores a frame before the start of the scenario", () => {
    const verdict = stateFromReadAfterFrame(
      {
        frames: [pub(T0 - 500, CHANNEL)],
        requests: [read(T0 - 400, [LIST], response("NEW"))],
      },
      want
    )
    expect(verdict.ok).toBe(false)
  })

  it("gives rights a longer reaction bound than a row change", () => {
    expect(RIGHTS_REACTION_MS).toBeGreaterThan(MAX_BATCH_MS)
  })
})

describe("boundCondition", () => {
  const trigger = T0 + 20_000
  const fresh = [read(T0 + 10_000, [LIST, RIGHTS]), read(T0 + 12_000, [CARD])]

  it("passes when every last read is young enough", () => {
    expect(boundCondition({ frames: [], requests: fresh }, trigger)).toEqual({
      ok: true,
      failures: [],
      since: T0 + 10_000,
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

  it("is undetermined after a reconnect following the last read", () => {
    const connect = (at: number, socket: number) =>
      frame(at, "sent", JSON.stringify({ id: 1, connect: {} }), socket)
    const frames = [connect(T0 + 1_000, 1), connect(T0 + 15_000, 2)]
    const verdict = boundCondition({ frames, requests: fresh }, trigger)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join()).toContain("undetermined")
  })

  it("does not take the first connect of the page for an epoch switch", () => {
    const frames = [
      frame(T0 + 10_500, "sent", JSON.stringify({ id: 1, connect: {} })),
    ]
    expect(boundCondition({ frames, requests: fresh }, trigger).ok).toBe(true)
  })

  it("is undetermined when the row version epoch changed", () => {
    const requests = [
      read(T0 + 10_000, [LIST, RIGHTS], response(EPOCH_A)),
      read(T0 + 12_000, [LIST], response(EPOCH_B)),
    ]
    const verdict = boundCondition({ frames: [], requests }, trigger)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join()).toContain("epoch")
  })

  it("gives the start of the epoch window: the earliest last read", () => {
    const requests = [
      read(T0 + 10_000, [LIST], response(EPOCH_A)),
      read(T0 + 12_000, [RIGHTS], response(EPOCH_A)),
    ]
    expect(boundCondition({ frames: [], requests }, trigger).since).toBe(
      T0 + 10_000
    )
  })

  it("finds a switch after the trigger only inside [since, until]", () => {
    const connect = (at: number, socket: number) =>
      frame(at, "sent", JSON.stringify({ id: 1, connect: {} }), socket)
    const reconnected = {
      frames: [connect(T0, 1), connect(trigger + 500, 2)],
      requests: [],
    }
    expect(epochSwitch(reconnected, T0 + 10_000, trigger + 1_000)).toContain(
      "reconnect"
    )
    expect(epochSwitch(reconnected, T0 + 10_000, trigger + 100)).toBeUndefined()
    const newEpoch = {
      frames: [],
      requests: [
        read(T0 + 10_000, [LIST], response(EPOCH_A)),
        read(trigger + 300, [LIST], response(EPOCH_B)),
      ],
    }
    expect(epochSwitch(newEpoch, T0 + 10_000, trigger + 1_000)).toContain(
      "epoch"
    )
    expect(epochSwitch(newEpoch, T0 + 10_000, trigger + 100)).toBeUndefined()
  })

  it("passes on reads of one epoch", () => {
    const requests = [
      read(T0 + 10_000, [LIST, RIGHTS], response(EPOCH_A)),
      read(T0 + 12_000, [LIST], response(EPOCH_A)),
    ]
    expect(boundCondition({ frames: [], requests }, trigger).ok).toBe(true)
  })

  it("does not count a failed read as the last read of a view", () => {
    const requests = [
      read(trigger - 0.9 * INTERVAL, [LIST, RIGHTS]),
      read(trigger - 1_000, [LIST, RIGHTS], response(null), trigger - 950, 500),
      read(trigger - 800, [LIST, RIGHTS], response(null, false)),
    ]
    expect(boundCondition({ frames: [], requests }, trigger).ok).toBe(false)
  })

  it("does not count a refused part as the last read of its view", () => {
    const refusedList = response(null, true, [
      { ok: false, error: { code: "x" } },
      { ok: true, value: {} },
    ])
    const requests = [
      read(trigger - 0.9 * INTERVAL, [LIST, RIGHTS]),
      read(trigger - 1_000, [LIST, RIGHTS], refusedList),
    ]
    const verdict = boundCondition({ frames: [], requests }, trigger)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join()).toContain("view")
  })

  it("takes the interval from the argument for another core limit", () => {
    expect(
      boundCondition({ frames: [], requests: fresh }, trigger, {
        revalidateIntervalMs: 10_000,
      }).ok
    ).toBe(false)
  })
})
