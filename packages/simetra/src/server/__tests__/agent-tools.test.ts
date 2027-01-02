import {
  ACT_REFUSED_ACTIONS,
  CommandFailure,
  COMMAND_ERROR_CODES,
  RETRYABLE_CODES,
  standardElementId,
  type Batch,
  type CommandError,
  type CommandResult,
  type ReadQuery,
  type RuntimeCatalog,
  type SessionClaims,
  type WriteFate,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  AGENT_ERROR_CODES,
  AGENT_OUTCOMES,
  AgentUnknownObject,
  AgentWriteRefused,
  agentError,
  agentResultToMcp,
  createToolCaller,
  type AgentCore,
  type AgentOutcome,
  type AgentToolError,
  type AgentToolResult,
  type AgentToolSuccess,
} from "../agent"
import { createAgentToolCatalog } from "../agent-catalog"
import { failureError } from "../agent/errors"
import { batchVerb, operationVerb } from "../agent/verbs"
import type { CommandRuntime } from "../runtime"
import { expectWriteFate, WRITE_TOOLS } from "./agent-write-fate-support"
import { fullSink, recordsOf } from "./diagnostics-support"
import {
  CLIENT,
  ORGANIZATION,
  RIGHTS,
  ROLE_ASSIGNMENT,
  TICKET,
  create,
  session,
  setup,
} from "./harness"
import { ID, catalog, rootCatalog } from "./fixtures"
import {
  PRICES,
  RATES,
  STOCK,
  recordsCatalog,
  writeCatalog,
} from "./register-fixtures"

const claims = session as SessionClaims

// Бюджет описів каталогу (Р-F3-14): розмір JSON переліку
// `{ name, title, description, inputSchema, annotations }`. Правило зміни:
// новий бюджет = виміряний розмір × 1,05 з округленням угору; зниження
// опускає бюджет на цілу різницю. Як заміряти: тимчасово поставити
// `AGENT_TOOLS_BUDGET = 20_902` і запустити цей файл — падіння друкує розмір
// («expected N to be less than or equal to 0») на дереві без зміни та на
// дереві зі зміною; число з цього коментаря не брати. Замір 19731 символ →
// бюджет 20 718 (19731 × 1,05). Додано `offset` у вхід `describe` (сторінки
// переліку, Р-F3-11): до — 19731, після — 19906 (+175), бюджет 20 718 +
// ceil(175 × 1,05) = 20 902. Операції `publish` і `unpublish` (Р-D1-11) —
// два варіанти схеми пакета в `write` і `remove`: замір 23741 символ → бюджет
// 24 929 (23741 × 1,05). Операція `issueInvitation` і чотири коди
// `invitation.*` (спека запрошень §4, крок 2: схема пакета в `write` і `remove` їх приймає, а
// відмовляє запобіжник запису агента): до — 23741, після — 25427 символів →
// бюджет 26 699 (25427 × 1,05). Операції `post` і `unpost` (два варіанти
// схеми пакета в `write` і `remove`): до — 25679, після — 29291 символ →
// бюджет 30 756 (29291 × 1,05). Операція `provisionPrincipal` (ПМ1: схема
// пакета в `write` і `remove` її приймає, а відмовляє запобіжник запису
// агента): до — 29291, після — 31485 символів → бюджет 33 060 (31485 × 1,05).
// Форми регістра поверх `provisionPrincipal`: до — 31485,
// після — 36376 символів → бюджет 38 195 (36376 × 1,05). Операції
// `issuePrincipalKey` і `revokePrincipalKey` та чотири коди `principal.*`
// (спека ключів §5.3: схема пакета в `write` і `remove` їх приймає, а
// відмовляє запобіжник запису агента): до — 36672, після — 40366 символів →
// бюджет 42 385 (40366 × 1,05). Форми груп читання (вхід `read`: об'єкт і
// регістр, та їх опис): до — 41521 (дерево без зміни, база гілки), після —
// 45452 символи → бюджет 47 725 (45452 × 1,05). Значення форм читання — у схемі
// входу, джерело регістра — одне визначення в `$defs`: до — 45452, після —
// 43659 символів → бюджет 47 725 − 1793 = 45 932. Правило версії (одне
// визначення в `$defs` входів `write` і `remove`), дії проведення й мішаний
// пакет `remove` в описах (#673, #1245): до — 44662 (база гілки), після —
// 45764 символи → бюджет 48 053 (45764 × 1,05). Регістри в `describe` (ключ
// входу `register` і опис відповіді, #1155) і перелік операцій, що передають
// версію: до — 45764, після — 46910 символів → бюджет 49 256 (46910 × 1,05).
// Опис `remove` без прикладу з двох операцій (#1409): -38 символи → бюджет
// 49 256 − 38 = 49218. Інструмент `report` зі схемою налаштувань і звіти в
// `describe` (#1413): до — 47494, після — 53228 символів → бюджет 55 890
// (53228 × 1,05). Операція `write` регістра (варіант схеми з поясненнями у
// входах `write` і `remove`, #1127): до — 55198, після — 59644 символи →
// бюджет 62 627 (59644 × 1,05). Запис регістра в описах `describe`, `write` і
// `remove` (#1127): до — 60286, після — 61267 символів → бюджет 64 331
// (61267 × 1,05). Дві форми відбору звіту в описах `report` і `describe`
// (#1417): до — 62024, після — 62424 символи; бюджет 64 331 вистачає, тож він
// не міняється.
// Речення `read` про шлях через посилання (#1784) — ціною стиснутого тексту:
// до — 64326, після — 64321, тож бюджет нижчий на різницю.
const AGENT_TOOLS_BUDGET = 64_326

const update = (object: typeof CLIENT, id = ID) =>
  ({
    action: "update",
    object,
    id,
    expectedVersion: 1,
    values: { code: "B" },
  }) as const
const mark = (object: typeof CLIENT) =>
  ({
    action: "markDeletion",
    object,
    id: ID,
    expectedVersion: 1,
    mark: true,
  }) as const
const del = (object: typeof CLIENT) =>
  ({ action: "delete", object, id: ID, expectedVersion: 1 }) as const
const unpost = (object: typeof CLIENT) =>
  ({ action: "unpost", object, id: ID, expectedVersion: 1 }) as const
/** Позначка без власної версії: її дає попередня операція пакета. */
const markNext = (object: typeof CLIENT) =>
  ({ action: "markDeletion", object, id: ID, mark: true }) as const
const createOp = {
  action: "create",
  object: CLIENT,
  values: { code: "A" },
} as const

interface Fake {
  runs: Batch[]
  reads: ReadQuery[]
  tools: ReturnType<typeof createAgentToolCatalog>
}

/** Каталог над фейковим рантаймом: `runs` — усе, що дійшло до `run`. */
function fake(
  options: {
    run?: (batch: Batch) => CommandResult | Error
    read?: (query: ReadQuery) => unknown
    maxResultChars?: number
    rightsWrite?: boolean
    catalog?: RuntimeCatalog
  } = {}
): Fake {
  const runs: Batch[] = []
  const reads: ReadQuery[] = []
  const runtime = {
    catalog: options.catalog ?? catalog,
    async run(_: SessionClaims, batch: Batch) {
      runs.push(batch)
      const out = options.run?.(batch) ?? {
        operations: batch.map(() => ({
          row: { ref: ID, version: 2 },
          previousVersion: 1,
          writtenVersion: 2,
        })),
        changes: [],
        epoch: "e",
      }
      if (out instanceof Error) throw out
      return out
    },
    async read(_: SessionClaims, query: ReadQuery) {
      reads.push(query)
      return options.read?.(query) ?? { rows: [] }
    },
  } as unknown as CommandRuntime
  return {
    runs,
    reads,
    tools: createAgentToolCatalog({
      runtime,
      maxResultChars: options.maxResultChars,
      permissions: { rightsWrite: options.rightsWrite === true },
    }),
  }
}

