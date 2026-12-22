import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, type CompiledModel } from "simetra/compiler"
import type { RuntimeCatalog } from "simetra/model"
// Внутрішні шви компілятора: з `simetra/compiler` навмисно не експортуються.
import { objectCommands, standardCommands } from "../interface/commands"
import {
  INVITATIONS,
  PROJECT_FILE,
  REGION_FILE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { expectClean, uuid } from "./helpers"

interface Compiled {
  model: CompiledModel
  runtime: RuntimeCatalog
}

const of = (model: CompiledModel): Compiled => ({
  model,
  runtime: buildRuntimeCatalog(model),
})
const entryOf = ({ runtime }: Compiled, name: string) =>
  runtime.objects.find((o) => o.name === name)!
const objectOf = ({ model }: Compiled, name: string) =>
  model.objects.find((o) => o.name === name)!
const commandsOf = (domain: Compiled, name: string) =>
  objectCommands(
    objectOf(domain, name),
    entryOf(domain, name),
    domain.model.references
  )

/** Id стандартної команди без префікса власника — для коротких літералів. */
const short = (commands: readonly { id: string }[], ownerId: string) =>
  commands.map((c) => c.id.replace(`${ownerId}#command:`, ""))

const APPROVE = uuid(9901)
const ARCHIVE = uuid(9902)
const APPROVE_COMMAND = uuid(9903)
const PRINT_COMMAND = uuid(9904)
const CHECK_COMMAND = uuid(9905)
const REGION_ID = uuid(6040)
const BAR = { en: "Bar" }

/** Команди інтерфейсу всіх трьох форм на одному довіднику. */
const DECLARED = [
  { standard: "update", placement: "row" },
  {
    standard: "create",
    title: { en: "New region" },
    icon: "plus",
    shortcut: "Ctrl+N",
    confirm: { en: "Sure?" },
  },
  {
    standard: "markDeletion",
    mark: false,
    removed: { reason: { en: "Never restored" } },
  },
  {
    id: APPROVE_COMMAND,
    action: "approve",
    placement: "bar",
    title: BAR,
  },
  {
    id: PRINT_COMMAND,
    handler: "print",
    requires: "archive",
    writes: true,
    placement: "menu",
    title: BAR,
  },
  {
    id: CHECK_COMMAND,
    handler: "print",
    requires: "read",
    placement: "bulk",
    title: BAR,
  },
]

// Домен без проведення: `Task` — документ без рухів, а декларації лежать на
// довіднику `Region`.
const declarationFiles = () =>
  policyDomain(
    {
      [PROJECT_FILE]: {
        database: { provider: "postgres" },
        interface: { handlers: ["print"] },
      },
      [REGION_FILE]: {
        customActions: [
          { id: APPROVE, name: "approve" },
          { id: ARCHIVE, name: "archive" },
        ],
        presentation: { commands: DECLARED },
      },
    },
    writeRoles(),
    commandCoreLayer()
  )

let posting: Compiled
let plain: Compiled
beforeAll(async () => {
  const withMovements = await compileRights(
    policyDomain(
      { [PROJECT_FILE]: { database: { provider: "postgres" } } },
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      postingK3Layer(),
      INVITATIONS
    )
  )
  // Фікстура проведення має вид скоупу без читача прав.
  expectClean(withMovements, { allow: ["rights.scope-kind-unread"] })
  posting = of(withMovements.model!)
  const withoutMovements = await compileRights(declarationFiles())
  expectClean(withoutMovements)
  plain = of(withoutMovements.model!)
})

const MARKS = ["markDeletion:mark", "markDeletion:unmark"]
const PLAIN = ["create", "update", ...MARKS]

describe("standardCommands", () => {
  it.each<[string, "posting" | "plain", string, string[]]>([
    ["a catalog", "posting", "Region", PLAIN],
    [
      "a document with movements",
      "posting",
      "TaskReport",
      [...PLAIN, "post", "unpost"],
    ],
    [
      "a document without movements",
      "plain",
      "Task",
      [...PLAIN, "post", "unpost"],
    ],
    ["a rights catalog", "posting", "OrgRoles", PLAIN],
    ["Users", "posting", "Users", ["update"]],
    [
      "a catalog with invitations",
      "posting",
      "OrgMember",
      [...PLAIN, "delete"],
    ],
  ])("%s", (_case, domain, name, expected) => {
    const entry = entryOf({ posting, plain }[domain], name)
    expect(short(standardCommands(entry), entry.id)).toEqual(expected)
  })

  it("carries the operation, the direction and the right of the fact", () => {
    const entry = entryOf(posting, "OrgRoles")
    const id = (word: string) => `${entry.id}#command:${word}`
    const right = "administerRights"
    expect(standardCommands(entry)).toStrictEqual([
      { id: id("create"), operation: "create", right },
      { id: id("update"), operation: "update", right },
      {
        id: id("markDeletion:mark"),
        operation: "markDeletion",
        mark: true,
        right,
      },
      {
        id: id("markDeletion:unmark"),
        operation: "markDeletion",
        mark: false,
        right,
      },
    ])
  })

  // Проведення — факт виду: документ без рухів теж проводиться
  // (`docs/architecture/posting.md`), тож факти, а з ними й команди, ті самі.
  it("the document without movements declares none", () => {
    expect(objectOf(plain, "Task").data).toMatchObject({
      registerMovements: [],
    })
  })

  it("gives no command for issueInvitation", () => {
    const entry = entryOf(posting, "OrgMember")
    expect(entry.operations?.issueInvitation).toBeDefined()
    expect(standardCommands(entry).map((c) => c.operation)).not.toContain(
      "issueInvitation"
    )
  })

  it("has no commands without operation facts", () => {
    expect(standardCommands({ id: uuid(1) })).toEqual([])
  })
})

describe("objectCommands", () => {
  const std = (word: string) => `${REGION_ID}#command:${word}`

  it("applies standard declarations and appends the declared commands", () => {
    expect(commandsOf(plain, "Region")).toStrictEqual([
      {
        id: std("create"),
        operation: "create",
        right: "create",
        title: { en: "New region" },
        icon: "plus",
        shortcut: "Ctrl+N",
        confirm: { en: "Sure?" },
      },
      {
        id: std("update"),
        operation: "update",
        right: "update",
        placement: "row",
      },
      {
        id: std("markDeletion:mark"),
        operation: "markDeletion",
        mark: true,
        right: "markDeletion",
      },
      {
        id: std("markDeletion:unmark"),
        operation: "markDeletion",
        mark: false,
        right: "markDeletion",
        removed: true,
      },
      {
        id: APPROVE_COMMAND,
        action: APPROVE,
        placement: "bar",
        title: BAR,
      },
      {
        id: PRINT_COMMAND,
        handler: "print",
        requires: ARCHIVE,
        writes: true,
        placement: "menu",
        title: BAR,
      },
      {
        id: CHECK_COMMAND,
        handler: "print",
        requires: "read",
        placement: "bulk",
        title: BAR,
      },
    ])
  })

  // Такі декларації відмовлятиме перевірка (UI-2), тож тут вони не з файлів, а
  // з підміненого `data` чистої моделі.
  it.each<[string, Record<string, unknown>[], (string | undefined)[]]>([
    [
      "a command the object lacks",
      [
        { standard: "delete", placement: "bar" },
        { standard: "post", removed: { reason: BAR } },
        { standard: "read", placement: "bar" },
      ],
      [undefined, undefined, undefined, undefined],
    ],
    [
      "a second declaration of a command",
      [
        { standard: "update", placement: "row" },
        { standard: "update", removed: { reason: BAR } },
      ],
      [undefined, "row", undefined, undefined],
    ],
  ])("ignores %s", (_case, commands, placements) => {
    const object = objectOf(plain, "Region")
    const entry = entryOf(plain, "Region")
    const list = objectCommands(
      { id: object.id, data: { presentation: { commands } } },
      entry,
      []
    )
    expect(short(list, REGION_ID)).toEqual(PLAIN)
    expect(list.filter((c) => "removed" in c)).toEqual([])
    expect(
      list.map((c) => ("placement" in c ? c.placement : undefined))
    ).toEqual(placements)
  })

  it("drops requires that names no action", () => {
    const object = objectOf(plain, "Region")
    const commands = [{ id: PRINT_COMMAND, handler: "print", requires: "nope" }]
    expect(
      objectCommands(
        { id: object.id, data: { presentation: { commands } } },
        undefined,
        []
      )
    ).toStrictEqual([{ id: PRINT_COMMAND, handler: "print" }])
  })

  it("has no standard commands without a runtime entry", () => {
    expect(
      short(
        objectCommands(
          objectOf(plain, "Region"),
          undefined,
          plain.model.references
        ),
        REGION_ID
      )
    ).toEqual([APPROVE_COMMAND, PRINT_COMMAND, CHECK_COMMAND])
  })

  it("keeps the ids between two compiles of the same files", async () => {
    const files = declarationFiles()
    const ids = async () => {
      const result = await compileRights(files)
      return commandsOf(of(result.model!), "Region").map((c) => c.id)
    }
    const first = await ids()
    expect(first).toHaveLength(PLAIN.length + 3)
    expect(await ids()).toEqual(first)
  })
})
