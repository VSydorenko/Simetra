import { describe, expect, it } from "vitest"
import type { AttemptEvent } from "../attempts"
import { DEFAULT_CORE_LIMITS } from "../types"
import type { StampedEvent } from "./oracles"
import { trackPageWaits } from "./page-wait"

/*
 * Самотест правила «сторінка ще летить» (`docs/architecture/client-data.md`
 * «Ціль і вимога»): воно виправдовує вигляд без строку, тож кожна його умова
 * мусить гаснути сама.
 */

const FULL = DEFAULT_CORE_LIMITS.readParallel

/** Сторінка вигляду 1 (спроба 7), чий єдиний запит 0 відповів чи ні. */
function page(options: {
  include: boolean
  inFlight: number
  answered?: boolean
  requests?: readonly number[]
}) {
  const { include, inFlight, answered = true, requests = [0] } = options
  let emit: ((event: AttemptEvent) => void) | undefined
  const waits = trackPageWaits(
    {
      watchAttempts: (listener) => {
        emit = listener
        return () => {}
      },
      versionEpochs: () => ({ discards: 0 }),
    },
    {
      events: requests.map(
        (journal) => ({ attempt: 7, journal }) as unknown as StampedEvent
      ),
    },
    {
      log: requests.map((request) => ({
        request,
        ...(answered ? { response: {} } : {}),
      })) as never,
      rightsLog: [],
      inFlight,
    },
    () => 0,
    () => true
  )
  emit!({
    phase: "started",
    attempt: 7,
    kind: "page",
    target: { kind: "page", object: "Catalog.Task", id: 1 },
    reason: "user",
    site: "P1",
  })
  return waits({ targetId: 1, form: { include: include ? ["org"] : [] } })
}

describe("the model's rule «a page is still in flight»", () => {
  it.each([
    {
      name: "its request is unanswered",
      include: false,
      inFlight: 1,
      answered: false,
      waits: true,
    },
    {
      name: "its request still queues",
      include: false,
      inFlight: FULL,
      requests: [],
      waits: true,
    },
    {
      name: "its targets queue behind full slots (#1345)",
      include: true,
      inFlight: FULL,
      waits: true,
    },
    {
      name: "a slot is free for its targets",
      include: true,
      inFlight: FULL - 1,
      waits: false,
    },
    {
      name: "it has no `include`",
      include: false,
      inFlight: FULL,
      waits: false,
    },
    {
      name: "its targets were read too",
      include: true,
      inFlight: FULL,
      requests: [0, 1],
      waits: false,
    },
  ])("$name: $waits", ({ waits, ...options }) => {
    expect(page(options)).toBe(waits)
  })
})
