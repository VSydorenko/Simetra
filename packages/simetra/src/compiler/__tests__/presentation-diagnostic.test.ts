import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { TWO_WAY_ACTIONS } from "simetra/model"
import { catalog, metaFiles, project, uuid } from "./helpers"

// Подання в стадії 1 (спека UI-1 §5.1): невідомий ключ команди — `file.unknown-key` з
// вказівником на сам ключ, а правило схеми — власний код.

const FILE = "catalogs/Party/Party.meta.json"

async function codesOf(presentation: unknown) {
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      [FILE]: catalog("Party", {
        presentation,
        customActions: [{ id: uuid(2), name: "approve" }],
      }),
    })
  )
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.pointer}`)
}

const command = (extra: object) => ({
  id: uuid(1),
  placement: "bar",
  title: { uk: "Дія" },
  action: "approve",
  ...extra,
})

describe("presentation in stage 1", () => {
  it("accepts a command", async () => {
    expect(await codesOf({ commands: [command({})] })).toEqual([])
  })

  it("a command carries no rights of its own", async () => {
    for (const key of ["roles", "allow", "grant"]) {
      expect(
        await codesOf({ commands: [command({ [key]: ["admin"] })] }),
        key
      ).toEqual([`file.unknown-key /presentation/commands/0/${key}`])
    }
  })

  it("an unknown key deep in the list is file.unknown-key", async () => {
    expect(
      await codesOf({
        list: { variants: [{ title: { uk: "В" }, bogus: 1 }] },
      })
    ).toEqual(["file.unknown-key /presentation/list/variants/0/bogus"])
  })

  it("a command with two targets is interfaceCommand.target on the command", async () => {
    expect(
      await codesOf({ commands: [command({ handler: "sendMail" })] })
    ).toEqual(["interfaceCommand.target /presentation/commands/0"])
  })

  it("a two-way standard command without mark is interfaceCommand.mark", async () => {
    expect(
      await codesOf({ commands: [{ standard: [...TWO_WAY_ACTIONS][0] }] })
    ).toEqual(["interfaceCommand.mark /presentation/commands/0/mark"])
  })
})
