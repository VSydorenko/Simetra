/**
 * Ратчет «поле без споживача» (спека П2 §8.6): кожне поле метамоделі читає
 * стадія компілятора, кодоген або читач моделі в T2/T3 (межа звірки
 * `engineScope`). Тест живе поза `src/compiler`: лінт-зона T1 не дає тестам
 * компілятора імпортувати T2. Читання записується лише для ключів, які є в
 * даних: нове необов'язкове поле мусить бути й у фікстурі kitchen-sink,
 * інакше ратчет червоний, хоч читач є.
 */
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  KIND_REGISTRY,
  METADATA_KINDS,
  localizedStringSchema,
  projectSchema,
} from "simetra/model"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  emitEntityTypes,
  localize,
} from "simetra/compiler"
import { engineScope } from "simetra/schema"
// Внутрішній шов компілятора: з `simetra/compiler` навмисно не експортується.
import { readFiles, runStages } from "../src/compiler/pipeline"
import type { FilesStageResult } from "../src/compiler/stages/files"
import { kitchenSink } from "../src/compiler/__tests__/fixtures/kitchen-sink"

/**
 * Хеш — не споживач значення: канонічний знімок копіює `data` і `project`
 * цілком, тож під записом він «прочитав» би кожне наявне поле, і ратчет ловив
 * би лише поля, яких валідна модель не має взагалі. Синхронна частина
 * `modelHash` (знімок і канонізація) іде до першого `await`, тож пауза її
 * накриває повністю.
 */
const recording = vi.hoisted(() => ({ paused: false }))
vi.mock("../src/compiler/canonical", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/compiler/canonical")>()
  return {
    ...actual,
    modelHash: (model: Parameters<typeof actual.modelHash>[0]) => {
      recording.paused = true
      try {
        return actual.modelHash(model)
      } finally {
        recording.paused = false
      }
    },
  }
})

/** Сегмент шляху для ключа запису (`z.record`): ключі задає автор файлу. */
const ANY_KEY = "*"

/**
 * Шляхи без споживача за призначенням. Кожен — з причиною; новий рядок тут —
 * рішення архітектора, а не спосіб позеленити тест.
 */
