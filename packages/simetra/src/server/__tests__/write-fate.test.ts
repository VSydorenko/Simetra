import { CommandFailure } from "simetra/model"
import { describe, expect, it } from "vitest"
import type { TransactionState } from "../call-scope"
import {
  callFate,
  isWriteEnvelope,
  keptFate,
  refusedBeforeCall,
  thrownFate,
} from "../write-fate"

// Модуль долі (спека журналу «Сервер» §5.3, І-880-2): таблиця «сирий стан ×
// ознака коміту запису × клас винятку × клас методу» з літералами.

type Row = [
  TransactionState,
  boolean,
  "declared" | "undeclared",
  "write" | "write-refusal-after-commit",
  string,
]

const TABLE: Row[] = [
  // Без коміту запису й без невідомого `COMMIT` — доказ, що ефекту немає.
  ["none", false, "declared", "write", "not_applied"],
  ["none", false, "undeclared", "write", "not_applied"],
  ["begun", false, "undeclared", "write", "not_applied"],
  ["rolled_back", false, "declared", "write", "not_applied"],
  [
    "rolled_back",
    false,
    "undeclared",
    "write-refusal-after-commit",
    "not_applied",
  ],
  ["committed", false, "undeclared", "write", "not_applied"],
  // Між надсиланням `COMMIT` і тегом та обрив на `COMMIT` — доказу немає.
  ["in-doubt", false, "declared", "write", "unknown"],
  ["in-doubt", true, "undeclared", "write-refusal-after-commit", "unknown"],
  ["unknown", false, "declared", "write-refusal-after-commit", "unknown"],
  ["unknown", true, "undeclared", "write", "unknown"],
  // Після коміту запису — `applied`, крім відмови методу з переліку.
  ["committed", true, "declared", "write", "applied"],
  ["committed", true, "undeclared", "write", "applied"],
  ["committed", true, "declared", "write-refusal-after-commit", "not_applied"],
  ["committed", true, "undeclared", "write-refusal-after-commit", "applied"],
  // Стала ознака: пізніша транзакція з відкатом її не скидає.
  ["rolled_back", true, "declared", "write", "applied"],
  ["rolled_back", true, "undeclared", "write", "applied"],
  [
    "rolled_back",
    true,
    "declared",
    "write-refusal-after-commit",
    "not_applied",
  ],
  ["begun", true, "undeclared", "write-refusal-after-commit", "applied"],
  ["none", true, "undeclared", "write", "applied"],
]

describe("callFate", () => {
  it.each(TABLE)(
    "state %s, write committed %s, %s, %s → %s",
    (raw, writeCommitted, thrown, method, expected) => {
      expect(
        callFate(method, { raw, writeCommitted }, thrown === "declared")
      ).toBe(expected)
    }
  )
})

describe("keptFate", () => {
  it.each([
    [undefined, "not_applied", "not_applied"],
    [undefined, "applied", "applied"],
    [undefined, "unknown", "unknown"],
    ["unknown", "not_applied", "unknown"],
    ["unknown", "applied", "unknown"],
    ["applied", "applied", "applied"],
    ["applied", "not_applied", "unknown"],
    ["not_applied", "applied", "unknown"],
    ["not_applied", "not_applied", "not_applied"],
    ["not_applied", "unknown", "unknown"],
  ] as const)("existing %s, computed %s → %s", (existing, computed, kept) => {
    expect(keptFate(existing, computed)).toBe(kept)
  })
})

describe("a refusal before the method was called", () => {
  it("a write envelope carries not_applied, a read none", () => {
    const error = { code: "command.unauthenticated" } as const
    expect(refusedBeforeCall({ request: { type: "run" } }, error)).toEqual({
      code: "command.unauthenticated",
      fate: "not_applied",
    })
    expect(refusedBeforeCall({ request: { type: "read" } }, error)).toEqual({
      code: "command.unauthenticated",
    })
  })

  it("an envelope that cannot be read is not a write and never throws", () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    for (const raw of [null, undefined, "run", { request: null }, proxy]) {
      expect(isWriteEnvelope(raw)).toBe(false)
    }
    expect(
      isWriteEnvelope({
        get request() {
          throw new Error("getter")
        },
      })
    ).toBe(false)
  })
})

describe("thrownFate", () => {
  const revokedProxy = () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    return proxy
  }
  const failing = (fate: unknown) =>
    new CommandFailure({ code: "command.busy", fate } as never)
  it.each<[string, string, () => unknown]>([
    ["fate applied", "applied", () => failing("applied")],
    ["fate not_applied", "not_applied", () => failing("not_applied")],
    ["fate unknown", "unknown", () => failing("unknown")],
    ["no fate", "unknown", () => new CommandFailure({ code: "command.busy" })],
    ["a fate outside WRITE_FATES", "unknown", () => failing("maybe")],
    ["an Error", "unknown", () => new Error("x")],
    ["a revoked Proxy", "unknown", revokedProxy],
    [
      "a fate getter that throws",
      "unknown",
      () =>
        new CommandFailure(
          Object.defineProperty({ code: "command.busy" }, "fate", {
            get() {
              throw new Error("getter")
            },
          }) as never
        ),
    ],
  ])("%s gives %s", (_, expected, make) => {
    expect(thrownFate(make())).toBe(expected)
  })
})
