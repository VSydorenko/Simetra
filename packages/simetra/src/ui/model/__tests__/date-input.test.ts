import { describe, expect, it } from "vitest"
import {
  dateInputText,
  dayOfInput,
  readDateInput,
  withDay,
} from "simetra/ui/model"

// Запис дати в полі й читання набраного: одна таблиця на мову.

const uk = { locale: "uk" }
const en = { locale: "en" }
const read = (local: string) => ({ kind: "read", local })
const UNFINISHED = { kind: "unfinished" }
const NONEXISTENT = { kind: "nonexistent" }

describe("readDateInput: день", () => {
  it.each<[string, object, object]>([
    ["25.12.2026", read("2026-12-25"), UNFINISHED],
    ["5.1.2026", read("2026-01-05"), UNFINISHED],
    [" 2026-12-25 ", read("2026-12-25"), read("2026-12-25")],
    ["2026-1-5", read("2026-01-05"), read("2026-01-05")],
    // Лише цифри читаються порядком мови.
    ["25122026", read("2026-12-25"), NONEXISTENT],
    ["20261225", NONEXISTENT, read("2026-12-25")],
    ["31.02.2026", NONEXISTENT, UNFINISHED],
    ["2026-02-31", NONEXISTENT, NONEXISTENT],
    ["25.12", UNFINISHED, UNFINISHED],
    ["25.12.26", UNFINISHED, UNFINISHED],
    ["25.12.202", UNFINISHED, UNFINISHED],
    ["25.12.20266", UNFINISHED, UNFINISHED],
    // Чуже — відмова, а не здогад.
    ["12/25/2026", UNFINISHED, UNFINISHED],
    ["25 грудня", UNFINISHED, UNFINISHED],
    ["2026-12-25 10:00", UNFINISHED, UNFINISHED],
  ])("%j", (text, inUk, inEn) => {
    expect(readDateInput(text, false, uk)).toEqual(inUk)
    expect(readDateInput(text, false, en)).toEqual(inEn)
  })
})

describe("readDateInput: день і час", () => {
  it.each<[string, object]>([
    ["25.12.2026 14:30", read("2026-12-25T14:30")],
    ["25.12.2026 9:05", read("2026-12-25T09:05")],
    ["2026-12-25T14:30", read("2026-12-25T14:30")],
    ["25.12.2026 14:30:00", read("2026-12-25T14:30")],
    ["25.12.2026 14:30:07.120456", read("2026-12-25T14:30:07.120456")],
    // Момент тримає мікросекунди: довшого дробу не обрізаємо мовчки.
    ["25.12.2026 14:30:07.1234567", UNFINISHED],
    ["25.12.2026 1430", read("2026-12-25T14:30")],
    ["251220261430", read("2026-12-25T14:30")],
    ["25122026143015", read("2026-12-25T14:30:15")],
    // Стерли час разом із пропуском і набрали знову.
    ["25.12.20260915", read("2026-12-25T09:15")],
    ["25.12.2026091530", read("2026-12-25T09:15:30")],
    ["5.1.20260915", read("2026-01-05T09:15")],
    ["2026-12-250915", read("2026-12-25T09:15")],
    ["25.12.2026091", UNFINISHED],
    ["25.12.20262515", NONEXISTENT],
    ["25.12.2026", UNFINISHED],
    ["25.12.2026 14", UNFINISHED],
    ["25.12.2026 14:3", UNFINISHED],
    ["25.12.2026 14:30 UTC", UNFINISHED],
    ["25.12.2026 25:00", NONEXISTENT],
    ["25.12.2026 14:60", NONEXISTENT],
    ["31.02.2026 14:30", NONEXISTENT],
  ])("%j", (text, expected) => {
    expect(readDateInput(text, true, uk)).toEqual(expected)
  })
})

it.each<[string, object]>([
  ["25.12.2026", read("2026-12-25")],
  ["25.12.2026 14:30", read("2026-12-25T14:30")],
  ["25.12.2026 14", UNFINISHED],
  ["31.02.2026", NONEXISTENT],
])(
  'readDateInput "optional" %j: день без часу — значення',
  (text, expected) => {
    expect(readDateInput(text, "optional", uk)).toEqual(expected)
  }
)

it.each([
  ["2026-12-25", "25.12.2026", "2026-12-25"],
  ["2026-12-25T14:30:00", "25.12.2026 14:30", "2026-12-25 14:30"],
  ["2026-12-25T14:30:07.120456", "25.12.2026 14:30:07", "2026-12-25 14:30:07"],
  // Набране, що не дата, показується як є.
  ["25.1", "25.1", "25.1"],
])("dateInputText %s; прочитане назад — те саме", (local, inUk, inEn) => {
  expect(dateInputText(local, uk)).toBe(inUk)
  expect(dateInputText(local, en)).toBe(inEn)
})

it.each<[string, string | undefined, string]>([
  ["", undefined, "05.01.2027"],
  ["25.12", undefined, "05.01.2027"],
  ["25.12.2026", "2026-12-25", "05.01.2027"],
  ["25.12.2026 14:30", "2026-12-25", "05.01.2027 14:30"],
  ["25.12.2026 14:3", "2026-12-25", "05.01.2027 14:3"],
  ["251220261430", "2026-12-25", "05.01.2027 14:30"],
  ["25.12.20261430", "2026-12-25", "05.01.2027 14:30"],
  ["25122026143015", "2026-12-25", "05.01.2027 14:30:15"],
])("день календаря в %j: час лишається", (typed, day, picked) => {
  expect(dayOfInput(typed, uk)).toBe(day)
  expect(withDay(typed, "2027-01-05", uk)).toBe(picked)
})

it.each([
  ["2026", en, "2027-01-05"],
  ["0512", uk, "05.01.2027"],
])(
  "самі цифри %j у полі — недописаний день, а не час",
  (typed, locale, day) => {
    expect(withDay(typed, "2027-01-05", locale)).toBe(day)
  }
)
