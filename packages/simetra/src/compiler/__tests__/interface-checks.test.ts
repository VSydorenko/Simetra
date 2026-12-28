import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  type CompileResult,
} from "simetra/compiler"
import {
  PROJECT_FILE,
  REGION_FILE,
  TASK_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { interfaceDiagnostics } from "../interface/checks"
import { metaFiles, project, uuid } from "./helpers"

// Діагностики команд, пунктів підсистем та імен коду (спека UI-1 §5.2): домен
// з ролями, бо стандартні команди виводяться з фактів операцій.

const MENU = "subsystems/Menu/Menu.meta.json"
const APPROVE = uuid(9901)
const OWN = uuid(9903)
const REGION_ID = uuid(6040)
const REGION = { kind: "Catalog", name: "Region" }
const BAR = { en: "Bar" }

type Json = Record<string, unknown>

const own = (extra: Json) => ({
  id: OWN,
  placement: "bar",
  title: BAR,
  ...extra,
})

/** Домен з довідником `Region`: дія `approve`, оголошені імена коду. */
function compiled(
  presentation: unknown,
  items?: unknown[]
): Promise<CompileResult> {
  const menu: Layer =
    items === undefined
      ? {}
      : {
          [MENU]: { id: uuid(9910), kind: "Subsystem", name: "Menu", items },
        }
  return compileRights(
    policyDomain(
      {
        [PROJECT_FILE]: {
          interface: {
            handlers: ["print"],
            listViews: ["board"],
            pages: ["home"],
          },
        },
        [REGION_FILE]: {
          customActions: [{ id: APPROVE, name: "approve" }],
          presentation,
        },
      },
      menu,
      writeRoles(),
      commandCoreLayer()
    )
  )
}

const errors = (result: CompileResult) =>
  result.diagnostics.filter((d) => d.severity === "error")

const found = async (presentation: unknown, items?: unknown[]) =>
  errors(await compiled(presentation, items)).map(
    (d) => `${d.code} ${d.file} ${d.pointer}`
  )

const at = (code: string, pointer: string, file = REGION_FILE) =>
  `${code} ${file} ${pointer}`

describe("standard commands", () => {
  it.each<[string, Json[], string[]]>([
    [
      "a command the object lacks",
      [
        { standard: "delete", placement: "bar" },
        { standard: "post", removed: { reason: BAR } },
        { standard: "read", placement: "bar" },
      ],
      [
        at(
          "interface.standard-command-unknown",
          "/presentation/commands/0/standard"
        ),
        at(
          "interface.standard-command-unknown",
          "/presentation/commands/1/standard"
        ),
        at(
          "interface.standard-command-unknown",
          "/presentation/commands/2/standard"
        ),
      ],
    ],
    [
      "a second declaration of a command",
      [
        { standard: "update", placement: "row" },
        { standard: "update", removed: { reason: BAR } },
      ],
      [
        at(
          "interface.standard-command-duplicate",
          "/presentation/commands/1/standard"
        ),
      ],
    ],
    [
      "two directions of one action",
      [
        { standard: "markDeletion", mark: true, placement: "bar" },
        { standard: "markDeletion", mark: false, placement: "bar" },
      ],
      [],
    ],
  ])("%s", async (_case, commands, expected) => {
    expect(await found({ commands })).toEqual(expected)
  })
})

// Проведення — факт виду: документ без рухів теж проводиться.
describe("standard commands of a document without movements", () => {
  it("accepts post and unpost", async () => {
    const result = await compileRights(
      policyDomain(
        {
          [TASK_FILE]: {
            presentation: {
              commands: [
                { standard: "post", placement: "bar" },
                { standard: "unpost", placement: "menu" },
              ],
            },
          },
        },
        writeRoles(),
        commandCoreLayer()
      )
    )
    expect(errors(result)).toEqual([])
  })
})

describe("requires of a handler command", () => {
  it.each<[string, boolean]>([
    ["approve", true],
    ["read", true],
    ["update", true],
    ["post", false],
    ["nope", false],
  ])("%s", async (requires, known) => {
    expect(
      await found({ commands: [own({ handler: "print", requires })] })
    ).toEqual(
      known
        ? []
        : [
            at(
              "interface.command-requires-unknown",
              "/presentation/commands/0/requires"
            ),
          ]
    )
  })
})

describe("declared code names", () => {
  const variant = (view: string) => ({ id: uuid(9911), title: BAR, view })

  it("accepts declared names and the built-in table view", async () => {
    expect(
      await found(
        {
          commands: [own({ handler: "print" })],
          list: { views: ["board", "table"], variants: [variant("table")] },
        },
        [{ type: "page", page: "home" }]
      )
    ).toEqual([])
  })

  it("points at every undeclared name", async () => {
    const result = await compiled(
      {
        commands: [own({ handler: "send" })],
        list: { views: ["kanban"], variants: [variant("chart")] },
      },
      [{ type: "page", page: "stats" }]
    )
    expect(
      errors(result).map((d) => [
        d.code,
        d.file,
        d.pointer,
        d.params?.list,
        d.params?.name,
        d.params?.declared,
      ])
    ).toEqual(
      [
        [
          REGION_FILE,
          "/presentation/commands/0/handler",
          "handlers",
          "send",
          "print",
        ],
        [
          REGION_FILE,
          "/presentation/list/variants/0/view",
          "listViews",
          "chart",
          "board",
        ],
        [
          REGION_FILE,
          "/presentation/list/views/0",
          "listViews",
          "kanban",
          "board",
        ],
        [MENU, "/items/0/page", "pages", "stats", "home"],
      ].map((row) => ["interface.code-name-undeclared", ...row])
    )
  })
})

describe("command items of a subsystem", () => {
  const item = (command: string) => ({
    type: "command",
    object: REGION,
    command,
  })
  const std = (word: string) => `${REGION_ID}#command:${word}`
  const commands = [
    own({ action: "approve" }),
    { standard: "update", removed: { reason: BAR } },
  ]

  it("accepts declared and standard commands of the object", async () => {
    expect(await found({ commands }, [item(OWN), item(std("create"))])).toEqual(
      []
    )
  })

  it("refuses an id the object lacks and a removed command", async () => {
    const result = await compiled({ commands }, [
      item(uuid(9999)),
      item(std("delete")),
      item(std("update")),
    ])
    expect(
      errors(result).map((d) => [d.code, d.pointer, d.params?.reason])
    ).toEqual([
      ["interface.subsystem-command-unknown", "/items/0/command", undefined],
      ["interface.subsystem-command-unknown", "/items/1/command", undefined],
      ["interface.subsystem-command-unknown", "/items/2/command", "removed"],
    ])
    expect(errors(result)[2]!.params?.commands).toContain(std("create"))
    expect(errors(result)[2]!.params?.commands).not.toContain(std("update"))
  })
})

describe("the advice for a standard action named by action", () => {
  /** Заміна з підказки: `standard` замість `action`, без `id`. */
  function advised(command: Json, params: Json): Json {
    const { action, ...rest } = command
    delete rest.id
    return {
      ...rest,
      standard: action,
      ...(params.replacement === "two-way" ? { mark: true } : {}),
    }
  }

  it.each([
    ["create", "one-way"],
    ["markDeletion", "two-way"],
  ])("%s: applying it compiles clean", async (action, form) => {
    const command = own({ action })
    const before = errors(await compiled({ commands: [command] }))
    expect(before.map((d) => d.code)).toEqual([
      "interface.command-action-unknown",
    ])
    expect(before[0]!.params?.replacement).toBe(form)
    const after = advised(command, before[0]!.params!)
    expect(await found({ commands: [after] })).toEqual([])
    expect(await found({ commands: [{ ...after, id: OWN }] })).toEqual([
      at("interfaceCommand.standard-id", "/presentation/commands/0/id"),
    ])
  })

  // `read` — дія виду без команди: `standard` її теж не прийняв би, тож порада
  // — прибрати запис.
  it.each([
    ["read", "none"],
    ["ghost", undefined],
  ])("%s gets no standard replacement", async (action, form) => {
    const [only] = errors(await compiled({ commands: [own({ action })] }))
    expect(only!.code).toBe("interface.command-action-unknown")
    expect(only!.params?.replacement).toBe(form)
  })
})

describe("nesting of subsystems", () => {
  const nesting = async (graph: Record<string, string[]>) => {
    const files = Object.entries(graph).map(([name, nested], index) => [
      `subsystems/${name}/${name}.meta.json`,
      {
        id: uuid(9920 + index),
        kind: "Subsystem",
        name,
        items: nested.map((child) => ({
          type: "subsystem",
          subsystem: { kind: "Subsystem", name: child },
        })),
      },
    ])
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        ...Object.fromEntries(files),
      })
    )
    return errors(result).map((d) => [
      d.code,
      d.file,
      d.pointer,
      d.params?.cycle,
    ])
  }
  const cycle = (name: string, item: number, chain: string) => [
    "interface.subsystem-cycle",
    `subsystems/${name}/${name}.meta.json`,
    `/items/${item}/subsystem`,
    chain,
  ]

  it.each<[string, Record<string, string[]>, unknown[]]>([
    ["itself", { A: ["A"] }, [cycle("A", 0, '"A" → "A"')]],
    [
      "each other",
      { A: ["B"], B: ["C", "A"], C: [] },
      [cycle("B", 1, '"A" → "B" → "A"')],
    ],
    ["two parents of one", { A: ["B", "C"], B: ["C"], C: [] }, []],
    [
      "a cycle under two parents, once",
      { A: ["B", "C"], B: ["C"], C: ["C"] },
      [cycle("C", 0, '"C" → "C"')],
    ],
  ])("%s", async (_, graph, expected) => {
    expect(await nesting(graph)).toEqual(expected)
  })
})