const isError = (r: AgentToolResult): r is AgentToolError => "code" in r
function failed(r: AgentToolResult): AgentToolError {
  if (!isError(r)) throw new Error("expected an error result")
  return r
}
function ok(r: AgentToolResult): AgentToolSuccess {
  if (isError(r)) throw new Error(`unexpected error ${r.code}: ${r.message}`)
  return r
}

describe("descriptors", () => {
  const { tools } = fake().tools

  it("перелічують describe, read, report, write, remove з іменами й описами за межами", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "describe",
      "read",
      "report",
      "write",
      "remove",
    ])
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]{0,47}$/)
      expect(t.description.length).toBeLessThanOrEqual(4096)
      expect(t.title.length).toBeGreaterThan(0)
    }
  })

  // Типові значення MCP небезпечні (`destructiveHint: true`,
  // `openWorldHint: true`), тож кожне значення задано явно.
  it("несуть усі позначки явно, значення спеки §5.3", () => {
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]))
    const readOnly = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
    const writes = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }
    expect(hints).toEqual({
      describe: readOnly,
      read: readOnly,
      report: readOnly,
      write: writes,
      remove: writes,
    })
  })

  // Р-F3-14; #673: перелік дій виводиться з T0, тож дія без рядка в описі
  // неможлива, а відмовленої агентові дії опис не пропонує.
  it("описи write і remove називають рівно дії, які агент виконує", () => {
    const textOf = (name: string) =>
      tools.find((t) => t.name === name)!.description
    expect(textOf("write")).toContain(
      "{ action: 'create' | 'update' | 'publish' | 'unpublish' | 'post' | 'unpost' | 'write', object, ... }"
    )
    expect(textOf("remove")).toContain("{ action: 'markDeletion' | 'delete', ")
    for (const name of ["write", "remove"])
      for (const action of ACT_REFUSED_ACTIONS)
        expect(textOf(name)).not.toContain(action)
  })

  // Позначка проведеного — одна операція (#1409): опис не вчить додавати `unpost`.
  it("remove називає скасування проведення й право на нього, без пакета з двох операцій", () => {
    const { description } = tools.find((t) => t.name === "remove")!
    expect(description).toContain("needs the right to unpost")
    expect(description).toContain("does not post it again")
    expect(description).toContain("sent whole in one call")
    expect(description).not.toContain("action: 'unpost'")
  })

  // Запис регістра (#1127): режим обирає інструмент, а ключ не міняють правкою.
  it("write і remove ділять режими запису регістра й кажуть, як змінити ключ", () => {
    const [write, remove] = ["write", "remove"].map(
      (name) => tools.find((t) => t.name === name)!.description
    )
    for (const text of [write, remove]) expect(text).toContain("ONE register")
    expect(write).toMatch(/'merge' or 'keepExisting' here; 'replace' .* remove/)
    expect(write).toMatch(/two operations in one remove batch, 'replace' of/)
    expect(remove).toContain("with mode 'replace'")
    expect(remove).not.toMatch(/'merge'|'keepExisting'/)
  })

  it("правило версії — одне визначення в схемі входу write і remove", () => {
    for (const name of ["write", "remove"]) {
      const schema = z.toJSONSchema(tools.find((t) => t.name === name)!.input)
      const rule = schema.$defs?.ExpectedVersion?.description
      expect(rule).toBeTruthy()
      expect(
        JSON.stringify(schema).split(JSON.stringify(rule)),
        name
      ).toHaveLength(2)
    }
  })

  // Р-F3-14
  it("вкладаються в бюджет розміру описів", () => {
    const listing = tools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: z.toJSONSchema(t.input),
      annotations: t.annotations,
    }))
    expect(
      JSON.stringify(listing).length,
      "the catalog budget is deliberate; raising it is a reviewed decision (P4-F spec §5.3)"
    ).toBeLessThanOrEqual(AGENT_TOOLS_BUDGET)
  })
})

describe("input narrowing (І-F3-5)", () => {
  const cases: [string, string, Batch, string][] = [
    ["write", "порожній пакет", [], "operations"],
    ["remove", "порожній пакет", [], "operations"],
    [
      "write",
      "remove-дія",
      [update(CLIENT), mark(CLIENT)],
      "operations.1.action",
    ],
    [
      "write",
      "remove-дія не остання",
      [mark(CLIENT), update(CLIENT)],
      "operations.0.action",
    ],
    [
      "write",
      "два об'єкти",
      [update(CLIENT), update(TICKET)],
      "operations.1.object",
    ],
    // #1245: інструмент обирає найсильніша дія пакета, тож `remove` без
    // жодної дії видалення — не його пакет.
    [
      "remove",
      "лише write-дії",
      [update(CLIENT), createOp],
      "operations.0.action",
    ],
    // Публікація нічого не видаляє: вона — дієслово запису (Р-D1-11).
    [
      "remove",
      "лише publish",
      [{ ...del(CLIENT), action: "publish" }],
      "operations.0.action",
    ],
    [
      "remove",
      "два об'єкти",
      [mark(CLIENT), del(TICKET)],
      "operations.1.object",
    ],
  ]
  it.each(cases)(
    "%s: %s — invalid-input зі шляхом, run не кличеться",
    async (tool, _, batch, path) => {
      const f = fake()
      const r = failed(await f.tools.call(claims, tool, { operations: batch }))
      expect(r.code).toBe("catalog.invalid-input")
      expect(r.path).toBe(path)
      expect(r.outcome).toBe("fix_input")
      expect(r.fate).toBe("not_applied")
      expect(f.runs).toEqual([])
    }
  )

  // `replace` видаляє записи, яких не назвав: дієслово дає режим, а не дія. Зміна
  // ключа — `replace` старого й запис нового — теж цілим пакетом у `remove`.
  it("запис регістра: replace — remove, решта режимів — write", () => {
    const write = (mode: "replace" | "merge" | "keepExisting") => ({
      action: "write" as const,
      object: { kind: "InformationRegister" as const, name: "Rates" },
      mode,
      filter: {},
      records: [],
    })
    expect(
      (["replace", "merge", "keepExisting"] as const).map((mode) =>
        operationVerb(write(mode))
      )
    ).toEqual(["remove", "write", "write"])
    expect(batchVerb([write("merge"), write("keepExisting")])).toBe("write")
    expect(batchVerb([write("merge"), write("replace")])).toBe("remove")
  })

  const record = (
    mode: "replace" | "merge" | "keepExisting",
    rest: object = {}
  ) => ({
    action: "write" as const,
    object: PRICES,
    mode,
    filter: { org: ID },
    records: [],
    ...(mode === "keepExisting" ? {} : { expected: [] }),
    ...rest,
  })

  // Без `expected` перемагає останній: агент мовчки стер би чужу правку.
  it.each([
    ["write", "merge", 1],
    ["remove", "replace", 0],
  ] as const)(
    "%s: %s без expected — відмова з порадою, run не кличеться",
    async (tool, mode, at) => {
      const f = fake({ catalog: writeCatalog })
      const operations = [record("keepExisting"), record("keepExisting")]
      operations[at] = record(mode, { expected: undefined })
      const r = failed(await f.tools.call(claims, tool, { operations }))
      expect(r).toMatchObject({
        code: "catalog.invalid-input",
        path: `operations.${at}.expected`,
        fate: "not_applied",
      })
      expect(r.message).toMatch(/^expected-required: .*Read the records first/)
      expect(f.runs).toEqual([])
    }
  )

  it("write пускає merge з expected і keepExisting без нього", async () => {
    const f = fake({ catalog: writeCatalog })
    const operations = [record("merge"), record("keepExisting")]
    ok(await f.tools.call(claims, "write", { operations }))
    expect(f.runs).toEqual([operations])
  })

  // Зміна ключа двома викликами лишила б між ними набір без запису.
  it("зміна ключа (replace і merge) іде цілим пакетом лише в remove", async () => {
    const f = fake({ catalog: writeCatalog })
    const operations = [record("replace"), record("merge")]
    const r = failed(await f.tools.call(claims, "write", { operations }))
    expect(r.path).toBe("operations.0.action")
    expect(r.message).toContain('"write" with mode "replace"')
    expect(r.message).toContain("whole batch to the remove tool")
    expect(f.runs).toEqual([])
    ok(await f.tools.call(claims, "remove", { operations }))
    expect(f.runs).toEqual([operations])
  })

  it("remove без видалення називає й replace", async () => {
    const r = failed(
      await fake({ catalog: writeCatalog }).tools.call(claims, "remove", {
        operations: [record("merge")],
      })
    )
    expect(r.path).toBe("operations.0.action")
    expect(r.message).toContain('mode "replace"')
  })

  // Текст веде до наступного кроку: без нього агент розбив би пакет на два
  // виклики й лишив би документ непроведеним без позначки.
  it("відмова називає інструмент для всього пакета", async () => {
    const f = fake()
    const strong = failed(
      await f.tools.call(claims, "write", {
        operations: [update(CLIENT), mark(CLIENT)],
      })
    )
    expect(strong.message).toContain("whole batch to the remove tool")
    const weak = failed(
      await f.tools.call(claims, "remove", { operations: [update(CLIENT)] })
    )
    expect(weak.message).toContain("whole batch to the write tool")
  })

  it("remove виконує [unpost, markDeletion] одним пакетом у тому самому порядку (#1245)", async () => {
    const f = fake()
    const operations = [unpost(CLIENT), markNext(CLIENT)]
    ok(await f.tools.call(claims, "remove", { operations }))
    expect(f.runs).toEqual([operations])
  })

  it("write пропускає publish і unpublish", async () => {
    const f = fake()
    ok(
      await f.tools.call(claims, "write", {
        operations: [
          { ...del(CLIENT), action: "publish" },
          { ...del(CLIENT), action: "unpublish" },
        ],
      })
    )
  })

  it("пропускає свої дієслова над одним об'єктом", async () => {
    const f = fake()
    ok(
      await f.tools.call(claims, "write", {
        operations: [createOp, update(CLIENT)],
      })
    )
    ok(
      await f.tools.call(claims, "remove", {
        operations: [mark(CLIENT), del(CLIENT)],
      })
    )
    expect(f.runs).toHaveLength(2)
  })

  it("відмовляє на невідомому інструменті й зайвому ключі", async () => {
    const f = fake()
    expect(failed(await f.tools.call(claims, "nope", {})).code).toBe(
      "catalog.unknown-tool"
    )
    const r = failed(await f.tools.call(claims, "describe", { extra: 1 }))
    expect(r.code).toBe("catalog.invalid-input")
    expect(f.runs).toEqual([])
  })

  it("read відхиляє форму зі шляхом", async () => {
    const f = fake()
    const r = failed(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, limit: 0 },
      })
    )
    expect(r.code).toBe("catalog.invalid-input")
    expect(r.path).toContain("limit")
    expect(r.fate).toBeUndefined()
    expect(f.reads).toEqual([])
  })
})

