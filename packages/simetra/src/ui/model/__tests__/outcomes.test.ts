import { describe, expect, it } from "vitest"
import { consequenceText, errorCodeOf, offersReadRetry } from "simetra/ui/model"

const key = (code: Parameters<typeof consequenceText>[0]["code"]) =>
  consequenceText({ code }).key

describe("таблиця наслідків", () => {
  it.each([
    ["command.forbidden", "outcome.forbidden"],
    ["command.unauthenticated", "outcome.unauthenticated"],
    ["command.unavailable", "outcome.tryAgain"],
    ["command.timeout", "outcome.tryAgain"],
    ["command.busy", "outcome.tryAgain"],
    ["command.retry-exhausted", "outcome.tryAgain"],
    ["command.internal", "outcome.serverFault"],
    ["command.model-mismatch", "outcome.serverFault"],
    ["principal.invalid-key", "outcome.accessKey"],
    ["data.journal-full", "outcome.journalFull"],
    // Помилка викликача — один рядок на категорію.
    ["data.unknown-object", "outcome.appFault"],
    ["data.version-required", "outcome.appFault"],
  ] as const)("%s → %s", (code, expected) => {
    expect(key(code)).toBe(expected)
  })

  it("params — лише code і reason, без решти полів помилки", () => {
    const error = {
      code: "command.rejected" as const,
      reason: "credit-limit",
      path: "title",
      detail: "secret",
    }
    expect(consequenceText(error)).toEqual({
      key: "outcome.rejected",
      params: { code: "command.rejected", reason: "credit-limit" },
    })
    expect(consequenceText({ code: "command.busy" }).params).toStrictEqual({
      code: "command.busy",
    })
  })

  // Код обох випадків сам радить повторити: доля запису мусить його перекрити.
  it.each([
    ["unknown", "outcome.fateUnknown"],
    ["applied", "outcome.fateApplied"],
  ] as const)("fate %s старша за код → %s", (fate, expected) => {
    const code = "command.unavailable" as const
    expect(consequenceText({ code, reason: "r", fate })).toEqual({
      key: expected,
      params: { code, reason: "r" },
    })
  })

  it("fate not_applied і помилка без fate (читання) — текст коду", () => {
    const code = "command.unavailable" as const
    expect(consequenceText({ code, fate: "not_applied" }).key).toBe(
      "outcome.tryAgain"
    )
    expect(consequenceText({ code }).key).toBe("outcome.tryAgain")
  })

  it("tabular-too-large має власний ключ, інша причина — ні", () => {
    const code = "command.invalid" as const
    expect(consequenceText({ code, reason: "tabular-too-large" }).key).toBe(
      "outcome.tabularTooLarge"
    )
    expect(consequenceText({ code, reason: "too-large" }).key).toBe(
      "outcome.invalid"
    )
  })

  it.each(["secret.code", "constructor", "data.foreign", 7, undefined])(
    "незнайоме значення з мережі %s — command.internal",
    (value) => {
      expect(errorCodeOf(value)).toBe("command.internal")
    }
  )

  it("знайомий код лишається собою", () => {
    expect(errorCodeOf("command.forbidden")).toBe("command.forbidden")
    expect(errorCodeOf("data.mutation-erased")).toBe("data.mutation-erased")
  })

  it("код поза таблицею, переданий повз errorCodeOf, не падає", () => {
    const foreign = consequenceText({ code: "constructor" as never })
    expect(foreign.key).toBe("outcome.serverFault")
  })
})

describe("«Повторити читання»", () => {
  const failed = {
    status: "error",
    error: { code: "command.unavailable" },
    isStale: false,
  }

  it("помилка читання сумісного клієнта — так", () => {
    expect(offersReadRetry(failed)).toBe(true)
  })

  it.each([
    ["несумісний клієнт", { ...failed, isStale: true }],
    [
      "tabular-too-large",
      {
        ...failed,
        error: { code: "command.invalid", reason: "tabular-too-large" },
      },
    ],
    ["не помилка", { ...failed, status: "ready" }],
    ["без помилки", { status: "error", isStale: false }],
  ])("%s — ні", (_name, read) => {
    expect(offersReadRetry(read)).toBe(false)
  })
})