describe("register items of a subsystem", () => {
  const names = {
    hours: { kind: "AccumulationRegister", name: "TaskHours" },
    region: { kind: "InformationRegister", name: "MemberRegion" },
    note: { kind: "InformationRegister", name: "ReportNote" },
  }
  const withMenu = (items: unknown[]) =>
    compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer(), {
        [MENU]: { id: uuid(9910), kind: "Subsystem", name: "Menu", items },
      })
    )
  const object = (ref: Json) => ({ type: "object", object: ref })

  it("goes to the client catalog by the id of the register", async () => {
    const result = await withMenu([object(names.hours), object(names.region)])
    expect(errors(result)).toEqual([])
    const model = result.model!
    const client = buildClientCatalog(buildRuntimeCatalog(model), model)
    const idOf = ({ name }: { name: string }) =>
      client.registers!.find((r) => r.name === name)!.id
    expect(
      client.interface!.subsystems.find((s) => s.name === "Menu")!.items
    ).toEqual([
      { type: "object", object: idOf(names.hours) },
      { type: "object", object: idOf(names.region) },
    ])
  })

  // Без діагностики пункт мовчки зник би з меню (#689).
  it("refuses a register that documents write", async () => {
    const result = await withMenu([object(names.hours), object(names.note)])
    expect(
      errors(result).map((d) => [d.code, d.file, d.pointer, d.params])
    ).toEqual([
      [
        "interface.subsystem-register-unread",
        MENU,
        "/items/1/object",
        { ...names.note, reason: "source" },
      ],
    ])
  })

  it("refuses a register whose documents the client catalog leaves out", async () => {
    const { model } = await withMenu([object(names.hours)])
    const bare = { ...model!, catalogCommands: [] }
    expect(
      interfaceDiagnostics(bare, buildRuntimeCatalog(bare))
        .filter((d) => d.file === MENU)
        .map((d) => [d.code, d.params])
    ).toEqual([
      [
        "interface.subsystem-register-unread",
        { ...names.hours, reason: "recorder" },
      ],
    ])
  })

  it("a register has no commands", async () => {
    const result = await withMenu([
      { type: "command", object: names.hours, command: uuid(9999) },
    ])
    expect(errors(result).map((d) => [d.code, d.pointer])).toEqual([
      ["interface.subsystem-command-unknown", "/items/0/command"],
    ])
  })
})
