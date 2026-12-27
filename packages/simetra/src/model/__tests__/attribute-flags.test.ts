import { describe, expect, it } from "vitest"
import {
  catalogSchema,
  customTableSchema,
  documentSchema,
  informationRegisterSchema,
  tabularSectionSchema,
} from "../schemas"

const flags = { offerToUser: false, filledByCode: true }
const attr = (extra: object = {}) => ({ name: "title", type: "Text", ...extra })

describe("presentation flags of an attribute", () => {
  it("are accepted on the header attributes of a catalog and a document", () => {
    const c = catalogSchema.parse({
      kind: "Catalog",
      name: "Item",
      attributes: [attr(flags)],
    })
    expect(c.attributes[0]).toMatchObject(flags)
    const d = documentSchema.parse({
      kind: "Document",
      name: "Doc",
      attributes: [attr(flags)],
    })
    expect(d.attributes[0]).toMatchObject(flags)
  })

  // Подання прийнята таблиця не має (спека UI-1 §5.1), тож і ознак подання теж.
  it("are rejected on a column of a custom table", () => {
    for (const flag of Object.keys(flags)) {
      expect(
        customTableSchema.safeParse({
          kind: "CustomTable",
          name: "T",
          columns: [attr({ [flag]: flags[flag as keyof typeof flags] })],
        }).success,
        flag
      ).toBe(false)
    }
    expect(
      customTableSchema.safeParse({
        kind: "CustomTable",
        name: "T",
        columns: [attr()],
      }).success
    ).toBe(true)
  })

  it("are not added to an attribute that omits them", () => {
    const c = catalogSchema.parse({
      kind: "Catalog",
      name: "Item",
      attributes: [attr()],
    })
    expect("offerToUser" in c.attributes[0]!).toBe(false)
    expect("filledByCode" in c.attributes[0]!).toBe(false)
  })

  it("must be booleans", () => {
    expect(
      catalogSchema.safeParse({
        kind: "Catalog",
        name: "Item",
        attributes: [attr({ offerToUser: "no" })],
      }).success
    ).toBe(false)
  })

  // Подання пропонує лише реквізити шапки, а заповнювати кодом можна й рядок.
  it("on an attribute of a tabular section: filledByCode only", () => {
    const section = (extra: object) =>
      tabularSectionSchema.safeParse({
        name: "lines",
        attributes: [attr(extra)],
      })
    expect(section({ filledByCode: true }).data?.attributes[0]).toMatchObject({
      filledByCode: true,
    })
    expect(section({ offerToUser: false }).success).toBe(false)
    expect("filledByCode" in section({}).data!.attributes[0]!).toBe(false)
  })

  it("are rejected on an attribute of a register", () => {
    const register = (attributes: unknown[]) =>
      informationRegisterSchema.safeParse({
        kind: "InformationRegister",
        name: "Reg",
        periodicity: "NonPeriodic",
        attributes,
      })
    expect(register([attr()]).success).toBe(true)
    for (const flag of Object.keys(flags)) {
      expect(
        register([attr({ [flag]: flags[flag as keyof typeof flags] })]).success,
        flag
      ).toBe(false)
    }
  })
})
