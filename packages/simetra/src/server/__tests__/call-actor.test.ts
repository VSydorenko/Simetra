import { inCall, currentCall } from "../call-scope"
import { claimsText } from "../transaction"
import type { SessionClaims } from "simetra/model"
import { describe, expect, it } from "vitest"
import { fullSink } from "./diagnostics-support"

// Атрибуція події виклику (І-Ж2-6, Р-Ж2-10): `actor` будується з тексту
// claims, який серіалізатор T3 віддав базі, а не з об'єкта сесії.

const USER = "00000000-0000-4000-8000-0000000000a1"
const OTHER = "00000000-0000-4000-8000-0000000000b2"
const PIN = "00000000-0000-4000-8000-0000000000c3"
const HASH = "a".repeat(64)

async function actorOf(
  work: () => void,
  anonymousClaim: string | null = "is_anonymous"
) {
  const sink = fullSink()
  await inCall(sink, async () => work(), {
    method: "run",
    fate: "write",
    anonymousClaim,
  })
  const records = sink.mock.calls.flatMap(([batch]) => [...batch])
  const call = records.find(({ event }) => event.name === "runtime.call")!.event
  return call.actor
}

describe("actor of runtime.call", () => {
  it.each<[string, SessionClaims, object]>([
    [
      "human",
      { sub: USER, is_anonymous: false },
      { kind: "human", userId: USER },
    ],
    ["system", { sub: USER, system: true }, { kind: "system", userId: USER }],
    [
      "machine",
      { sub: USER, principal_key: HASH },
      { kind: "machine", userId: USER },
    ],
    [
      "agent",
      { sub: USER, act: { sub: "client-1" }, pin: PIN },
      { kind: "agent", userId: USER, agentClient: "client-1", pin: PIN },
    ],
    [
      "anonymous",
      { sub: USER, is_anonymous: true },
      { kind: "anonymous", userId: USER },
    ],
  ])("%s", async (_, session, expected) => {
    expect(await actorOf(() => claimsText(session, "schema"))).toEqual(expected)
  })

  it("the system session names its initiator, a new copy", async () => {
    const initiator = { userId: OTHER, job: "nightly.sync" }
    const actor = await actorOf(() =>
      claimsText({ sub: USER, system: true, initiator }, "service")
    )
    expect(actor).toEqual({ kind: "system", userId: USER, initiator })
    expect(actor?.initiator).not.toBe(initiator)
  })

  it("a sub that is not a UUID (an email) gives actor without userId", async () => {
    expect(
      await actorOf(() => claimsText({ sub: "ann@example.com" }, "schema"))
    ).toEqual({ kind: "human" })
  })

  it("the actor is read from the text sent to the database, not from the session object", async () => {
    const session = {
      sub: OTHER,
      toJSON: () => ({ sub: USER }),
    }
    expect(await actorOf(() => claimsText(session, "schema"))).toEqual({
      kind: "human",
      userId: USER,
    })
  })

  it("a provider without anonymous sessions reads is_anonymous as human", async () => {
    expect(
      await actorOf(
        () => claimsText({ sub: USER, is_anonymous: true }, "schema"),
        null
      )
    ).toEqual({ kind: "human", userId: USER })
  })

  it("concurrent calls with different sub each get their own actor", async () => {
    const sink = fullSink()
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const one = (sub: string, wait: boolean) =>
      inCall(
        sink,
        async () => {
          claimsText({ sub }, "schema")
          if (wait) await gate
          else open()
        },
        { method: "run", fate: "write", anonymousClaim: "is_anonymous" }
      )
    await Promise.all([one(USER, true), one(OTHER, false)])
    const actors = sink.mock.calls
      .flatMap(([batch]) => [...batch])
      .filter(({ event }) => event.name === "runtime.call")
      .map(({ event }) => event.actor?.userId)
    expect(actors.sort()).toEqual([USER, OTHER].sort())
  })

  it("a call that never reached claimsText has no actor", async () => {
    expect(await actorOf(() => undefined)).toBeUndefined()
  })

  it("service claims that fail the schema give no actor and do not change the refusal", async () => {
    const session = { sub: "", system: true as const }
    let text: string | undefined
    expect(
      await actorOf(() => {
        text = claimsText(session, "service")
      })
    ).toBeUndefined()
    expect(text).toBe(JSON.stringify(session))
  })

  it("a refused session records nothing", async () => {
    expect(
      await actorOf(() => {
        try {
          claimsText({ sub: USER, system: true, pin: PIN }, "service")
        } catch {
          // відмова службових claims
        }
      })
    ).toBeUndefined()
  })

  it("noting claims outside a call does nothing", () => {
    expect(() => claimsText({ sub: USER }, "schema")).not.toThrow()
    expect(() => currentCall()).toThrow()
  })
})
