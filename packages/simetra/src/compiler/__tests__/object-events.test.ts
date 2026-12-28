import { beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  renameElement,
  type CompiledModel,
  type ElementTarget,
} from "simetra/compiler"
import {
  judgeCatalogCompatibility,
  type ClientCatalog,
  type RuntimeCatalog,
} from "simetra/model"
import { buildClientCatalog } from "../client-catalog"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  ORG_ROLES_FILE,
  TASK_FILE,
  TICKET_FILE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  attribute,
  catalog,
  document,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "./helpers"

// Оголошення `events` (спека життєвого циклу §5.5): відмови компілятора, форма
// каталогів і перейменування позицій `whenChanged`.

const DOC = "documents/Order/Order.meta.json"
const DOC_MODULE = "documents/Order/Order.module.ts"
const PARTY = "catalogs/Party/Party.meta.json"
const PARTY_MODULE = "catalogs/Party/Party.module.ts"
const RATE = "information-registers/Rate/Rate.meta.json"

const filling = (whenChanged?: string[]) => ({
  event: "filling",
  ...(whenChanged === undefined ? {} : { whenChanged }),
})

const lines = () => ({
  id: uuid(7601),
  name: "lines",
  physicalName: "lines",
  attributes: [attribute("qty", { type: "Integer" })],
})

const order = (overrides: Record<string, unknown>) =>
  document("Order", {
    attributes: [
      attribute("customer"),
      attribute("note", { type: "RichText" }),
      attribute("scan", { type: "Text", load: "lazy" }),
    ],
    tabularSections: [lines()],
    ...overrides,
  })

async function errorsOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.file} ${d.pointer}`)
}

const orderErrors = (events: unknown[]) =>
  errorsOf({ [DOC]: order({ events }), [DOC_MODULE]: "" })

describe("events diagnostics", () => {
  it("без файлу модуля — events.module-missing", async () => {
    expect(await errorsOf({ [DOC]: order({ events: [filling()] }) })).toEqual([
      `events.module-missing ${DOC} /events`,
    ])
  })

  it("порожній список не вимагає модуля", async () => {
    expect(await errorsOf({ [DOC]: order({ events: [] }) })).toEqual([])
  })

  it("подія двічі — events.duplicate на другому записі", async () => {
    expect(await orderErrors([filling(), filling()])).toEqual([
      `events.duplicate ${DOC} /events/1/event`,
    ])
  })

  it("вид без хуків не приймає ключа events", async () => {
    expect(
      await errorsOf({
        [RATE]: {
          id: uuid(7610),
          kind: "InformationRegister",
          name: "Rate",
          physicalName: "rate",
          kindLabel: "rate",
          writeMode: "Independent",
          resources: [attribute("value", { type: "Integer" })],
          events: [filling()],
        },
      })
    ).toEqual([`file.unknown-key ${RATE} /events`])
  })

  it.each([
    ["невідома подія", { event: "onWrite" }, "file.schema /events/0/event"],
    [
      "порожній whenChanged",
      { event: "filling", whenChanged: [] },
      "file.schema /events/0/whenChanged",
    ],
    [
      "зайвий ключ",
      { event: "filling", title: "Fill" },
      "file.unknown-key /events/0/title",
    ],
  ])("схема не приймає: %s", async (_case, entry, refusal) => {
    const [code, pointer] = refusal.split(" ")
    expect(await orderErrors([entry])).toEqual([`${code} ${DOC} ${pointer}`])
  })

  it("реквізит шапки, date, number і реквізит ТЧ — чисто", async () => {
    expect(
      await orderErrors([filling(["customer", "date", "number", "lines.qty"])])
    ).toEqual([])
  })

  it("довідник зі збереженням кнопкою приймає description і code", async () => {
    expect(
      await errorsOf({
        [PARTY]: catalog("Party", {
          saveMode: "explicit",
          events: [filling(["description", "code"])],
        }),
        [PARTY_MODULE]: "",
      })
    ).toEqual([])
  })

  it.each([
    ["невідоме ім'я", "absent"],
    ["лінивий за типом", "note"],
    ["лінивий за оголошенням", "scan"],
    ["ключ", "ref"],
    ["перехід", "posted"],
    ["позначка", "deletionMark"],
    ["версія", "version"],
    ["службова дата", "updatedAt"],
    ["ТЧ без реквізиту", "lines"],
    ["невідомий реквізит ТЧ", "lines.absent"],
    ["номер рядка", "lines.lineNumber"],
    ["невідома ТЧ", "rows.qty"],
    ["зайвий крок", "lines.qty.more"],
  ])("events.when-changed: %s", async (_case, path) => {
    expect(await orderErrors([filling(["customer", path])])).toEqual([
      `events.when-changed ${DOC} /events/0/whenChanged/1`,
    ])
  })

  it.each([
    ["типовий режим виду", {}],
    ["явний", { saveMode: "autosave" }],
  ])(
    "whenChanged на autosave (%s) — events.when-changed-autosave",
    async (_case, overrides) => {
      expect(
        await errorsOf({
          [PARTY]: catalog("Party", {
            ...overrides,
            events: [filling(["description"])],
          }),
          [PARTY_MODULE]: "",
        })
      ).toEqual([`events.when-changed-autosave ${PARTY} /events/0/whenChanged`])
    }
  )

  // Платформну колонку «Користувачів» пише вставка провізії, а не людина.
  it("довідник ролі users: userKind не змінює людина", async () => {
    expect(
      await errorsOf({
        [PARTY]: catalog("Party", {
          role: "users",
          scope: "none",
          saveMode: "explicit",
          events: [filling(["userKind"])],
        }),
        [PARTY_MODULE]: "",
      })
    ).toEqual([`events.when-changed ${PARTY} /events/0/whenChanged/0`])
  })

  it("filling без whenChanged на autosave дозволено", async () => {
    expect(
      await errorsOf({
        [PARTY]: catalog("Party", { events: [filling()] }),
        [PARTY_MODULE]: "",
      })
    ).toEqual([])
  })
})

describe("whenChanged of a standard section", () => {
  it("колонка стандартної ТЧ — events.when-changed, а не відмова форми", async () => {
    const files = policyDomain(writeRoles(), adminRoles(), {
      [ORG_ROLES_FILE]: {
        saveMode: "explicit",
        events: [filling(["delta.action"])],
      },
    })
    files.set("catalogs/OrgRoles/OrgRoles.module.ts", "")
    const result = await compileRights(files)
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.pointer}`)
    ).toEqual(["events.when-changed /events/0/whenChanged/0"])
  })
})

