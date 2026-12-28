import type { CommandError } from "simetra/model"
import { refusalPlaces, refusalReasons } from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import { PRICES } from "./record-form.support"
import {
  catalogEntry,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"

// Де людина прочитає причину відмови. `title` — і поле, і ТЧ.
const entry = catalogEntry({
  tabularSections: [
    catalogEntrySection(),
    catalogEntrySection({ name: "title" }),
  ],
})
const at = (path: string, more: object = {}) =>
  ({
    code: "command.invalid",
    path,
    pathKind: "attribute",
    ...more,
  }) as CommandError
const rule = (attributes: string[]) =>
  ({ code: "command.constraint", kind: "unique", attributes }) as CommandError
/** Відмова застосунку чи платформи з причинами на місцях `paths`. */
const rejected = (paths: (string | undefined)[], more: object = {}) =>
  ({
    code: "command.rejected",
    problems: paths.map((path) => ({
      code: "fill.required",
      ...(path === undefined ? {} : { path }),
    })),
    ...more,
  }) as CommandError
const own = { object: { kind: "Catalog", name: "Task" } }

it.each<[string, CommandError, object[]]>([
  ["поле", at("notes"), [{ field: "notes" }]],
  ["поле свого об'єкта", at("notes", own), [{ field: "notes" }]],
  [
    "чужий об'єкт з однойменним полем",
    at("notes", { object: { kind: "Catalog", name: "Other" } }),
    [],
  ],
  ["ТЧ цілою", at("lines"), [{ section: "lines" }]],
  [
    "клітинка рядка",
    at("lines.2.qty"),
    [{ section: "lines", line: 2, field: "qty" }],
  ],
  ["реквізит ТЧ", at("lines.qty"), [{ section: "lines", field: "qty" }]],
  [
    "причина про рядок",
    rejected(["lines.0.qty"]),
    [{ section: "lines", line: 0, field: "qty" }],
  ],
  [
    "кілька причин, одна без місця",
    rejected(["notes", undefined, "lines.1.qty", "lines"]),
    [
      { field: "notes" },
      { section: "lines", line: 1, field: "qty" },
      { section: "lines" },
    ],
  ],
  [
    "причина чужого об'єкта",
    rejected(["notes"], { object: { kind: "Catalog", name: "Other" } }),
    [],
  ],
  // Другого шляху показу немає: місце цієї відмови — лише в переліку.
  ["верхній шлях", at("notes", { code: "command.rejected" }), []],
  ["спільне ім'я, голий шлях", at("title"), [{ field: "title" }]],
  [
    "спільне ім'я, велика ТЧ",
    at("title", { reason: "tabular-too-large" }),
    [{ section: "title" }],
  ],
  [
    "структурний шлях рядка",
    at("lines.1.extra", { pathKind: "structural" }),
    [{ section: "lines", line: 1 }],
  ],
  ["голова конверта", at("lines", { pathKind: "structural" }), []],
  ["правило одного реквізиту", rule(["notes"]), [{ field: "notes" }]],
  [
    "правило кількох реквізитів",
    rule(["notes", "status"]),
    [{ field: "notes" }, { field: "status" }],
  ],
  ["без місця", { code: "command.busy" }, []],
])("%s", (_, failure, places) => {
  expect(refusalPlaces(failure, entry)).toEqual(places)
})

const REGISTER = { object: { kind: "InformationRegister", name: "Rates" } }
const inRecord = (path: string, more: object = {}) =>
  at(path, { pathKind: "record", ...REGISTER, ...more })

// Запис регістра: поле форми — і ключ (період, носій скоупу), і поля.
it.each<[string, CommandError, object[]]>([
  ["вимір ключа", inRecord("filter.goods"), [{ field: "goods" }]],
  ["період ключа", inRecord("filter.period"), [{ field: "period" }]],
  ["носій скоупу", inRecord("filter.org"), [{ field: "org" }]],
  ["поле запису", inRecord("records.0.price"), [{ field: "price" }]],
  ["елемент масиву", inRecord("records.0.note.2"), [{ field: "note" }]],
  ["невідоме поле", inRecord("records.0.other"), []],
  ["запис цілком", inRecord("records.0"), []],
  ["відбір цілком", inRecord("filter"), []],
  [
    "відбір цілком, шлях конверта",
    inRecord("filter", { pathKind: "structural" }),
    [],
  ],
  ["причина", rejected(["price"], REGISTER), [{ field: "price" }]],
  ["бачене", inRecord("expected.0.price"), []],
  ["шлях іншого виду", inRecord("filter.goods", { pathKind: "attribute" }), []],
  [
    "інший регістр з однойменним полем",
    inRecord("filter.goods", {
      object: { kind: "InformationRegister", name: "Other" },
    }),
    [],
  ],
  [
    "правило кількох реквізитів",
    { ...rule(["price", "note"]), ...REGISTER } as CommandError,
    [{ field: "price" }, { field: "note" }],
  ],
  ["без місця", { code: "command.busy" }, []],
])("запис регістра: %s", (_, failure, places) => {
  expect(refusalPlaces(failure, PRICES)).toEqual(places)
})

it("шлях запису регістра не стає місцем форми об'єкта", () => {
  expect(
    refusalPlaces(at("filter.notes", { pathKind: "record" }), entry)
  ).toEqual([])
})

describe("причини відмови поодинці", () => {
  const problems = [
    { code: "fill.required", path: "notes" },
    { code: "client-closed", message: { uk: "Закрито" } },
  ]
  const many = {
    code: "command.rejected",
    reason: "fill.required",
    fate: "not_applied",
    problems,
  } as const

  it("кожна — відмова зі своїм кодом і однією причиною", () => {
    expect(refusalReasons(many)).toEqual(
      problems.map((problem) => ({
        ...many,
        reason: problem.code,
        problems: [problem],
      }))
    )
  })

  it("«обов'язкове» платформи зникає лише там, де своїми словами каже застосунок", () => {
    const message = { uk: "Вкажіть договір" }
    const given = [
      { code: "fill.required", path: "notes" },
      { code: "fill.required-on-post", path: "notes" },
      { code: "contract", path: "notes", message },
      // Інша причина платформи чи застосунку без слів — не «обов'язкове».
      { code: "choice.mismatch", path: "notes" },
      { code: "silent", path: "title" },
      { code: "fill.required", path: "title" },
      { code: "fill.required" },
      { code: "whole", message },
    ]
    const told = (list: typeof given) =>
      refusalReasons({ ...many, problems: list }).map((one) => one.problems)
    expect(told(given)).toEqual(given.slice(2).map((problem) => [problem]))
    // Лишилась одна — але вже без тієї, якої не показано.
    expect(told(given.slice(1, 3))).toEqual([[given[2]]])
  })

  it.each<[string, { code: string; fate?: "unknown" }]>([
    ["одна причина", { ...many, problems: [problems[0]] } as never],
    ["без переліку", { code: "command.busy" }],
    ["доля старша за причини", { ...many, fate: "unknown" }],
  ])("%s: сама відмова", (_, refusal) => {
    const [only, ...rest] = refusalReasons(refusal)
    expect(only).toBe(refusal)
    expect(rest).toEqual([])
  })
})