describe("rights guard through every verb (І-F3-1)", () => {
  // Мутація «запобіжник лише під `write`» ловиться саме цими рядками:
  // `remove` змінює права через markDeletion ролі й delete призначення.
  it.each([
    ["write", [update(RIGHTS)]],
    ["write", [{ action: "create", object: ROLE_ASSIGNMENT, values: {} }]],
    ["remove", [mark(RIGHTS)]],
    ["remove", [del(ROLE_ASSIGNMENT)]],
    ["remove", [mark(ROLE_ASSIGNMENT)]],
    // Мішаний пакет `remove`: дія запису прав не перша, а перша сама
    // дозволена (#1245).
    [
      "remove",
      [mark(CLIENT), { action: "issueInvitation", object: CLIENT, id: ID }],
    ],
    [
      "remove",
      [
        mark(ORGANIZATION),
        { action: "create", object: ORGANIZATION, values: { code: "A" } },
      ],
      rootCatalog,
    ],
    ["remove", [mark(RIGHTS), update(RIGHTS)]],
  ] as [string, Batch, RuntimeCatalog?][])(
    "%s без дозволу: відмова до run",
    async (tool, batch, over) => {
      const f = fake({ catalog: over })
      const r = failed(await f.tools.call(claims, tool, { operations: batch }))
      expect(r.code).toBe("catalog.rights-write-refused")
      expect(r.outcome).toBe("ask_user")
      expect(r.fate).toBe("not_applied")
      expect(f.runs).toEqual([])
    }
  )

  it("з дозволом доходить до run", async () => {
    const f = fake({ rightsWrite: true })
    ok(
      await f.tools.call(claims, "remove", {
        operations: [del(ROLE_ASSIGNMENT)],
      })
    )
    expect(f.runs).toHaveLength(1)
  })
})

