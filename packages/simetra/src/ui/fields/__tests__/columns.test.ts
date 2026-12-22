import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { cardFields, headerColumns } from "../columns"

const names = (columns: readonly { name: string }[]) =>
  columns.map((c) => c.name)

// Типовий запис: `org` — колонка скоупу, `subject` — пара, `notes` — лінивий.
describe("headerColumns / cardFields", () => {
  it("список без лінивих і без колонки скоупу, картка — з лінивими, в порядку каталогу", () => {
    const entry = catalogEntry()
    expect(names(headerColumns(entry))).toEqual(["title", "status", "subject"])
    expect(names(cardFields(entry))).toEqual([
      "title",
      "status",
      "subject",
      "notes",
    ])
  })

  it("заголовок колонки — логічне ім'я", () => {
    expect(headerColumns(catalogEntry())[0]).toMatchObject({
      name: "title",
      title: "title",
    })
  })

  // Службовість — факт каталогу: своєї ознаки (скоуп, `copy`) T5 не виводить.
  it("реквізит службовий лише за позначкою каталогу", () => {
    const { attributes } = catalogEntry()
    const unmarked = catalogEntry({
      attributes: attributes.map((a) => {
        const copy = { ...a }
        delete copy.service
        return copy
      }),
    })
    expect(names(headerColumns(unmarked))).toContain("org")
    expect(names(cardFields(unmarked))).toContain("org")
  })

  it("копії колонки прав немає ні в списку, ні в картці", () => {
    const entry = catalogEntry({
      attributes: [
        ...catalogEntry().attributes,
        catalogEntryAttribute({
          name: "project_owner_id",
          column: "project_owner_id",
          type: "Raw",
          insert: false,
          update: false,
          copy: true,
          service: true,
        }),
      ],
    })
    expect(names(headerColumns(entry))).toEqual(["title", "status", "subject"])
    expect(names(cardFields(entry))).toEqual([
      "title",
      "status",
      "subject",
      "notes",
    ])
  })

  it("ТЧ: ті самі правила, що й у шапки", () => {
    const section = catalogEntrySection()
    const [qty, comment] = section.attributes
    const copy = catalogEntryAttribute({
      name: "owner_id",
      column: "owner_id",
      copy: true,
      service: true,
    })
    expect(
      names(cardFields({ ...section, attributes: [qty!, copy, comment!] }))
    ).toEqual(["qty", "comment"])
  })

  it("службові колонки: ключ, версія й мітка пари не потрапляють", () => {
    const entry = catalogEntry({
      attributes: [
        ...catalogEntry().attributes,
        catalogEntryAttribute({ name: "key", column: "id" }),
        catalogEntryAttribute({ name: "ver", column: "version" }),
        catalogEntryAttribute({ name: "mark", column: "subject_type" }),
      ],
    })
    expect(names(headerColumns(entry))).toEqual(["title", "status", "subject"])
    expect(names(cardFields(entry))).toEqual([
      "title",
      "status",
      "subject",
      "notes",
    ])
  })
})
