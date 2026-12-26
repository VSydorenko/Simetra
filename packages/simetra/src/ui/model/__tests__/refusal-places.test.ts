import type { CommandError } from "simetra/model"
import { refusalPlaces } from "simetra/ui/model"
import { expect, it } from "vitest"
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
    "відмова застосунку про рядок",
    at("lines.0.qty", { code: "command.rejected" }),
    [{ section: "lines", line: 0, field: "qty" }],
  ],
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
