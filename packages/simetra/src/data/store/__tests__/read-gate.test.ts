import { describe, expect, it } from "vitest"
import type { MetadataRef } from "simetra/model"
import { coreInternals } from "../core"
import type { CorePart, StoreSource } from "../source"
import { isPermit, issueTestFlight, type Flight } from "../sync/flight"
import { TEST_SITE, type ReadCause, type ReadTarget } from "../sync/vocabulary"
import { TASK, key, seed, settle, setup } from "./core-support"

/*
 * Читання без польоту шлюзу цієї сесії на дріт не йде (інваріант 1
 * §6 спеки ядра): літерал з тими самими полями, політ іншої сесії й політ
 * тестового входу відмовляються до будь-якого запиту.
 */

const TASK_REF: MetadataRef = { kind: "Catalog", name: "Task" }
const cause: ReadCause = { reason: "user" }
const target: ReadTarget = { kind: "keys", object: TASK }
const parts: readonly CorePart[] = [
  { type: "query", query: { object: TASK_REF, id: key(1) } },
]

/** Політ шлюзу відкритої сесії: дозвіл одразу видає його. */
function flightOf(source: StoreSource): Flight {
  const admitted = source.admit(cause, target, "R7")
  if (!isPermit(admitted)) throw new Error("an open session refused a read")
  return admitted.flight({})
}

function armed() {
  const h = setup()
  seed(h.fake, 1, 1)
  return { ...h, source: coreInternals(h.core).source }
}

describe("read of the core takes only a flight of its own gate", () => {
  it("reads with a flight the gate issued (control)", async () => {
    const h = armed()
    await h.source.read(parts, flightOf(h.source))
    expect(h.fake.log).toHaveLength(1)
  })

  const GATE = /without a flight of the gate/

  it("rejects a literal with the same reason, target and code, and sends nothing", async () => {
    const h = armed()
    // Літерал зі справжніми полями: бренд і запис шлюзу — те, чого в нього немає.
    const forged = { ...cause, target, site: "R7" } as Flight
    await expect(h.source.read(parts, forged)).rejects.toThrow(GATE)
    await settle()
    expect(h.fake.log).toHaveLength(0)
  })

  it("rejects a flight of another session", async () => {
    const h = armed()
    const other = armed()
    const foreign = flightOf(other.source)
    await expect(h.source.read(parts, foreign)).rejects.toThrow(GATE)
    await settle()
    expect(h.fake.log).toHaveLength(0)
    expect(other.fake.log).toHaveLength(0)
  })

  it("rejects a flight of the test entry", async () => {
    const h = armed()
    const testing = issueTestFlight(cause, target, TEST_SITE, {})
    await expect(h.source.read(parts, testing)).rejects.toThrow(GATE)
    await settle()
    expect(h.fake.log).toHaveLength(0)
  })
})