const EXCEPTIONS: Record<string, string> = Object.fromEntries([
  // Підказка редактору — шлях до JSON Schema файлу, не модель: компілятор її
  // не читає, а канонічний знімок відкидає свідомо.
  ["project.$schema", "editor hint"],
  ...METADATA_KINDS.map((kind) => [`${kind}.$schema`, "editor hint"]),
  // `kind` і `name` споживає стадія 1, до шва: вона звіряє вид з текою й
  // копіює вид та ім'я в `ParsedObject`, а наступні стадії читають копію, яку
  // Proxy не бачить. Перелік — з реєстру видів, щоб новий вид не випав.
  ...Object.values(KIND_REGISTRY).flatMap(({ kind }) => [
    [`${kind}.kind`, "read by stage 1"],
    [`${kind}.name`, "read by stage 1"],
  ]),
  // Схема `access` спільна для видів, а регістр мапить доступ лише на свій
  // вимір (спека прав §5.2): шлях на регістрі — завжди `rights.register-access-dimension`,
  // тож валідна модель його не має. Форму шляху ратчет бачить на об'єктах
  // (`Item`, `Sale`).
  [
    "AccumulationRegister.access.ref",
    "register path is an error (спека прав §5.2)",
  ],
  [
    "InformationRegister.access.ref",
    "register path is an error (спека прав §5.2)",
  ],
  // Об'єктна форма `publicRead` спільна для видів з RLS, але вид без команд
  // (`commandWrites`) відмовляє їй правилом `rights.public-read-published-kind`,
  // а вид без факту `conditionalPublicRead` (шапку тримає незмінність) —
  // `-immutable`, тож валідна модель шляху не має. Форму ратчет бачить на
  // довіднику (`Partner`); список — з реєстру, а не вручну.
  ...Object.values(KIND_REGISTRY)
    .filter(
      ({ commandWrites, conditionalPublicRead }) =>
        !commandWrites || conditionalPublicRead === false
    )
    .flatMap(({ kind }) =>
      ["role", "published"].map((field) => [
        `${kind}.publicRead.${field}`,
        "rights.public-read-published-kind or -immutable: no conditional publicRead on this kind",
      ])
    ),
  // `load` — подання (`docs/architecture/data-read.md` «Запит читання»): реквізит ТЧ лінивим не буває, а
  // реквізит регістра `load` не задає зовсім — регістр у каталозі рантайму
  // лише читається, лінивих колонок не має (`docs/architecture/registers.md`
  // «Каталог рантайму»). Обидва тримає схема (до шва); виняток регістрів
  // знімуть разом із правилом `attribute.load-not-allowed`.
  ...["Catalog", "Document"].map((kind) => [
    `${kind}.tabularSections.attributes.load`,
    "a tabular section attribute is always eager",
  ]),
  // Регістр накопичення читається серверним читанням, але лишається
  // лише читаним: запису й `load`/`maxBytes` атрибута каталог не несе. Регістр
  // відомостей у каталог не входить (зрізи — поза М6), причина лишається старою.
  ...[
    ["AccumulationRegister", "a register in the catalog is read-only"],
    [
      "InformationRegister",
      "a register attribute cannot set load: registers are not in the runtime catalog yet",
    ],
  ].map(([kind, reason]) => [`${kind}.attributes.load`, reason]),
  // `maxBytes` — той самий випадок, що `load` регістра: правило
  // `attribute.max-bytes-not-allowed` знімуть разом із цим винятком.
  ...[
    ["AccumulationRegister", "a register in the catalog is read-only"],
    [
      "InformationRegister",
      "a register attribute cannot set maxBytes: registers are not in the runtime catalog yet",
    ],
  ].map(([kind, reason]) => [`${kind}.attributes.maxBytes`, reason]),
  // `principals` (спека М9 §5.2) — лише профіль `postgres`, а kitchen sink
  // працює на `supabase`, де ключ — помилка `principals.profile`; другої
  // фікстури ратчет не має. Строки ключів читають функції ключів лише на
  // `postgres`.
  ["project.principals", "principals.profile on the supabase kitchen sink"],
  ["project.principals.keyExpiresInDays", "read by principal keys"],
  ["project.principals.entryKeyExpiresInHours", "read by principal keys"],
])

/** Причина винятку подання й підсистем: споживач — UI-2 (спека UI-1 Р-UI1-1). */
const UI2_REASON = "consumer: UI-2 #474 (§5.2)"

/**
 * Шляхи подання (від `presentation`), які вже читає стадія 2 UI-1 (id вкладених
 * елементів, посилання за іменем і на об'єкти, повтор `field`): з винятку вони
 * виходять на кожному виді з фактом `presentation`, тож перестане читач на
 * будь-якому — ратчет почервоніє. Подання, якого фікстура виду не має,
 * прищеплює `graftPresentation`. `*` — ключ запису.
 */
const PRESENTATION_READ: readonly string[] = [
  "",
  ".commands",
  ".commands.action",
  ".commands.id",
  ".form",
  ".form.elements",
  ".form.elements.attribute",
  ".form.elements.component",
  ".form.elements.id",
  ".form.elements.type",
  ".form.elements.visibleWhen",
  ".form.elements.visibleWhen.attribute",
  ".list",
  ".list.columns",
  ".list.filterFields",
  ".list.groupBy",
  ".list.sort",
  ".list.sort.attribute",
  ".list.variants",
  ".list.variants.columns",
  ".list.variants.filter",
  ".list.variants.filter.attribute",
  ".list.variants.id",
]
/** Те саме для елементів, що живуть лише в об'єкта з табличними частинами. */
const PRESENTATION_READ_TABULAR: readonly string[] = [
  ".form.elements.children",
  ".form.elements.children.attribute",
  ".form.elements.children.type",
  ".form.elements.section",
]
const STAGE2_READ: readonly string[] = [
  ...Object.values(KIND_REGISTRY)
    .filter(({ presentation }) => presentation === true)
    // Шляхи ТЧ читає стадія 2 у видів з ТЧ — за фактом реєстру, не за іменем виду.
    .flatMap(({ kind, tabularSectionColumns }) =>
      [
        ...PRESENTATION_READ,
        ...(tabularSectionColumns !== undefined
          ? PRESENTATION_READ_TABULAR
          : []),
      ].map((suffix) => `${kind}.presentation${suffix}`)
    ),
  "InterfaceComponent.parameters",
  "InterfaceComponent.parameters.*",
  "InterfaceComponent.parameters.*.ref",
  "InterfaceComponent.parameters.*.ref.kind",
  "InterfaceComponent.parameters.*.ref.name",
  "InterfaceComponent.readQueries",
  "InterfaceComponent.readQueries.keyAttribute",
  "InterfaceComponent.readQueries.object",
  "InterfaceComponent.readQueries.object.kind",
  "InterfaceComponent.readQueries.object.name",
  "Subsystem.items",
  "Subsystem.items.object",
  "Subsystem.items.object.kind",
  "Subsystem.items.object.name",
  "Subsystem.items.subsystem",
  "Subsystem.items.subsystem.kind",
  "Subsystem.items.subsystem.name",
  "Subsystem.items.type",
]

