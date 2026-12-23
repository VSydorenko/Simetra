import { describe, expect, it } from "vitest"
import { z } from "zod"
import { metadataRefSchema } from "../../schemas/metadata-ref"
import { readQuerySchema, registerSourceSchema } from "../read"

// Значення форми агент дізнається лише зі схеми входу: опис інструмента її не
// переказує. Перелік гілок — зі схеми, тож нова гілка без пояснення червонить
// тест сама.
const listed = JSON.stringify(z.toJSONSchema(readQuerySchema))
const branches = [
  ...readQuerySchema.out.options.map((form) => ({
    name: `form { ${Object.keys(form.shape).join(", ")} }`,
    description: form.description,
  })),
  ...registerSourceSchema(metadataRefSchema).out.options.map((source, i) => ({
    name: `register source ${i}`,
    description: source.description,
  })),
]

describe("descriptions of the read query", () => {
  it("judges the forms and the sources of the schema, not an empty list", () => {
    const names = branches.map((b) => b.name)
    expect(names.some((name) => name.startsWith("form"))).toBe(true)
    expect(names.some((name) => name.startsWith("register source"))).toBe(true)
  })

  it.each(branches)(
    "the input schema of a tool explains the $name",
    ({ description }) => {
      expect(description).toBeTruthy()
      expect(listed).toContain(JSON.stringify(description))
    }
  )

  it("every branch has its own description", () => {
    expect(new Set(branches.map((b) => b.description)).size).toBe(
      branches.length
    )
  })

  it("the register source is one definition, not a copy per form", () => {
    const { $defs } = z.toJSONSchema(readQuerySchema)
    expect(Object.keys($defs ?? {})).toContain("RegisterSource")
    expect(listed.split('"balanceAndTurnovers"')).toHaveLength(2)
  })
})
