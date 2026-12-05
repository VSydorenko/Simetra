import { describe, expect, it } from "vitest"
import {
  NO_WRITE_FACTS,
  admitWrite,
  type WriteFacts,
} from "../sync/write-admission"
import { WRITE_CONDITIONS, type WriteCondition } from "../sync/vocabulary"

const only = (...on: WriteCondition[]): WriteFacts => ({
  ...NO_WRITE_FACTS,
  ...Object.fromEntries(on.map((c) => [c, true])),
})

describe("write admission table (kernel spec §5.3)", () => {
  it("no condition: start", () => {
    expect(admitWrite(NO_WRITE_FACTS)).toEqual({ answer: "start" })
  })

  it("closed: refuse", () => {
    expect(admitWrite(only("closed"))).toEqual({
      answer: "refuse",
      condition: "closed",
    })
  })

  it("stale-object: refused as a mutation state, failed command.stale-client", () => {
    expect(admitWrite(only("stale-object"))).toEqual({
      answer: "refuse-state",
      condition: "stale-object",
      state: "failed",
      code: "command.stale-client",
    })
  })

  it("journal-full: refuse", () => {
    expect(admitWrite(only("journal-full"))).toEqual({
      answer: "refuse",
      condition: "journal-full",
    })
  })

  it("key-busy: the key queue", () => {
    expect(admitWrite(only("key-busy"))).toEqual({ answer: "queue" })
  })

  it("base-diverged: conflict without a run", () => {
    expect(admitWrite(only("base-diverged"))).toEqual({
      answer: "refuse-state",
      condition: "base-diverged",
      state: "conflict",
    })
  })

  it("section-unconfirmed: deferred with the requirement deadline", () => {
    expect(admitWrite(only("section-unconfirmed"))).toEqual({
      answer: "defer",
      condition: "section-unconfirmed",
    })
  })

  it("the table is closed: every condition of the vocabulary has a cell", () => {
    for (const c of WRITE_CONDITIONS)
      expect(admitWrite(only(c)).answer).not.toBe("start")
    expect(Object.keys(NO_WRITE_FACTS)).toEqual([...WRITE_CONDITIONS])
  })

  it("a closed mutation wins over every other condition", () => {
    expect(admitWrite(only(...WRITE_CONDITIONS))).toEqual({
      answer: "refuse",
      condition: "closed",
    })
  })

  it("a full journal refuses even a key that would queue", () => {
    expect(admitWrite(only("journal-full", "key-busy")).answer).toBe("refuse")
  })

  it("a queued attempt is not judged by the start conditions yet", () => {
    expect(
      admitWrite(only("key-busy", "stale-object", "base-diverged"))
    ).toEqual({ answer: "queue" })
  })

  it("a stale object refuses before the base and the section are looked at", () => {
    expect(
      admitWrite(only("stale-object", "base-diverged", "section-unconfirmed"))
        .answer
    ).toBe("refuse-state")
    expect(
      admitWrite(only("base-diverged", "section-unconfirmed"))
    ).toMatchObject({ condition: "base-diverged" })
  })
})