describe("describe tool", () => {
  it("без аргументів перелічує об'єкти, з назвою — описує", async () => {
    const f = fake()
    const list = ok(await f.tools.call(claims, "describe", {}))
    expect(list.state).toBe("done")
    expect((list.data as { objects: unknown[] }).objects).toHaveLength(
      catalog.objects.length
    )
    const one = ok(await f.tools.call(claims, "describe", { object: CLIENT }))
    expect((one.data as { object: unknown }).object).toEqual(CLIENT)
    expect(f.runs).toEqual([])
  })

  it("довідник з групами каже правило групи й реквізити, обов'язкові для елемента", async () => {
    const client = catalog.objects.find((o) => o.name === CLIENT.name)!
    const standard = (name: string) => ({
      ...client.attributes[0]!,
      id: standardElementId(client.id, { logicalName: name }),
      name,
      column: name,
    })
    const own = {
      ...client.attributes[0]!,
      name: "sku",
      column: "sku",
      required: false,
      requiredForItem: true as const,
      notNullForItem: true as const,
    }
    const described = async (attributes: typeof client.attributes) => {
      const folders = {
        ...catalog,
        objects: catalog.objects.map((o) =>
          o === client ? { ...o, attributes } : o
        ),
      }
      const r = ok(
        await fake({ catalog: folders }).tools.call(claims, "describe", {
          object: CLIENT,
        })
      )
      return r.data as {
        folders?: string
        attributes: { name: string; requiredForItem?: true }[]
      }
    }
    const plain = await described(client.attributes)
    expect(plain.folders).toBeUndefined()
    const rule = await described([
      ...client.attributes,
      own,
      standard("isFolder"),
      standard("parent"),
    ])
    for (const part of ["isFolder", "only in create", "parent", "standard"])
      expect(rule.folders).toContain(part)
    expect(
      rule.attributes.filter((a) => a.requiredForItem).map((a) => a.name)
    ).toEqual(["sku"])
  })

  it.each([
    "folder.fixed",
    "folder.parent",
    "folder.lines",
    "folder.attribute",
  ])("%s has a hint of its own", (reason) => {
    const hint = (error?: CommandError) =>
      agentError("command.invalid", "", error && { error }).hint
    expect(hint({ code: "command.invalid", reason })).not.toBe(hint())
  })

  it("невідомий об'єкт — catalog.unknown-object, fix_input", async () => {
    const r = failed(
      await fake().tools.call(claims, "describe", {
        object: { kind: "Catalog", name: "Ghost" },
      })
    )
    expect(r.code).toBe("catalog.unknown-object")
    expect(r.outcome).toBe("fix_input")
  })

  it("перелік понад межу — сторінки за continuation.offset, кожен об'єкт і регістр рівно раз", async () => {
    const f = fake({ maxResultChars: 400, catalog: recordsCatalog })
    const seen: string[] = []
    let offset: number | undefined
    let pages = 0
    do {
      const r = ok(
        await f.tools.call(
          claims,
          "describe",
          offset === undefined ? {} : { offset }
        )
      )
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(400)
      const { objects, registers } = r.data as {
        objects: { object: { name: string } }[]
        registers: { register: { name: string } }[]
      }
      const page = [
        ...objects.map((o) => o.object.name),
        ...registers.map((x) => x.register.name),
      ]
      expect(page.length).toBeGreaterThan(0)
      seen.push(...page)
      if (r.truncated) {
        expect(r.hint).toContain("offset")
        expect(r.continuation).toEqual({ offset: seen.length })
        offset = r.continuation!.offset
      } else {
        expect(r.continuation).toBeUndefined()
        offset = undefined
      }
      pages++
    } while (offset !== undefined)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toEqual([
      ...recordsCatalog.objects.map((o) => o.name),
      "Stock",
      "Rates",
      "Banner",
    ])
  })

  it.each([
    ["object і offset", { object: CLIENT, offset: 1 }, "offset"],
    ["register і offset", { register: STOCK, offset: 1 }, "offset"],
    ["object і register", { object: CLIENT, register: STOCK }, "register"],
  ])("%s разом — invalid-input", async (_, input, path) => {
    const f = fake({ catalog: recordsCatalog })
    const r = failed(await f.tools.call(claims, "describe", input))
    expect(r.code).toBe("catalog.invalid-input")
    expect(r.path).toBe(path)
  })

  it("register описує регістр; невідомий — catalog.unknown-object", async () => {
    const one = ok(
      await fake({ catalog: recordsCatalog }).tools.call(claims, "describe", {
        register: STOCK,
      })
    )
    expect(one.data).toMatchObject({ register: STOCK })
    const r = failed(
      await fake().tools.call(claims, "describe", { register: STOCK })
    )
    expect(r.code).toBe("catalog.unknown-object")
    expect(r.outcome).toBe("fix_input")
  })

  it("offset за об'єктами продовжує перелік регістрів", async () => {
    const r = ok(
      await fake({ catalog: recordsCatalog }).tools.call(claims, "describe", {
        offset: recordsCatalog.objects.length + 1,
      })
    )
    expect(r.data).toEqual({
      objects: [],
      registers: [
        { register: RATES },
        { register: { kind: "InformationRegister", name: "Banner" } },
      ],
      reports: [],
    })
  })

  it("offset поза переліком — порожня сторінка без помилки", async () => {
    const r = ok(await fake().tools.call(claims, "describe", { offset: 999 }))
    expect(r.data).toEqual({ objects: [], registers: [], reports: [] })
    expect(r.truncated).toBeUndefined()
  })
})

describe("result size (Р-F3-11)", () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ref: `id-${i}`,
      code: "x".repeat(100),
    }))

  it("сторінка read урізається з кінця з continuation.offset", async () => {
    const f = fake({ maxResultChars: 1500, read: () => ({ rows: rows(30) }) })
    const r = ok(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, limit: 30, offset: 10 },
      })
    )
    const kept = (r.data as { rows: unknown[] }).rows.length
    expect(r.truncated).toBe(true)
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(30)
    expect(r.continuation).toEqual({ offset: 10 + kept })
    expect(f.runs).toEqual([])
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(1500)
  })

  it("клітинки ріжуться разом із рядками", async () => {
    const cells = rows(30).map(({ ref }) => ({ values: { "a.b": ref } }))
    const f = fake({
      maxResultChars: 1500,
      read: () => ({ rows: rows(30), cells }),
    })
    const { data } = ok(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, limit: 30 },
      })
    )
    const page = data as { rows: unknown[]; cells: unknown[] }
    expect(page.rows.length).toBeGreaterThan(0)
    expect(page.cells).toEqual(cells.slice(0, page.rows.length))
  })

  it("included лишається лише для лишених рядків", async () => {
    const f = fake({
      maxResultChars: 1500,
      read: () => ({
        rows: Array.from({ length: 30 }, (_, i) => ({
          ref: `id-${i}`,
          code: "x".repeat(100),
          company: `c-${i}`,
        })),
        included: {
          "Catalog.Client": Array.from({ length: 30 }, (_, i) => ({
            ref: `c-${i}`,
          })),
        },
      }),
    })
    const r = ok(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, limit: 30, include: ["company"] },
      })
    )
    const data = r.data as {
      rows: { company: string }[]
      included: Record<string, { ref: string }[]>
    }
    expect(data.included["Catalog.Client"]!.map((x) => x.ref)).toEqual(
      data.rows.map((x) => x.company)
    )
  })

  it("картка понад межу — result-too-large, fix_input", async () => {
    const f = fake({
      maxResultChars: 300,
      read: () => ({ rows: [{ ref: ID, code: "x".repeat(1000) }] }),
    })
    const r = failed(
      await f.tools.call(claims, "read", { query: { object: CLIENT, id: ID } })
    )
    expect(r.code).toBe("catalog.result-too-large")
    expect(r.outcome).toBe("fix_input")
  })

  it("рядки ТЧ власника понад межу — result-too-large, що називає форму", async () => {
    const f = fake({
      maxResultChars: 300,
      read: () => ({ rows: [{ line: "x".repeat(1000) }] }),
    })
    const r = failed(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, tabularSection: "lines", owner: ID },
      })
    )
    expect(r.code).toBe("catalog.result-too-large")
    expect(r.message).toContain("tabular section lines of one owner")
    expect(r.message).not.toContain("card")
  })

  it("групи понад межу — result-too-large, не обрізаний набір", async () => {
    const f = fake({
      maxResultChars: 300,
      read: () => ({
        groups: Array.from({ length: 30 }, (_, i) => ({
          key: { code: `c-${i}` },
          count: 1,
        })),
      }),
    })
    const r = failed(
      await f.tools.call(claims, "read", {
        query: { object: CLIENT, groupBy: [{ attribute: "code" }] },
      })
    )
    expect(r.code).toBe("catalog.result-too-large")
    expect(r.message).not.toMatch(/offset|continuation|page/i)
  })

  it("результат запису понад межу — ніколи не помилка: ключ і версія, потім з кінця", async () => {
    const big = (n: number): CommandResult => ({
      operations: Array.from({ length: n }, (_, i) => ({
        row: { ref: `id-${i}`, version: 2, code: "x".repeat(200) },
        previousVersion: 1,
        writtenVersion: 2,
      })),
      changes: Array.from({ length: n }, (_, i) => ({
        object: CLIENT,
        id: `id-${i}`,
        version: 2,
        operation: "update" as const,
      })),
      epoch: "e",
    })
    // Крок 1: достатньо урізати рядки до ключа й версії.
    const slim = fake({ run: () => big(10), maxResultChars: 2400 })
    const r1 = ok(
      await slim.tools.call(claims, "write", { operations: [createOp] })
    )
    expect(r1.state).toBe("done")
    expect(r1.truncated).toBe(true)
    const d1 = r1.data as CommandResult
    expect(d1.operations).toHaveLength(10)
    expect(d1.operations[0]).toStrictEqual({
      row: { ref: "id-0", version: 2 },
      previousVersion: 1,
      writtenVersion: 2,
    })
    // Крок 2: і цього замало — рядки йдуть з кінця.
    const tight = fake({ run: () => big(10), maxResultChars: 600 })
    const r2 = ok(
      await tight.tools.call(claims, "remove", { operations: [del(CLIENT)] })
    )
    expect(r2.state).toBe("done")
    expect(r2.truncated).toBe(true)
    expect((r2.data as CommandResult).operations.length).toBeLessThan(10)
    expect(JSON.stringify(r2).length).toBeLessThanOrEqual(600)
    expect(tight.runs).toHaveLength(1)
  })

  // Запис закомічено: виняток на `null` дав би агентові помилку й повтор.
  it("елемент без рядка в урізаному результаті — row: null, стан done", async () => {
    const f = fake({
      maxResultChars: 500,
      run: () => ({
        operations: [
          {
            row: { ref: ID, version: 2, code: "x".repeat(1000) },
            previousVersion: 1,
            writtenVersion: 2,
          },
          { row: null, previousVersion: null, writtenVersion: null },
        ],
        changes: [],
        epoch: "e",
      }),
    })
    const r = ok(
      await f.tools.call(claims, "write", { operations: [createOp] })
    )
    expect(r).toMatchObject({ state: "done", truncated: true })
    expect((r.data as CommandResult).operations).toStrictEqual([
      { row: { ref: ID, version: 2 }, previousVersion: 1, writtenVersion: 2 },
      { row: null, previousVersion: null, writtenVersion: null },
    ])
  })

  it("результат записів регістра без рядків урізається з кінця", async () => {
    const f = fake({
      catalog: writeCatalog,
      maxResultChars: 400,
      run: (batch) => ({
        operations: batch.map(() => ({
          row: null,
          previousVersion: null,
          writtenVersion: null,
        })),
        changes: [],
        epoch: "e",
      }),
    })
    const operations = Array(20).fill({
      action: "write",
      object: PRICES,
      mode: "keepExisting",
      filter: { org: ID },
      records: [{ channel: "web" }],
    })
    const r = ok(await f.tools.call(claims, "write", { operations }))
    expect(r).toMatchObject({ state: "done", truncated: true })
    const { operations: kept } = r.data as CommandResult
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(20)
    expect(kept[0]!.row).toBeNull()
  })

  it("одиничний рядок запису, що не вміщується, — усе одно done з truncated, не помилка", async () => {
    const f = fake({
      maxResultChars: 120,
      run: () => ({
        operations: [
          {
            row: { ref: ID, version: 2 },
            previousVersion: null,
            writtenVersion: 1,
          },
        ],
        changes: [{ object: CLIENT, id: ID, version: 2, operation: "create" }],
        epoch: "e".repeat(64),
      }),
    })
    const r = ok(
      await f.tools.call(claims, "write", { operations: [createOp] })
    )
    expect(r.state).toBe("done")
    expect(r.truncated).toBe(true)
    expect((r.data as CommandResult).operations).toEqual([])
    expect(f.runs).toHaveLength(1)
  })

  it("без урізання результат не несе truncated, а state ніколи не awaiting_confirmation", async () => {
    const r = ok(
      await fake().tools.call(claims, "write", { operations: [createOp] })
    )
    expect(r.truncated).toBeUndefined()
    expect(r.state).toBe("done")
  })
})