describe("filling in the catalogs", () => {
  const section = {
    id: uuid(7620),
    name: "checks",
    physicalName: "task_checks",
    attributes: [attribute("done")],
  }

  async function compiled(events: boolean): Promise<CompiledModel> {
    const files = policyDomain(writeRoles(), commandCoreLayer(), {
      [TASK_FILE]: {
        tabularSections: [section],
        ...(events
          ? { events: [filling(["date", "assignee", "checks.done"])] }
          : {}),
      },
      [TICKET_FILE]: events ? { events: [filling()] } : {},
    })
    files.set("documents/Task/Task.module.ts", "")
    files.set("catalogs/Ticket/Ticket.module.ts", "")
    const result = await compileRights(files)
    expectClean(result)
    return result.model!
  }

  let plain: CompiledModel
  let declared: CompiledModel
  let runtime: RuntimeCatalog
  let client: ClientCatalog

  beforeAll(async () => {
    plain = await compiled(false)
    declared = await compiled(true)
    runtime = buildRuntimeCatalog(declared)
    client = buildClientCatalog(runtime, declared)
  })

  const fillingOf = (catalog: RuntimeCatalog | ClientCatalog) =>
    Object.fromEntries(
      catalog.objects
        .filter((o) => o.filling !== undefined)
        .map((o) => [o.name, o.filling])
    )

  it("рантайм і клієнт несуть оголошення й частини шляхів", () => {
    const expected = {
      Task: {
        whenChanged: [
          { attribute: "date" },
          { attribute: "assignee" },
          { section: "checks", attribute: "done" },
        ],
      },
      Ticket: {},
    }
    expect(fillingOf(runtime)).toEqual(expected)
    expect(fillingOf(client)).toEqual(expected)
  })

  it("імена в шляхах — імена реквізитів самого каталогу", () => {
    const task = client.objects.find((o) => o.name === "Task")!
    const names = task.attributes.map((a) => a.name)
    expect(names).toContain("date")
    expect(names).toContain("assignee")
    expect(
      task.tabularSections
        .find((s) => s.name === "checks")!
        .attributes.map((a) => a.name)
    ).toContain("done")
  })

  it("SQL і kernelHash ті самі, хеш знімка інший", () => {
    const sqlOf = (model: CompiledModel) =>
      model.sqlUnits.map((u) => [u.identity, u.sql])
    expect(sqlOf(plain).length).toBeGreaterThan(0)
    expect(sqlOf(declared)).toEqual(sqlOf(plain))
    expect(declared.physical).toEqual(plain.physical)
    const base = buildRuntimeCatalog(plain)
    expect(runtime.objects.map((o) => o.kernelHash)).toEqual(
      base.objects.map((o) => o.kernelHash)
    )
    expect(declared.hash).not.toBe(plain.hash)
  })

  it("суд сумісності події не судить — в обидва боки", () => {
    const base = buildRuntimeCatalog(plain)
    expect(judgeCatalogCompatibility(runtime, base)).toEqual({
      status: "compatible",
    })
    expect(judgeCatalogCompatibility(base, runtime)).toEqual({
      status: "compatible",
    })
  })
})

describe("renaming whenChanged positions", () => {
  const files = () =>
    metaFiles({
      "project.meta.json": project(),
      [DOC]: order({
        events: [filling(["customer", "lines.qty"])],
      }),
      [DOC_MODULE]: "",
    })

  it.each<[string, ElementTarget["element"], string, string[]]>([
    ["реквізит шапки", ["customer"], "client", ["client", "lines.qty"]],
    ["таблична частина", ["lines"], "goods", ["customer", "goods.qty"]],
    ["реквізит ТЧ", ["lines", "qty"], "count", ["customer", "lines.count"]],
  ])("%s", async (_case, element, newName, expected) => {
    const source = files()
    const result = await renameElement(source, {
      target: { kind: "Document", name: "Order", element },
      newName,
    })
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const after = applyChanges(source, result.changes)
    const meta = JSON.parse(after.get(DOC)!) as {
      events: { whenChanged: string[] }[]
    }
    expect(meta.events[0]!.whenChanged).toEqual(expected)
  })
})
