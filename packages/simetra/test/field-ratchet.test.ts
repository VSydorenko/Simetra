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
  buildClientCatalog,
  buildRuntimeCatalog,
  canonicalSnapshot,
  emitEntityTypes,
  emitInterfaceNames,
  localize,
} from "simetra/compiler"
import { engineScope } from "simetra/schema"
// Внутрішній шов компілятора: з `simetra/compiler` навмисно не експортується.
import { readFiles, runStages } from "../src/compiler/pipeline"
import type { FilesStageResult } from "../src/compiler/stages/files"
import { kitchenSink } from "../src/compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../src/compiler/__tests__/helpers"
import { graftPresentation } from "../src/compiler/__tests__/fixtures/ratchet-presentation"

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
  // вимір (`docs/architecture/registers.md` «Віртуальні таблиці»): шлях на
  // регістрі — завжди `rights.register-access-dimension`, тож валідна модель
  // його не має. Форму шляху ратчет бачить на об'єктах (`Item`, `Sale`).
  [
    "AccumulationRegister.access.ref",
    "register path is an error (rights.register-access-dimension)",
  ],
  [
    "InformationRegister.access.ref",
    "register path is an error (rights.register-access-dimension)",
  ],
  // Об'єктна форма `publicRead` спільна для видів з RLS, але вид без ядра
  // об'єкта (`commandKernel`) відмовляє їй правилом `rights.public-read-published-kind`,
  // а вид без факту `conditionalPublicRead` (шапку тримає незмінність) —
  // `-immutable`, тож валідна модель шляху не має. Форму ратчет бачить на
  // довіднику (`Partner`); список — з реєстру, а не вручну.
  ...Object.values(KIND_REGISTRY)
    .filter(
      ({ commandKernel, conditionalPublicRead }) =>
        // Форма `object` від даних не залежить: її дають лише довідник і
        // документ, тож порожніх даних досить.
        commandKernel?.({}) !== "object" || conditionalPublicRead === false
    )
    .flatMap(({ kind }) =>
      ["role", "published"].map((field) => [
        `${kind}.publicRead.${field}`,
        "rights.public-read-published-kind or -immutable: no conditional publicRead on this kind",
      ])
    ),
  // `load` — подання (`docs/architecture/data-read.md` «Запит читання»): реквізит ТЧ лінивим не буває, а
  // реквізит регістра `load` не задає зовсім: рядок регістра завжди читається
  // повністю. Обидва тримає схема (до шва).
  ...["Catalog", "Document"].map((kind) => [
    `${kind}.tabularSections.attributes.load`,
    "a tabular section attribute is always eager",
  ]),
  ...["AccumulationRegister", "InformationRegister"].map((kind) => [
    `${kind}.attributes.load`,
    "a register row is always read whole",
  ]),
  // `maxBytes` обмежує вхід команди, а рухи накопичення пише лише проведення.
  // Незалежний регістр відомостей пише команда: його `maxBytes` має споживача.
  [
    "AccumulationRegister.attributes.maxBytes",
    "movements are written only by posting, not by command input",
  ],
  // `choice` звужує вибір значення, яке вводять з екрана, а значення регістра
  // з екрана не вводять: ключ відхиляє сама схема регістра
  // (`attribute.choice-not-allowed`). Коли з'явиться «Запис у регістр
  // відомостей з екрана», виняток переглянути.
  ...["AccumulationRegister", "InformationRegister"].flatMap((kind) =>
    ["choice", `choice.${ANY_KEY}`].map((field) => [
      `${kind}.attributes.${field}`,
      "a register attribute cannot set choice: the register schema refuses the key, as no screen enters register values",
    ])
  ),
  // Причина зняття команди — примітка розробникові (ADR-0129): каталог несе
  // лише позначку. Види — з реєстру, як і саме поле `presentation`.
  ...Object.values(KIND_REGISTRY)
    .filter(({ presentation }) => presentation === true)
    .map(({ kind }) => [
      `${kind}.presentation.commands.removed.reason`,
      "a note for the developer (ADR-0129); the catalog carries only the mark",
    ]),
  // Форма звіту ширша за рушій: ці члени відхиляє `report.unsupported`, тож
  // валідна модель їх не має. Блок, що вчить рушій колонок чи періоду, знімає
  // рядок разом із відмовою.
  ...[
    "cols",
    "cols.groups",
    "cols.groups.field",
    "cols.groups.step",
    "rows.groups.step",
  ].map((field) => [
    `Report.variants.parts.${field}`,
    "the engine does not form it yet (report.unsupported)",
  ]),
  // `principals` (спека М9 §5.2): kitchen sink налаштування не оголошує, а
  // другої фікстури ратчет не має. Строки ключів читають функції ключів.
  ["project.principals", "the kitchen sink declares no principals"],
  ["project.principals.keyExpiresInDays", "read by principal keys"],
  ["project.principals.entryKeyExpiresInHours", "read by principal keys"],
])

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
  ancestors: ReadonlyMap<z.core.$ZodType, string> = new Map(),
  recursions: Map<string, string> = new Map()
): string[] {
  if (schema === localizedStringSchema) return []
  // Рекурсивна схема (геттер у формі, `z.lazy`) повертається до себе: охорона
  // за предками обходить кожну гілку скінченно, глибші шляхи читає той самий
  // шлях без повторного входу.
  const ancestor = ancestors.get(schema)
  if (ancestor !== undefined) {
    // Місце повернення запам'ятовується: за ним приманка знаходить шляхи
    // полів глибшого вузла (`foldRecursion`).
    if (ancestor !== prefix) recursions.set(prefix, ancestor)
    return []
  }
  const seen = new Map(ancestors).set(schema, prefix)
  const walk = (child: z.core.$ZodType, at = prefix) =>
    schemaPaths(child, at, seen, recursions)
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
        return [path, ...walk(child, path)]
      })
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
    case "prefault":
      return walk(def.innerType!)
    case "array":
      return walk(def.element!)
    case "record": {
      const path = `${prefix}.${ANY_KEY}`
      return [path, ...walk(def.valueType!, path)]
    }
    case "union":
      return def.options!.flatMap((option) => walk(option))
    // `z.preprocess` — труба з перетворенням на вході: поля несе вихід.
    case "pipe":
      return [...walk(def.in!), ...walk(def.out!)]
    case "lazy":
      return walk(def.getter!())
    default:
      return []
  }
}