describe("errors (Р-F3-9)", () => {
  it("відображення outcome повне над усіма кодами", () => {
    expect(Object.keys(AGENT_OUTCOMES).sort()).toEqual(
      [...AGENT_ERROR_CODES].sort()
    )
    for (const code of COMMAND_ERROR_CODES)
      expect(AGENT_OUTCOMES[code]).toBeDefined()
    expect(AGENT_OUTCOMES["catalog.result-too-large"]).toBe("fix_input")
  })

  // Журнал «Сервер» §5.3 «Результат агента»: `retry` — рівно таблиця T0, `stale-client` — `refresh`.
  it("retry — рівно коди таблиці T0, stale-client — refresh", () => {
    const retry = Object.entries(AGENT_OUTCOMES)
      .filter(([, outcome]) => outcome === "retry")
      .map(([code]) => code)
      .sort()
    expect(retry).toEqual([...RETRYABLE_CODES].sort())
    expect(AGENT_OUTCOMES["command.stale-client"]).toBe("refresh")
  })

  it("помилка рантайму несе вихідний CommandError без втрат", async () => {
    const error = {
      code: "command.conflict" as const,
      object: CLIENT,
      currentVersion: 5,
      path: "ref",
      pathKind: "attribute" as const,
      fate: "not_applied" as const,
    }
    const f = fake({ run: () => new CommandFailure(error) })
    const r = failed(
      await f.tools.call(claims, "write", { operations: [update(CLIENT)] })
    )
    expect(r.code).toBe("command.conflict")
    expect(r.error).toEqual(error)
    expect(r.hint.length).toBeGreaterThan(0)
    expect(r.outcome).toBe("fix_input")
  })

  // Відмова ядра — і на проведенні: загальна підказка `post` назвала б
  // правило застосунку
  it.each([undefined, "post"] as const)(
    "choice.mismatch has its own hint, operation %s",
    (operation) => {
      const error = {
        code: "command.rejected" as const,
        reason: "choice.mismatch",
        ...(operation === undefined ? {} : { operation }),
      }
      const { hint, outcome } = agentError("command.rejected", "", { error })
      expect(hint).toContain("choice.mismatch")
      expect(outcome).toBe("fix_input")
    }
  )

  // Повтор того самого читання не встигне знову: `outcome` і підказка кажуть одне.
  it.each([
    [
      "narrow-filter",
      { reason: "narrow-filter" },
      "fix_input",
      "Do not send the same call again",
    ],
    ["a plain one", {}, "retry", "Retry, or narrow"],
  ])(
    "command.timeout of read, %s: outcome and hint agree",
    async (_, reason, outcome, hint) => {
      const error = { code: "command.timeout" as const, ...reason }
      const f = fake({
        read: () => {
          throw new CommandFailure(error)
        },
      })
      const r = failed(
        await f.tools.call(claims, "read", {
          query: { object: CLIENT, limit: 5 },
        })
      )
      expect(r.outcome).toBe(outcome)
      expect(r.hint).toContain(hint)
    }
  )

  it("handler-reads-adopted has its own hint: the object, the rule and the way out", async () => {
    const refused = async (reason: string) => {
      const error = {
        code: "command.forbidden" as const,
        reason,
        object: TICKET,
        fate: "not_applied" as const,
      }
      const f = fake({ run: () => new CommandFailure(error) })
      return failed(
        await f.tools.call(claims, "write", { operations: [update(CLIENT)] })
      )
    }
    const adopted = await refused("handler-reads-adopted")
    expect(adopted.message).toBe(
      `command.forbidden (handler-reads-adopted) at ${TICKET.kind}.${TICKET.name}`
    )
    expect(adopted.outcome).toBe("ask_user")
    expect(adopted.hint).toContain("handler-reads-adopted")
    expect(adopted.hint).toContain("adopted table")
    // Решта причин лишає підказку коду
    expect((await refused("no-right")).hint).toBe(
      agentError("command.forbidden", "").hint
    )
    // Запис, що стоїть, підказку причини не бере: спершу перевірити
    expect(
      agentError("command.forbidden", "", {
        error: { code: "command.forbidden", reason: "handler-reads-adopted" },
        fate: "unknown",
      }).hint
    ).toBe(agentError("command.forbidden", "", { fate: "unknown" }).hint)
  })

  // `shortage` відмови `ctx.reject` іде агенту в логічній формі, а
  // значення ключа `BigInt` — текстом, як у рядках успіху (`toJson`): інакше
  // `renderResult` кидав би на `JSON.stringify`.
  it("shortage з ключем bigint рендериться текстом цілого", async () => {
    const shortage = {
      register: { kind: "AccumulationRegister" as const, name: "Stock" },
      resource: "quantity",
      key: { batch: 9007199254740993n },
    }
    const f = fake({
      run: () =>
        new CommandFailure({
          code: "command.rejected",
          reason: "not-enough-stock",
          shortage,
        }),
    })
    const r = failed(
      await f.tools.call(claims, "write", { operations: [update(CLIENT)] })
    )
    const text = agentResultToMcp(r).content[0].text
    expect(JSON.parse(text).error).toEqual({
      code: "command.rejected",
      reason: "not-enough-stock",
      shortage: { ...shortage, key: { batch: "9007199254740993" } },
    })
  })

  it("помилка читання теж CommandFailure у результаті", async () => {
    const f = fake()
    f.reads.length = 0
    const r = failed(
      await createAgentToolCatalog({
        runtime: {
          catalog,
          read: async () => {
            throw new CommandFailure({ code: "command.forbidden" })
          },
          run: async () => {
            throw new Error("no")
          },
        } as unknown as CommandRuntime,
      }).call(claims, "read", { query: { object: CLIENT, id: ID } })
    )
    expect(r.code).toBe("command.forbidden")
    expect(r.outcome).toBe("ask_user")
    expect(r.fate).toBeUndefined()
  })
})

