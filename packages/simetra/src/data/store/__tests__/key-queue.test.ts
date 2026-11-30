import { describe, expect, it } from "vitest"
import {
  createKeyQueue,
  flightInvalidated,
  flightSettled,
  isKeyQueued,
  keysQueued,
  keysTaken,
  queuedKeyCount,
} from "../sync/key-queue"

describe("key queue transitions (Р-SK3-9)", () => {
  it("queues keys without repeats, in order of arrival", () => {
    const q = keysQueued(keysQueued(createKeyQueue(), ["a", "b"]), ["b", "c"])
    expect(q.pending).toEqual(["a", "b", "c"])
  })

  it("a flight takes all pending keys; an empty queue stays as it is", () => {
    const empty = createKeyQueue()
    expect(keysTaken(empty)).toBe(empty)
    const taken = keysTaken(keysQueued(empty, ["a", "b"]))
    expect(taken.pending).toEqual([])
    expect(taken.flying).toEqual(["a", "b"])
  })

  it("settling frees the slot and keeps the generation", () => {
    const q = flightInvalidated(keysTaken(keysQueued(createKeyQueue(), ["a"])))
    const settled = flightSettled(q)
    expect(settled.flying).toBeUndefined()
    expect(settled.gen).toBe(1)
    expect(settled.pending).toEqual(["a"])
  })

  it("invalidation bumps the generation and returns flying keys to pending", () => {
    const flying = keysTaken(keysQueued(createKeyQueue(), ["a", "b"]))
    const q = flightInvalidated(keysQueued(flying, ["c", "a"]))
    expect(q.gen).toBe(1)
    expect(q.pending).toEqual(["c", "a", "b"])
    expect(q.flying).toEqual(["a", "b"])
  })

  it("membership and size cover pending and flying", () => {
    const q = keysQueued(keysTaken(keysQueued(createKeyQueue(), ["a"])), ["b"])
    expect(isKeyQueued(q, "a")).toBe(true)
    expect(isKeyQueued(q, "b")).toBe(true)
    expect(isKeyQueued(q, "z")).toBe(false)
    expect(isKeyQueued(undefined, "a")).toBe(false)
    expect(queuedKeyCount(q)).toBe(2)
    expect(queuedKeyCount(undefined)).toBe(0)
  })

  it("values are frozen: only a transition changes a record", () => {
    const q = keysQueued(createKeyQueue(), ["a"])
    expect(Object.isFrozen(q)).toBe(true)
    expect(() => (q.pending as string[]).push("x")).toThrow(TypeError)
  })
})