function allSchemaPaths(recursions?: Map<string, string>): string[] {
  const walk = (schema: z.core.$ZodType, root: string) =>
    schemaPaths(schema, root, new Map(), recursions)
  return [
    ...new Set([
      ...walk(projectSchema, "project"),
      ...METADATA_KINDS.flatMap((kind) =>
        walk(KIND_REGISTRY[kind].schema, kind)
      ),
    ]),
  ]
}

/**
 * Шлях даних глибше за один обхід рекурсії (`visibleWhen.and`, п'ятий рівень
 * `children`) зводиться до шляху схеми, з якого та сама форма вже описана.
 */
function foldRecursion(
  path: string,
  recursions: ReadonlyMap<string, string>
): string {
  for (const [from, to] of recursions) {
    if (path === from || path.startsWith(`${from}.`)) {
      return foldRecursion(to + path.slice(from.length), recursions)
    }
  }
  return path
}

function requiredPaths(): string[] {
  return allSchemaPaths()
    .filter((path) => !(path in EXCEPTIONS))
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
 * Рекурсивний вузол (умова в умові, дитина форми) — теж позиція: її форму
 * названо шляхом першого входу (`foldRecursion`).
 */
function injectBaitEverywhere(stage1: FilesStageResult): string[] {
  const recursions = new Map<string, string>()
  const known = allSchemaPaths(recursions)
  const isRecord = (path: string) =>
    known.includes(`${foldRecursion(path, recursions)}.${ANY_KEY}`)
  const hasFields = (path: string) =>
    !isRecord(path) &&
    known.some((k) => k.startsWith(`${foldRecursion(path, recursions)}.`))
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

const refusesOnlyBait = (error: unknown) =>
  error instanceof z.ZodError &&
  error.issues.every(
    (issue) =>
      issue.code === "unrecognized_keys" &&
      issue.keys.every((key) => key === BAIT)
  )

// Регістри kitchen sink пише проведення, а `maxBytes` реквізиту має споживача
// лише в незалежного. Окремим файлом: хеші й id kitchen sink зафіксовано.
const QUOTES_FILE = "information-registers/Quotes/Quotes.meta.json"
const INDEPENDENT_REGISTER = {
  id: uuid(8901),
  kind: "InformationRegister",
  name: "Quotes",
  physicalName: "quotes",
  kindLabel: "quotes",
  scope: "none",
  attributes: [
    {
      id: uuid(8902),
      name: "note",
      physicalName: "note",
      type: "Text",
      maxBytes: 2048,
    },
  ],
}

/**
 * Прогін компілятора й кодогену під записом. `tamper` змінює розібрані дані
 * до запису — для контрольних полів, які ніхто не читає, — і повертає їхні
 * шляхи схеми, щоб ті теж увійшли до перевірки.
 */
async function unreadPaths(
  tamper: (stage1: FilesStageResult) => readonly string[] = () => []
): Promise<string[]> {
  const stage1 = readFiles(
    new Map([
      ...kitchenSink(),
      [QUOTES_FILE, JSON.stringify(INDEPENDENT_REGISTER)],
    ])
  )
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
  emitInterfaceNames(model)
  // Каталог рантайму — проєкція моделі для T3 і клієнта: поле подання, яке
  // читає лише він (`maxBytes`), має споживача саме тут.
  // Клієнтський каталог — читач подання, підсистем і компонентів.
  try {
    buildClientCatalog(buildRuntimeCatalog(model), model)
  } catch (error) {
    // Значення, скопійоване цілим, приманку несе у вихід, і строга схема
    // відмовляє. Розбір іде останнім і обходить увесь вихід, тож
    // читання вже записано; будь-яка інша відмова — провал.
    if (!refusesOnlyBait(error)) throw error
  }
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
        // Вузли глибше за один вхід рекурсії: умова в умові, дитина форми.
        `Document.presentation.form.elements.visibleWhen.and.${BAIT}`,
        `Document.presentation.form.elements.visibleWhen.or.${BAIT}`,
        `Document.presentation.form.elements.visibleWhen.not.${BAIT}`,
        `Document.presentation.list.variants.filter.and.${BAIT}`,
        `Document.presentation.form.elements.children.${BAIT}`,
        `Document.presentation.form.elements.children.children.children.children.${BAIT}`,
        `Document.presentation.form.elements.children.children.children.children.visibleWhen.not.${BAIT}`,
        `Catalog.presentation.form.elements.children.visibleWhen.and.${BAIT}`,
      ])
    )
  })
})
