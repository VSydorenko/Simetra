import { describe, expect, expectTypeOf, it } from "vitest"
import { matchState } from "../match-state"
import type { CanAnswer } from "../store/rights"
import type {
  FieldMutation,
  MutationStatus,
  RowDisplayState,
  RowMutation,
  RowView,
  WritableAnswer,
} from "../store/types"

/*
 * Повнота — властивість типів (спека §5.7): тест компілюється `tsc`, а
 * невикористаний `@ts-expect-error` валить typecheck. Кожен union має дві
 * перевірки: пропущений обробник і зайвий (літерал і не-літеральний об'єкт).
 * `declare` не дає значенню існувати в рантаймі: виклики лише в `never`-гілці.
 */
declare const rowView: RowView
declare const rowMutation: RowMutation
declare const fieldMutation: FieldMutation
declare const status: MutationStatus
declare const writable: WritableAnswer
declare const can: CanAnswer
declare const display: RowDisplayState
type Refusal = Extract<FieldMutation, { resolve: string }>
declare const refusal: Refusal

const noop = () => 0

function typeChecks(): void {
  // RowView: повний набір і звуження
  matchState(rowView, {
    removed: (r) => expectTypeOf(r.state).toEqualTypeOf<"removed">(),
    hidden: (r) => expectTypeOf(r.state).toEqualTypeOf<"hidden">(),
    conflict: (r) => expectTypeOf(r.mutation.state).toEqualTypeOf<"conflict">(),
    failed: (r) => expectTypeOf(r.mutation.state).toEqualTypeOf<"failed">(),
    unknown: noop,
    pending: noop,
    stale: (r) => expectTypeOf(r.stale).toEqualTypeOf<true>(),
    synced: (r) => expectTypeOf(r.values).not.toBeAny(),
  })
  // @ts-expect-error пропущено synced
  matchState(rowView, {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
  })
  matchState(rowView, {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
    synced: noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    queued: noop,
  })
  const wideRow = {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
    synced: noop,
    queued: noop,
  }
  // @ts-expect-error зайвий обробник у не-літеральному об'єкті
  matchState(rowView, wideRow)

  // RowMutation
  matchState(rowMutation, {
    pending: noop,
    failed: (m) => expectTypeOf(m.error).not.toBeAny(),
    conflict: noop,
    unknown: (m) => expectTypeOf(m.dismiss).toBeFunction(),
  })
  // @ts-expect-error пропущено unknown
  matchState(rowMutation, { pending: noop, failed: noop, conflict: noop })
  matchState(rowMutation, {
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    settled: noop,
  })

  // FieldMutation за state
  matchState(fieldMutation, {
    queued: (m) => expectTypeOf(m.state).toEqualTypeOf<"queued">(),
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
  })
  // @ts-expect-error пропущено conflict
  matchState(fieldMutation, {
    queued: noop,
    pending: noop,
    failed: noop,
    unknown: noop,
  })
  matchState(fieldMutation, {
    queued: noop,
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    settled: noop,
  })

  // FieldMutation за resolve
  matchState(refusal, "resolve", {
    field: (m) => expectTypeOf(m.resolve).toEqualTypeOf<"field">(),
    row: (m) => expectTypeOf(m.resolve).toEqualTypeOf<"row">(),
  })
  // @ts-expect-error пропущено row
  matchState(refusal, "resolve", { field: noop })
  // @ts-expect-error зайвий обробник
  matchState(refusal, "resolve", { field: noop, row: noop, server: noop })
  const wideResolve = { field: noop, row: noop, server: noop }
  // @ts-expect-error зайвий обробник у не-літеральному об'єкті
  matchState(refusal, "resolve", wideResolve)

  // MutationStatus
  matchState(status, {
    queued: noop,
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
    refused: (m) => expectTypeOf(m.state).toEqualTypeOf<"refused">(),
    dropped: (m) => expectTypeOf(m.state).toEqualTypeOf<"dropped">(),
    settled: (m) => expectTypeOf(m.result).not.toBeAny(),
  })
  // @ts-expect-error refused і dropped окремі члени: dropped пропущено
  matchState(status, {
    queued: noop,
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
    refused: noop,
    settled: noop,
  })
  matchState(status, {
    queued: noop,
    pending: noop,
    failed: noop,
    conflict: noop,
    unknown: noop,
    refused: noop,
    dropped: noop,
    settled: noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    acknowledged: noop,
  })

  // Закриті union рядків
  matchState(writable, {
    ok: noop,
    removed: noop,
    hidden: noop,
    "stale-row": noop,
    "stale-field": noop,
    "needs-refresh": noop,
    "stale-client": noop,
    "section-incomplete": noop,
  })
  // @ts-expect-error пропущено section-incomplete
  matchState(writable, {
    ok: noop,
    removed: noop,
    hidden: noop,
    "stale-row": noop,
    "stale-field": noop,
    "needs-refresh": noop,
    "stale-client": noop,
  })
  matchState(writable, {
    ok: noop,
    removed: noop,
    hidden: noop,
    "stale-row": noop,
    "stale-field": noop,
    "needs-refresh": noop,
    "stale-client": noop,
    "section-incomplete": noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    other: noop,
  })

  matchState(can, {
    allowed: (v) => expectTypeOf(v).toEqualTypeOf<"allowed">(),
    denied: noop,
    "awaiting-snapshot": noop,
    "server-decides": noop,
  })
  // @ts-expect-error пропущено server-decides
  matchState(can, { allowed: noop, denied: noop, "awaiting-snapshot": noop })
  matchState(can, {
    allowed: noop,
    denied: noop,
    "awaiting-snapshot": noop,
    "server-decides": noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    true: noop,
  })

  matchState(display, {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
    synced: noop,
  })
  // @ts-expect-error пропущено synced
  matchState(display, {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
  })
  matchState(display, {
    removed: noop,
    hidden: noop,
    conflict: noop,
    failed: noop,
    unknown: noop,
    pending: noop,
    stale: noop,
    synced: noop,
    // @ts-expect-error зайвий обробник; текст помилки називає ключ
    queued: noop,
  })
}
void typeChecks

describe("matchState", () => {
  it("calls the handler of the string with the string", () => {
    const answer = "denied" as CanAnswer
    const result = matchState(answer, {
      allowed: () => "a",
      denied: (v) => `d:${v}`,
      "awaiting-snapshot": () => "w",
      "server-decides": () => "s",
    })
    expect(result).toBe("d:denied")
  })

  it("calls the handler of the state with the member", () => {
    const member = { id: "m1", state: "unknown", error: {}, dismiss: noop }
    const result = matchState(member as unknown as RowMutation, {
      pending: () => "p",
      failed: () => "f",
      conflict: () => "c",
      unknown: (m) => m.id,
    })
    expect(result).toBe("m1")
  })

  it("matches the resolve of a refusal", () => {
    const member = { state: "failed", resolve: "row" } as unknown as Refusal
    expect(
      matchState(member, "resolve", { field: () => "f", row: (m) => m.state })
    ).toBe("failed")
  })
})