/** Префікси шляхів, чий споживач — UI-2: з реєстру видів, не вручну. */
const UI2_PREFIXES: readonly string[] = [
  ...Object.values(KIND_REGISTRY)
    .filter(({ presentation }) => presentation === true)
    .map(({ kind }) => `${kind}.presentation`),
  "project.interface",
  "InterfaceComponent",
  "Subsystem",
]

/** Ознаки реквізиту, які UI-2 читає каталогом елементів (Р-UI1-3). */
const UI2_ATTRIBUTE_FLAGS: readonly string[] = [
  ...Object.values(KIND_REGISTRY)
    .filter(({ presentation }) => presentation === true)
    .flatMap(({ kind, columnFields }) =>
      columnFields.map((field) => `${kind}.${field}`)
    ),
].flatMap((base) => [`${base}.offerToUser`, `${base}.filledByCode`])

/**
 * Виняток Р-UI1-1, виведений зі схем за префіксом: поле, додане пізніше під
 * префіксом, потрапляє під виняток саме, а не лишається непоміченим. Шлях,
 * який читає стадія 2, виняток не покриває.
 */
function ui2Exception(path: string): string | undefined {
  if (UI2_ATTRIBUTE_FLAGS.includes(path)) return UI2_REASON
  const underPrefix = UI2_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}.`)
  )
  if (!underPrefix) return undefined
  return STAGE2_READ.some((read) => covers(read, path)) ? undefined : UI2_REASON
}

/**
 * Усі шляхи полів схеми з її Zod-форми: ключі об'єктів на кожній глибині,
 * масиви прозорі (шлях елемента — шлях масиву), ключ запису — `*`, гілки
 * об'єднання — усі. Локалізований рядок — лист: споживач бере текст однієї
 * мови з запасною, тож прочитане поле й є споживанням; розпізнається за
 * тотожністю схеми, а не за іменем ключа.
 */
function schemaPaths(
  schema: z.core.$ZodType,
  prefix: string,
  ancestors: ReadonlySet<z.core.$ZodType> = new Set()
): string[] {
  if (schema === localizedStringSchema) return []
  // Рекурсивна схема (геттер у формі, `z.lazy`) повертається до себе: охорона
  // за предками обходить кожну гілку скінченно, глибші шляхи читає той самий
  // шлях без повторного входу.
  if (ancestors.has(schema)) return []
  const seen = new Set(ancestors).add(schema)
  const def = schema._zod.def as unknown as {
    type: string
    shape?: Record<string, z.core.$ZodType>
    innerType?: z.core.$ZodType
    element?: z.core.$ZodType
    valueType?: z.core.$ZodType
    options?: z.core.$ZodType[]
    in?: z.core.$ZodType
    out?: z.core.$ZodType
    getter?: () => z.core.$ZodType
  }
  switch (def.type) {
    case "object":
      return Object.entries(def.shape ?? {}).flatMap(([key, child]) => {
        const path = `${prefix}.${key}`
        return [path, ...schemaPaths(child, path, seen)]
      })
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
    case "prefault":
      return schemaPaths(def.innerType!, prefix, seen)
    case "array":
      return schemaPaths(def.element!, prefix, seen)
    case "record": {
      const path = `${prefix}.${ANY_KEY}`
      return [path, ...schemaPaths(def.valueType!, path, seen)]
    }
    case "union":
      return def.options!.flatMap((option) => schemaPaths(option, prefix, seen))
    // `z.preprocess` — труба з перетворенням на вході: поля несе вихід.
    case "pipe":
      return [
        ...schemaPaths(def.in!, prefix, seen),
        ...schemaPaths(def.out!, prefix, seen),
      ]
    case "lazy":
      return schemaPaths(def.getter!(), prefix, seen)
    default:
      return []
  }
}

function allSchemaPaths(): string[] {
  return [
    ...new Set([
      ...schemaPaths(projectSchema, "project"),
      ...METADATA_KINDS.flatMap((kind) =>
        schemaPaths(KIND_REGISTRY[kind].schema, kind)
      ),
    ]),
  ]
}

function requiredPaths(): string[] {
  return allSchemaPaths()
    .filter((path) => !(path in EXCEPTIONS) && ui2Exception(path) === undefined)
    .sort()
}

/** Ключ-приманка, якого схема не має і жоден споживач не читає. */
const BAIT = "zzUnread"

/**
 * Впорскує приманку в кожен вкладений об'єкт розібраних даних, що за схемою є
 * об'єктом із полями (має підшляхи, і це не запис), і повертає шляхи схеми
 * впорскувань. Позиції беруться з обходу фікстури за формою схеми, а не з
 * ручного переліку: нова вкладена форма в kitchen-sink потрапляє сюди сама.
 * Запис (`z.record`) — не позиція, але його значення-об'єкти — так; ключ
 * запису в шляху схеми — `*`. Локалізований рядок підшляхів не має — лист.
 */
function injectBaitEverywhere(stage1: FilesStageResult): string[] {
  const known = allSchemaPaths()
  const isRecord = (path: string) => known.includes(`${path}.${ANY_KEY}`)
  const hasFields = (path: string) =>
    !isRecord(path) && known.some((k) => k.startsWith(`${path}.`))
  const injected = new Set<string>()
  const visit = (value: unknown, path: string) => {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, path))
      return
    }
    if (typeof value !== "object" || value === null) return
    const record = value as Record<string, unknown>
    for (const [key, child] of Object.entries(record)) {
      visit(child, `${path}.${isRecord(path) ? ANY_KEY : key}`)
    }
    if (hasFields(path)) {
      record[BAIT] = "control"
      injected.add(`${path}.${BAIT}`)
    }
  }
  visit(stage1.project, "project")
  stage1.objects.forEach((object) => visit(object.data, object.kind))
  return [...injected].sort()
}

/**
 * Proxy, що записує кожне прочитане поле як `<корінь>.<поле>.<підполе>`:
 * індекс масиву в шлях не входить, тож елементи масиву пишуть шлях самого
 * масиву. Методи прототипу (`map`, `length`) не є полями й не пишуться.
 *
 * Spread реквізиту з подальшим читанням копії за іменем — справжнє
 * споживання: spread іде через `get`, тож Proxy його бачить.
 */
function recorder(reads: Set<string>) {
  const proxies = new WeakMap<object, unknown>()
  const wrap = <T>(value: T, path: string): T => {
    if (typeof value !== "object" || value === null) return value
    const cached = proxies.get(value)
    if (cached !== undefined) return cached as T
    const proxy = new Proxy(value, {
      get(target, key) {
        const child: unknown = Reflect.get(target, key)
        if (typeof key !== "string" || !Object.hasOwn(target, key)) {
          return child
        }
        if (Array.isArray(target)) {
          return key === "length" ? child : wrap(child, path)
        }
        const childPath = `${path}.${key}`
        if (!recording.paused) reads.add(childPath)
        return wrap(child, childPath)
      },
    })
    proxies.set(value, proxy)
    return proxy
  }
  return wrap
}

/** Прочитаний шлях покриває шлях схеми, де `*` — будь-який ключ запису. */
function covers(schemaPath: string, readPath: string): boolean {
  const expected = schemaPath.split(".")
  const actual = readPath.split(".")
  return (
    expected.length === actual.length &&
    expected.every((segment, i) => segment === ANY_KEY || segment === actual[i])
  )
}

/**
 * Фікстура має подання лише в `Document`; щоб читачі стадії 2 вправлялися на
 * кожному виді з фактом `presentation`, копія подання документа прищеплюється
 * довіднику `Item` і таблиці `Crew` (імена реквізитів і ТЧ — з їхніх даних).
 */
const hasPresentation = (data: unknown) =>
  typeof data === "object" && data !== null && "presentation" in data

function graftPresentation(stage1: FilesStageResult): void {
  const sale = stage1.objects.find(
    (o) => o.kind === "Document" && hasPresentation(o.data)
  )!
  const source = JSON.stringify(
    (sale.data as { presentation: unknown }).presentation
  )
  const graft = (
    kind: string,
    name: string,
    group: string,
    replacements: Record<string, string>,
    adjust: (presentation: Record<string, unknown>) => void = () => {}
  ) => {
    let text = source
    for (const [from, to] of Object.entries(replacements)) {
      text = text.replaceAll(`"${from}"`, `"${to}"`)
    }
    // Id вкладених елементів — один глобальний простір: копія бере свій.
    text = text.replace(/"([0-9a-f]{8})(-[0-9a-f-]{27})"/g, `"${group}$2"`)
    const target = stage1.objects.find(
      (o) => o.kind === kind && o.name === name
    )!
    const presentation = JSON.parse(text) as Record<string, unknown>
    adjust(presentation)
    ;(target.data as Record<string, unknown>).presentation = presentation
  }
  graft("Catalog", "Item", "c0000001", {
    saleItem: "itemItem",
    saleNote: "itemNote",
    saleAmount: "itemAmount",
    goods: "barcodes",
    item: "barcodeSku",
    qty: "barcodeNote",
    number: "code",
    date: "description",
  })
  graft(
    "CustomTable",
    "Crew",
    "c0000002",
    {
      saleItem: "account",
      saleNote: "isActive",
      saleAmount: "userRoot",
      number: "id",
      date: "account",
    },
    (presentation) => {
      // Таблиця без ТЧ: елемента `table` і власних дій тут немає.
      const form = presentation.form as { elements: { type: string }[] }
      form.elements = form.elements.filter((e) => e.type !== "table")
      presentation.commands = [
        { ...(presentation.commands as object[])[0], action: "read" },
      ]
    }
  )
}

/**
 * Прогін компілятора й кодогену під записом. `tamper` змінює розібрані дані
 * до запису — для контрольних полів, які ніхто не читає, — і повертає їхні
 * шляхи схеми, щоб ті теж увійшли до перевірки.
 */
async function unreadPaths(
  tamper: (stage1: FilesStageResult) => readonly string[] = () => []
): Promise<string[]> {
  const stage1 = readFiles(kitchenSink())
  graftPresentation(stage1)
  const extraPaths = tamper(stage1)
  const reads = new Set<string>()
  const wrap = recorder(reads)
  const recorded: FilesStageResult = {
    ...stage1,
    project: wrap(stage1.project, "project"),
    objects: stage1.objects.map((object) => ({
      ...object,
      data: wrap(object.data, object.kind),
    })),
  }

  const result = await runStages(recorded)
  expect(
    result.diagnostics
      .filter((d) => d.severity === "error")
      .map(
        (d) => `${d.file}${d.pointer}: ${d.code} ${localize(d, "en").message}`
      )
  ).toEqual([])
  const model = result.model!
  emitEntityTypes(model)
  // Каталог рантайму — проєкція моделі для T3 і клієнта: поле подання, яке
  // читає лише він (`maxBytes`), має споживача саме тут.
  buildRuntimeCatalog(model)
  await engineScope(model)
  recording.paused = true
  try {
    canonicalSnapshot(model)
  } finally {
    recording.paused = false
  }

  const readPaths = [...reads]
  return [...requiredPaths(), ...extraPaths].filter(
    (path) => !readPaths.some((readPath) => covers(path, readPath))
  )
}

// Прохід без приманок — один на файл: обидва кейси нижче звіряються з ним, а
// кожен прохід — повна компіляція kitchen sink, і дві в одному кейсі під
// паралельним `pnpm test` упирались у таймаут.
let baseline: Promise<string[]> | undefined
const baselinePaths = () => (baseline ??= unreadPaths())

describe("field ratchet", () => {
  it("schema paths come from the Zod shapes, nested and union branches included", () => {
    const paths = requiredPaths()
    expect(paths).toContain("project.scopeKinds.title")
    expect(paths).not.toContain("project.scopeKinds.title.uk")
    expect(paths).toContain("project.scopeKinds.root.external.column")
    expect(paths).toContain("Document.posting.movements.fields.*")
    expect(paths).toContain("CustomTable.indexes.keys.expression")
    expect(paths).toContain(
      "Catalog.tabularSections.standardAttributeOverrides.*.description"
    )
  })

  it("walks the recursive form: nested element paths are listed, once per ancestor", () => {
    const paths = allSchemaPaths()
    expect(paths).toContain("Document.presentation.form.elements.type")
    expect(paths).toContain("Document.presentation.form.elements.children")
    expect(paths).toContain(
      "Document.presentation.form.elements.children.attribute"
    )
    expect(paths).toContain(
      "Document.presentation.form.elements.children.children"
    )
  })

  it("walks a lazy schema once per ancestor: a field inside it is a schema path", () => {
    type Node = { name: string; added?: string; next?: Node }
    const build = (extra: boolean) => {
      const node: z.ZodType<Node> = z.strictObject({
        name: z.string(),
        ...(extra ? { added: z.string().optional() } : {}),
        next: z.lazy(() => node).optional(),
      }) as unknown as z.ZodType<Node>
      return z.strictObject({ root: z.lazy(() => node) })
    }
    expect(schemaPaths(build(false), "T")).toEqual([
      "T.root",
      "T.root.name",
      "T.root.next",
    ])
    // Нове поле всередині lazy-схеми ратчет бачить — інакше воно лишилося б
    // поза переліком і ніколи не почервонило тест.
    expect(schemaPaths(build(true), "T")).toContain("T.root.added")
  })

  it("the UI-2 exception covers a later field under its prefix, but not a path stage 2 reads", () => {
    expect(ui2Exception("Catalog.presentation.zzLater")).toBe(UI2_REASON)
    expect(ui2Exception("Subsystem.zzLater")).toBe(UI2_REASON)
    expect(ui2Exception("project.interface.zzLater")).toBe(UI2_REASON)
    expect(ui2Exception("Document.attributes.offerToUser")).toBe(UI2_REASON)
    expect(ui2Exception("Document.presentation.form.elements.id")).toBe(
      undefined
    )
    expect(ui2Exception("Catalog.presentation.list.columns")).toBe(undefined)
    expect(ui2Exception("CustomTable.presentation.commands.action")).toBe(
      undefined
    )
    expect(ui2Exception("Subsystem.items.type")).toBe(undefined)
    expect(ui2Exception("Document.attributes.name")).toBe(undefined)
  })

  it("every metamodel field is read by the compiler stages or codegen", async () => {
    expect(await baselinePaths()).toEqual([])
  })

  it("a field that nobody reads turns the ratchet red at every nested position", async () => {
    // Контроль чутливості на кожній глибині: приманка в кожному вкладеному
    // об'єкті мусить з'явитися серед непрочитаних — інакше ратчет там
    // порожній (так було з переліком ключів загальним обходом за обрізаним
    // стеком і зі spread колонок CustomTable й зовнішньої цілі FK).
    const untampered = await baselinePaths()
    let injected: string[] = []
    const tampered = await unreadPaths((stage1) => {
      injected = injectBaitEverywhere(stage1)
      return injected
    })
    expect(tampered.filter((path) => !untampered.includes(path))).toEqual(
      injected
    )
    expect(injected).toEqual(
      expect.arrayContaining([
        `project.${BAIT}`,
        `project.scopeKinds.root.external.${BAIT}`,
        `Catalog.${BAIT}`,
        `Catalog.tabularSections.attributes.${BAIT}`,
        `Catalog.standardAttributeOverrides.${ANY_KEY}.${BAIT}`,
        `Document.posting.movements.source.${BAIT}`,
        `CustomTable.columns.${BAIT}`,
        `CustomTable.foreignKeys.references.external.${BAIT}`,
        `CustomTable.indexes.keys.${BAIT}`,
        `Document.presentation.${BAIT}`,
        `Document.presentation.form.elements.${BAIT}`,
        `Subsystem.items.${BAIT}`,
      ])
    )
  })
})
