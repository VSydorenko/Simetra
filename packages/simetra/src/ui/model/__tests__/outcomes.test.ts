import { describe, expect, it } from "vitest"
import {
  applicationReason,
  consequenceText,
  errorCodeOf,
  offersReadRetry,
} from "simetra/ui/model"

const key = (code: Parameters<typeof consequenceText>[0]["code"]) =>
  consequenceText({ code }).key

describe("причина словами застосунку", () => {
  const both = { uk: "Клієнт закритий", en: "The client is closed" }
  const code = "command.rejected"
  const fate = "not_applied"
  const told = (message?: object) => ({
    code,
    fate,
    problems: [{ code: "client-closed", ...(message && { message }) }],
  })
  it.each<[string, object, string, string | undefined]>([
    ["мовою людини", told(both), "uk", both.uk],
    ["запасною англійською", told(both), "de", both.en],
    ["єдиною мовою", told({ uk: both.uk }), "en", both.uk],
    ["без тексту", told(), "uk", undefined],
    ["без переліку", { code, fate }, "uk", undefined],
    ["доля старша", { ...told(both), fate: "unknown" }, "uk", undefined],
    // `message` помилки рантайму даних — рядок для розробника.
    [
      "помилка рантайму даних",
      Object.assign(new Error("dev"), { code: "data.key-busy", fate }),
      "uk",
      undefined,
    ],
  ])("%s", (_, error, locale, expected) => {
    expect(applicationReason(error as never, { locale })).toBe(expected)
  })
})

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
    ["data.key-busy", "outcome.keyBusy"],
    // Помилка викликача — один рядок на категорію.
    ["data.unknown-object", "outcome.appFault"],
    ["data.version-required", "outcome.appFault"],
  ] as const)("%s → %s", (code, expected) => {
    expect(key(code)).toBe(expected)
  })

  it("бракує права на підлеглий запис, а не на цей", () => {
    const code = "command.forbidden" as const
    expect(consequenceText({ code, reason: "subordinate" }).key).toBe(
      "outcome.subordinateForbidden"
    )
  })

  const about = (name: string) => ({
    code: "command.conflict" as const,
    object: { kind: "Catalog" as const, name },
  })
  const form = { kind: "Catalog", name: "Task" } as const
  it.each([
    ["іншого об'єкта", about("Order"), form, "outcome.relatedConflict"],
    ["свого об'єкта", about("Task"), form, "outcome.conflict"],
    ["без об'єкта", { code: "command.conflict" }, form, "outcome.conflict"],
    ["поза формою", about("Order"), undefined, "outcome.conflict"],
    [
      "іншого об'єкта з невідомою долею",
      { ...about("Order"), fate: "unknown" },
      form,
      "outcome.fateUnknown",
    ],
  ] as const)("конфлікт %s", (_, error, own, expected) => {
    expect(consequenceText(error, own).key).toBe(expected)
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

  it.each([
    ["tabular-too-large", "outcome.tabularTooLarge"],
    ["predefined", "outcome.predefined"],
    ["subordinates-too-many", "outcome.subordinatesTooMany"],
    ["response-too-large", "outcome.dataTooLarge"],
    ["folder.fixed", "outcome.folderFixed"],
    ["folder.parent", "outcome.folderParent"],
    ["folder.lines", "outcome.folderLines"],
    ["folder.attribute", "outcome.folderAttribute"],
    // Завелике значення вводу виправляє людина.
    ["too-large", "outcome.invalid"],
    [undefined, "outcome.invalid"],
  ] as const)("command.invalid з причиною %s → %s", (reason, expected) => {
    expect(consequenceText({ code: "command.invalid", reason }).key).toBe(
      expected
    )
  })

  it.each([
    ["choice.mismatch", "outcome.choiceMismatch"],
    ["fill.required", "outcome.fillIn"],
    ["fill.required-on-post", "outcome.fillIn"],
    ["credit-limit", "outcome.rejected"],
  ] as const)("command.rejected з причиною %s → %s", (reason, expected) => {
    expect(consequenceText({ code: "command.rejected", reason }).key).toBe(
      expected
    )
  })

  it.each([
    ["notNull", "outcome.fillIn"],
    ["unique", "outcome.constraint"],
  ] as const)("command.constraint %s → %s", (kind, expected) => {
    expect(consequenceText({ code: "command.constraint", kind }).key).toBe(
      expected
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

  const refused = (reason: string) => ({
    ...failed,
    error: { code: "command.invalid", reason },
  })

  it.each<[string, Parameters<typeof offersReadRetry>[0]]>([
    ["несумісний клієнт", { ...failed, isStale: true }],
    [
      "значення, якого клієнт не знає",
      { ...failed, error: { code: "command.stale-client" } },
    ],
    ["tabular-too-large", refused("tabular-too-large")],
    ["response-too-large", refused("response-too-large")],
    ["не помилка", { ...failed, status: "ready" }],
    ["без помилки", { status: "error", isStale: false }],
  ])("%s — ні", (_name, read) => {
    expect(offersReadRetry(read)).toBe(false)
  })
})