// Агент — одне правило від долі й коду (журнал «Сервер» §5.3 «Результат агента»).
describe("write fate", () => {
  const writeFailing = async (
    error: ConstructorParameters<typeof CommandFailure>[0]
  ) =>
    failed(
      await fake({ run: () => new CommandFailure(error) }).tools.call(
        claims,
        "write",
        { operations: [update(CLIENT)] }
      )
    )

  // Повторювані коди: за кодом вони дали б `retry`, тож `verify` тут — лише
  // від долі.
  it.each([
    ["applied", "command.unavailable"],
    ["applied", "command.retry-exhausted"],
    ["unknown", "command.unavailable"],
    ["unknown", "command.retry-exhausted"],
  ] as const)("%s з повторюваним %s дає verify", async (fate, code) => {
    const r = await writeFailing({ code, fate })
    expect(r.outcome).toBe("verify")
    expect(r.fate).toBe(fate)
  })

  it.each(RETRYABLE_CODES)(
    "not_applied з повторюваним %s дає retry",
    async (code) => {
      const r = await writeFailing({ code, fate: "not_applied" })
      expect(r.outcome).toBe("retry")
      expect(r.fate).toBe("not_applied")
    }
  )

  it("not_applied з неповторюваним кодом — за кодом, без retry", async () => {
    const r = await writeFailing({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(r.outcome).toBe("ask_user")
  })

  it("stale-client: not_applied — refresh, applied — verify", async () => {
    const refused = await writeFailing({
      code: "command.stale-client",
      fate: "not_applied",
    })
    expect(refused.outcome).toBe("refresh")
    const stands = await writeFailing({
      code: "command.stale-client",
      fate: "applied",
    })
    expect(stands.outcome).toBe("verify")
  })

  it("stale-client читання — refresh", async () => {
    const f = fake({
      read: () => {
        throw new CommandFailure({ code: "command.stale-client" })
      },
    })
    const r = failed(
      await f.tools.call(claims, "read", { query: { object: CLIENT, id: ID } })
    )
    expect(r.outcome).toBe("refresh")
    expect(r.fate).toBeUndefined()
  })

  // Спека журналу «Сервер» §5.3: поля немає — доказу немає.
  it("помилка запису без fate — unknown і verify", async () => {
    const r = await writeFailing({ code: "command.unavailable" })
    expect(r.fate).toBe("unknown")
    expect(r.outcome).toBe("verify")
  })

  // Чуже значення поля з повторюваним кодом дало б `retry` — дубль запису.
  it("помилка запису з fate поза WRITE_FATES — unknown і verify", async () => {
    const r = await writeFailing({
      code: "command.unavailable",
      fate: "maybe" as never,
    })
    expect(r.fate).toBe("unknown")
    expect(r.outcome).toBe("verify")
  })

  // Шов з рантаймом: долю ставить межа T3, а не фікстура тесту.
  it("відмова справжнього рантайму на записі — not_applied і результат за кодом", async () => {
    const { runtime } = await setup()
    const r = failed(
      await createAgentToolCatalog({ runtime }).call(claims, "write", {
        operations: [{ ...create, values: { ...create.values, ghost: 1 } }],
      })
    )
    expect(r.fate).toBe("not_applied")
    expect(r.outcome).toBe(AGENT_OUTCOMES[r.code])
    expect(r.outcome).not.toBe("verify")
  })

  it("помилка читання з повторюваним кодом — retry без fate", async () => {
    const f = fake({
      read: () => {
        throw new CommandFailure({ code: "command.unavailable" })
      },
    })
    const r = failed(
      await f.tools.call(claims, "read", { query: { object: CLIENT, id: ID } })
    )
    expect(r.outcome).toBe("retry")
    expect(r.fate).toBeUndefined()
  })

  // Перелік — цілим, а підказка каже виправити все разом: інакше агент
  // дізнавався б про причини по одній за виклик.
  const message = { uk: "Клієнт закритий", en: "The client is closed" }
  it.each<[string, CommandError, RegExp[], RegExp[]]>([
    [
      "with places and a text",
      {
        code: "command.rejected",
        problems: [
          { code: "fill.required", path: "code" },
          { code: "client-closed", path: "lines.2.qty", message },
        ],
      },
      [
        /rule of the application/,
        /lists the reasons found: correct every one of them together/,
        /`path` is an attribute/,
        /counts from zero/,
        /`message` is the text of the application/,
      ],
      [/the first of the reasons/],
    ],
    [
      "without a place, of a posting",
      {
        code: "command.rejected",
        operation: "post",
        problems: [{ code: "period-closed" }],
      },
      [/\[unpost, update\]/, /correct every one of them together/],
      [/`path`/, /`message`/],
    ],
    [
      "cut",
      {
        code: "command.rejected",
        problems: [{ code: "fill.required", path: "code" }],
        problemsTruncated: true,
      },
      [/lists the first of the reasons, there are more/],
      [/the reasons found/],
    ],
    ["without a list", { code: "command.rejected" }, [], [/error\.problems/]],
  ])("the problems of a refusal %s", (_, error, said, unsaid) => {
    const r = failureError(new CommandFailure(error), "not_applied")
    expect(r.error).toEqual(error)
    for (const pattern of said) expect(r.hint).toMatch(pattern)
    for (const pattern of unsaid) expect(r.hint).not.toMatch(pattern)
  })

  // Межа розміру відповіді — для читань: обрізаний перелік агент узяв би за повний.
  it("the longest list of problems reaches the agent whole", async () => {
    const long = { uk: "я".repeat(500), en: "a".repeat(500) }
    const problems = Array.from({ length: 100 }, (_, i) => ({
      code: "price-missing",
      path: `lines.${i}.qty`,
      message: long,
    }))
    const { error } = await writeFailing({
      code: "command.rejected",
      reason: "price-missing",
      problems,
      problemsTruncated: true,
      fate: "not_applied",
    })
    expect(error).toMatchObject({ problems, problemsTruncated: true })
  })

  // Код сам не каже, що робити: рядок таблиці обирає `reason` чи `operation`.
  it.each<[CommandError, RegExp[]]>([
    [
      {
        code: "command.rejected",
        reason: "fill.required",
        problems: [{ code: "fill.required", path: "code" }],
      },
      [
        /a required attribute is empty \(fill\.required\)/,
        /text of spaces counts as empty/,
        /Give each attribute named in `error\.problems` a value/,
      ],
    ],
    [
      {
        code: "command.rejected",
        reason: "fill.required-on-post",
        operation: "post",
        problems: [{ code: "fill.required-on-post", path: "contract" }],
      },
      [
        /posting requires is empty \(fill\.required-on-post\)/,
        /save the document without posting it/,
        /\[unpost, update\]/,
      ],
    ],
    [
      { code: "command.rejected", reason: "shortage", operation: "post" },
      [/could not be posted/, /reason is in the error/, /\[unpost, update\]/],
    ],
    [
      { code: "command.forbidden", reason: "no-right", operation: "post" },
      [
        /Nothing was saved: the right `post` .* is missing/,
        /Posting a document needs it/,
        /update of a posted document .* needs update, unpost and post/,
        /Ask the user to get the permission/,
      ],
    ],
    [
      { code: "command.forbidden", reason: "no-right", operation: "unpost" },
      [
        /Nothing was saved: the right `unpost` .* is missing/,
        /Unposting a document needs it/,
        /marking a posted document for deletion needs it too/,
        /update of a posted document needs update, unpost and post/,
        /Ask the user to get the permission/,
      ],
    ],
    [
      { code: "command.invalid", reason: "reopen-without-post" },
      [/\[unpost, update\]/, /\[unpost, update, markDeletion\]/],
    ],
    [
      { code: "command.invalid", reason: "posting-in-progress" },
      [/its own posting event/, /beforeWrite/, /movement query/],
    ],
    // Запис регістра версії рядка не має: «надішли з поточною версією» завело б
    // агента в коло.
    [
      { code: "command.conflict", reason: "fields", operation: "write" },
      [
        /Read them again/,
        /new `expected`/,
        /every record under `filter`/,
        /`continuation\.offset` after a `truncated` page/,
        /`error\.operationIndex`/,
      ],
    ],
    [
      { code: "command.forbidden", reason: "skipped", operation: "write" },
      [/Read the records again/, /new `expected`/, /refused again, ask/],
    ],
  ])("точна підказка %j", async (error, parts) => {
    const r = await writeFailing({ ...error, fate: "not_applied" })
    for (const part of parts) expect(r.hint).toMatch(part)
    expect(r.outcome).toBe(AGENT_OUTCOMES[error.code])
  })

  it.each<[CommandError, CommandError]>([
    [
      { code: "command.rejected", reason: "post", operation: "unpost" },
      { code: "command.rejected" },
    ],
    [
      { code: "command.forbidden", operation: "update" },
      { code: "command.forbidden" },
    ],
    [
      { code: "command.invalid", reason: "posted", operation: "post" },
      { code: "command.invalid" },
    ],
    [
      { code: "command.conflict", reason: "version" },
      { code: "command.conflict" },
    ],
    [
      { code: "command.forbidden", reason: "no-right", operation: "write" },
      { code: "command.forbidden" },
    ],
    [
      { code: "command.forbidden", reason: "skipped" },
      { code: "command.forbidden" },
    ],
  ])("підказка %j — загальна підказка коду", async (error, plain) => {
    const [exact, common] = [
      await writeFailing({ ...error, fate: "not_applied" }),
      await writeFailing({ ...plain, fate: "not_applied" }),
    ]
    expect(exact.hint).toBe(common.hint)
  })

  // Рядок об'єкта має версію: порада запису регістра тут завела б не туди.
  it("конфлікт об'єкта радить поточну версію рядка", async () => {
    const r = await writeFailing({
      code: "command.conflict",
      reason: "version",
      fate: "not_applied",
    })
    expect(r.hint).toMatch(/current version/)
    // Чужий об'єкт змінив код застосунку: перечитувати свій рядок марно.
    expect(r.hint).toMatch(/not the object of your call.*repeat your call/)
    expect(r.hint).not.toMatch(/`expected`/)
  })

  it("підказка проведення не перекриває `verify`", async () => {
    const r = await writeFailing({
      code: "command.rejected",
      operation: "post",
      fate: "unknown",
    })
    expect(r.hint).toMatch(/may or may not have been saved/)
  })

  it.each(["command.unavailable", "command.internal"] as const)(
    "unknown на %s — підказка з чотирьох частин",
    async (code) => {
      const r = await writeFailing({ code, fate: "unknown" })
      expect(r.hint).toMatch(/may or may not have been saved/)
      expect(r.hint).toMatch(/blind retry may duplicate/)
      expect(r.hint).toMatch(/Read the affected objects by key/)
      expect(r.hint).toMatch(/a register have no id: by the attributes of/)
      expect(r.hint).toContain(code)
      expect(r.hint).toMatch(/requestId/)
    }
  )

  it("applied — підказка «запис стоїть: прочитай, не повторюй»", async () => {
    const r = await writeFailing({ code: "command.internal", fate: "applied" })
    expect(r.hint).toMatch(/write is saved/)
    expect(r.hint).toMatch(/Do not repeat the call/)
    expect(r.hint).toMatch(/Read the affected objects by key/)
    expect(r.hint).toMatch(/a register have no id: by the attributes of/)
    expect(r.hint).toContain("command.internal")
    expect(r.hint).toMatch(/requestId/)
  })

  // Межа ядра: `toJson` після `run` кидає — запис стоїть.
  it("виняток після run у ядрі — command.internal з applied", async () => {
    const throwing = {
      operations: [
        {
          row: {
            get ref(): string {
              throw new Error("boom secret")
            },
          },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [],
      epoch: "e",
    } as unknown as CommandResult
    const f = fake({ run: () => throwing })
    const r = failed(
      await f.tools.call(claims, "write", { operations: [update(CLIENT)] })
    )
    expect(r.code).toBe("command.internal")
    expect(r.fate).toBe("applied")
    expect(r.outcome).toBe("verify")
    expect(JSON.stringify(r)).not.toContain("boom secret")
    expect(f.runs).toHaveLength(1)
  })

  // Межа шару інструментів: `execute` повернув значення, а рендер кидає.
  it("виняток після execute у шарі інструментів — command.internal з applied", async () => {
    const core = {
      execute: async () => ({
        rows: [{ ref: 1n }],
        changes: [],
        epoch: "e",
      }),
    } as unknown as AgentCore
    const call = createToolCaller({
      core,
      catalog: () => catalog,
      maxResultChars: 44_000,
    })
    const r = failed(
      await call(claims, "remove", { operations: [mark(CLIENT)] })
    )
    expect(r.code).toBe("command.internal")
    expect(r.fate).toBe("applied")
    expect(r.outcome).toBe("verify")
  })
})

// Інваріант долі (спека журналу «Сервер» §5.3): кожна помилка інструмента
// запису несе `fate`, а `outcome` — від долі й `isRetryable` T0. Тут — шляхи
// шару інструментів; виняток поза шаром і відмова контексту йдуть через
// `callCatalog` у `shell/mcp/__tests__/entry.test.ts`.
describe("every write-tool error carries fate", () => {
  it("the write tools are write and remove", () => {
    expect(WRITE_TOOLS).toEqual(["write", "remove"])
  })

  const inputs: Record<string, unknown> = {
    write: { operations: [update(CLIENT)] },
    remove: { operations: [mark(CLIENT)] },
  }
  const callerOver = (core: Partial<AgentCore>) =>
    createToolCaller({
      core: core as AgentCore,
      catalog: () => catalog,
      maxResultChars: 44_000,
    })
  const throwing = (error: unknown) =>
    callerOver({
      execute: async () => {
        throw error
      },
    })

  type Row = [
    string,
    () => ReturnType<typeof createToolCaller>,
    "invalid" | "valid",
    { code: string; fate: WriteFate; outcome: AgentOutcome },
  ]
  const rows: Row[] = [
    [
      "invalid input",
      () => throwing(new Error("execute must not be reached")),
      "invalid",
      {
        code: "catalog.invalid-input",
        fate: "not_applied",
        outcome: "fix_input",
      },
    ],
    [
      "CommandFailure not_applied, retryable code",
      () =>
        throwing(
          new CommandFailure({ code: "command.busy", fate: "not_applied" })
        ),
      "valid",
      { code: "command.busy", fate: "not_applied", outcome: "retry" },
    ],
    [
      "CommandFailure not_applied, code without retry",
      () =>
        throwing(
          new CommandFailure({ code: "command.conflict", fate: "not_applied" })
        ),
      "valid",
      { code: "command.conflict", fate: "not_applied", outcome: "fix_input" },
    ],
    [
      "CommandFailure applied, retryable code",
      () =>
        throwing(new CommandFailure({ code: "command.busy", fate: "applied" })),
      "valid",
      { code: "command.busy", fate: "applied", outcome: "verify" },
    ],
    [
      "CommandFailure without fate, retryable code",
      () => throwing(new CommandFailure({ code: "command.unavailable" })),
      "valid",
      { code: "command.unavailable", fate: "unknown", outcome: "verify" },
    ],
    [
      "AgentWriteRefused",
      () => throwing(new AgentWriteRefused(RIGHTS)),
      "valid",
      {
        code: "catalog.rights-write-refused",
        fate: "not_applied",
        outcome: "ask_user",
      },
    ],
    [
      "AgentUnknownObject from execute",
      () => throwing(new AgentUnknownObject(CLIENT)),
      "valid",
      {
        code: "catalog.unknown-object",
        fate: "not_applied",
        outcome: "fix_input",
      },
    ],
    [
      "a result that cannot be built after execute",
      () =>
        callerOver({
          execute: async () => ({
            rows: [{ ref: 1n }],
            changes: [],
            epoch: "e",
          }),
        }),
      "valid",
      { code: "command.internal", fate: "applied", outcome: "verify" },
    ],
  ]

  it.each(
    WRITE_TOOLS.flatMap((tool) =>
      rows.map(
        ([label, caller, input, expected]) =>
          [tool, label, caller, input, expected] as const
      )
    )
  )("%s: %s", async (tool, _, caller, input, expected) => {
    const r = failed(
      await caller()(
        claims,
        tool,
        input === "invalid" ? { bogus: 1 } : inputs[tool]
      )
    )
    expectWriteFate(r, expected)
  })

  // Читання долі не несе: доля невідомого об'єкта — лише на записі.
  it("describe of an unknown object carries no fate", async () => {
    const r = failed(
      await callerOver({
        describe: () => {
          throw new AgentUnknownObject(CLIENT)
        },
      })(claims, "describe", { object: CLIENT })
    )
    expect(r.code).toBe("catalog.unknown-object")
    expect(r.fate).toBeUndefined()
    expect(r.outcome).toBe("fix_input")
  })
})

describe("MCP presentation (Р-F3-10)", () => {
  // Кожне необов'язкове поле (`truncated`, `continuation`, `hint`) має бути
  // і в `structuredContent`, і в тексті: клієнти показують моделі різні частини.
  async function results(): Promise<[string, AgentToolSuccess][]> {
    const page = fake({
      maxResultChars: 1500,
      read: () => ({
        rows: Array.from({ length: 30 }, (_, i) => ({
          ref: `id-${i}`,
          code: "x".repeat(100),
        })),
      }),
    })
    const cutWrite = fake({
      maxResultChars: 300,
      run: () => ({
        operations: Array.from({ length: 10 }, (_, i) => ({
          row: { ref: `id-${i}`, version: 2, code: "x".repeat(200) },
          previousVersion: 1,
          writtenVersion: 2,
        })),
        changes: [],
        epoch: "e",
      }),
    })
    return [
      [
        "describe",
        ok(await fake().tools.call(claims, "describe", { object: CLIENT })),
      ],
      [
        "cut read",
        ok(
          await page.tools.call(claims, "read", {
            query: { object: CLIENT, limit: 30 },
          })
        ),
      ],
      [
        "cut write",
        ok(
          await cutWrite.tools.call(claims, "write", { operations: [createOp] })
        ),
      ],
    ]
  }

  it("успіх: structuredContent — об'єкт результату, content — його повний текст", async () => {
    for (const [label, r] of await results()) {
      const mcp = agentResultToMcp(r)
      expect(mcp.isError, label).toBeUndefined()
      expect(mcp.structuredContent, label).toEqual(r)
      const text = mcp.content[0].text
      for (const [key, value] of Object.entries(mcp.structuredContent!))
        expect(text, `${label}: ${key}`).toContain(
          JSON.stringify({ [key]: value }).slice(1, -1)
        )
      expect(JSON.parse(text), label).toEqual(r)
    }
    const cut = (await results()).filter(([l]) => l.startsWith("cut"))
    for (const [, r] of cut) {
      expect(r.truncated).toBe(true)
      expect(r.hint).toBeDefined()
    }
    expect(cut[0]![1].continuation).toBeDefined()
  })

  it("помилка: isError, лише content з code, message, hint, outcome", async () => {
    const r = failed(
      await fake().tools.call(claims, "describe", {
        object: { kind: "Catalog", name: "Ghost" },
      })
    )
    const mcp = agentResultToMcp(r)
    expect(mcp.isError).toBe(true)
    expect(mcp.structuredContent).toBeUndefined()
    const parsed = JSON.parse(mcp.content[0].text)
    expect(parsed).toMatchObject({
      code: r.code,
      message: r.message,
      hint: r.hint,
      outcome: r.outcome,
    })
  })
})

describe("the call context of the host boundary", () => {
  const CONTEXT = { requestId: "host-req-7" }

  it("every runtime.call of the tool carries the requestId of the context", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const tools = createAgentToolCatalog({ runtime })
    ok(await tools.call(claims, "write", { operations: [create] }, CONTEXT))
    const calls = recordsOf(log)
      .map((r) => r.event)
      .filter((e) => e.name === "runtime.call")
    // Порожнє порівняння нічого не довело б.
    expect(calls.length).toBeGreaterThan(0)
    for (const event of calls) expect(event.requestId).toBe("host-req-7")
  })

  it("without a context the runtime makes its own requestId per call", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const tools = createAgentToolCatalog({ runtime })
    ok(await tools.call(claims, "write", { operations: [create] }))
    const ids = recordsOf(log)
      .map((r) => r.event)
      .filter((e) => e.name === "runtime.call")
      .map((e) => e.requestId)
    expect(ids.length).toBeGreaterThan(0)
    expect(ids).not.toContain("host-req-7")
  })

  it("an invalid context is a command.invalid result and no runtime call", async () => {
    const seen: unknown[] = []
    const runtime = {
      catalog,
      run: () => {
        throw new Error("run must not be reached")
      },
      withRequest(context: unknown) {
        seen.push(context)
        throw new CommandFailure({
          code: "command.invalid",
          reason: "request-id",
        })
      },
    } as unknown as CommandRuntime
    const tools = createAgentToolCatalog({ runtime })
    const r = failed(
      await tools.call(
        claims,
        "write",
        { operations: [createOp] },
        { requestId: "has space" }
      )
    )
    expect(r.code).toBe("command.invalid")
    expect(r.error?.reason).toBe("request-id")
    expect(r.fate).toBe("not_applied")
    expect(seen).toEqual([{ requestId: "has space" }])
    const read = failed(
      await tools.call(
        claims,
        "read",
        { query: { object: CLIENT, id: ID } },
        { requestId: "has space" }
      )
    )
    expect(read.code).toBe("command.invalid")
    expect(read.fate).toBeUndefined()
  })

  it("agentResultToMcp puts the requestId in _meta and in an error", () => {
    const error = failedOf()
    const mcp = agentResultToMcp(error, "r-1")
    expect(mcp._meta).toEqual({ "simetra/requestId": "r-1" })
    expect(JSON.parse(mcp.content[0].text)).toMatchObject({ requestId: "r-1" })
    expect(agentResultToMcp({ state: "done" })._meta).toBeUndefined()
  })
})

function failedOf(): AgentToolError {
  return agentError("catalog.unknown-tool", "x")
}
