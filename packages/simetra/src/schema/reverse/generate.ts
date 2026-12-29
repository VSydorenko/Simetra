import {
  adoptedLayer,
  isRepairError,
  changesBetween,
  compile,
  completeFiles,
  currentDebt,
  formPolicies,
  diagnostic,
  hasFixedBody,
  isMovementQuery,
  kindKeyColumns,
  loadPlpgsqlParser,
  type PolicyFunction,
  metadataRights,
  sortDiagnostics,
  platformInstall,
  platformRecogniser,
  numberingArgsFit,
  numberingKindOf,
  OBJECT_CODE_SUFFIXES,
  platformTriggers,
  PLATFORM_FAMILY_FATE,
  renderModelIndependentLayer,
  renderNumberingTrigger,
  renderSharedTriggerFunctions,
  triggerArgs,
  unitTarget,
  withColumnReads,
  type CompileResult,
  type CompiledModel,
  type Diagnostic,
  type FileChange,
  type IdSource,
  type PlatformRecogniser,
  type PlatformReference,
  type KindKey,
  type SchemaPathResolver,
  type SqlParser,
  sqlDebtText,
} from "simetra/compiler"
import {
  KIND_REGISTRY,
  SQL_DEBT_FILE,
  formatProjectFile,
  isObjectTable,
  type AttributeCase,
  type CatalogModel,
  type CatalogTable,
  type CatalogUnit,
} from "simetra/model"
import {
  GENERATED_KINDS,
  PROJECT_FILE,
  isGeneratedPath,
  objectKey,
  readExisting,
  type ExistingFolder,
} from "./identity"
import {
  declareFunctions,
  lostExecute,
  type DeclareInput,
  kindsByLabel,
  type KindsByLabel,
} from "./declarations"
import type { ExecuteFacts } from "./execute-facts"
import { columnNames, objectNames } from "./names"
import {
  customTableData,
  pgEnumData,
  unrepresentableEnum,
  unrepresentableTable,
  columnsKey,
  type KindTableNames,
  type TableNames,
  type TablesContext,
} from "./tables"
import { layoutUnits } from "./units"
import {
  markerSnapshot,
  type MarkerSnapshot,
} from "../apply/promotion/transition"
import type { MarkerRecord } from "../apply/state"

export interface ReverseOptions {
  /** Проєкт нової теки; наявний `project.meta.json` не переписується. */
  project: {
    name: string
    defaultSchema: string
    attributeCase: AttributeCase
  }
  /** Наявна тека метаданих: шлях відносно `metadata/` → вміст. */
  existing: ReadonlyMap<string, string>
  newId: IdSource
  schemaPath: SchemaPathResolver
  parse: SqlParser
  /**
   * Еталон наявної теки у формі каталогу: модель каталогу тіні, у яку
   * завантажено бажаний стан теки (`folderReference`). Згенеровані одиниці
   * теки впізнаються за цією формою, а не за текстом генератора: каталог
   * пише політики, функції й подання інакше. Без нього половина еталона від
   * теки порожня (невідоме — не платформне): одиниці й таблиці платформи
   * теки йдуть у теку, і їх судить компілятор.
   */
  reference?: CatalogModel
  /**
   * Факти `EXECUTE` з каталогу бази, прочитані в одному знімку з extract.
   * Без них при definer-функціях декларацій не пишуть (спека декларацій
   * функцій §5.5).
   */
  executeFacts?: ExecuteFacts
  /**
   * The marker of the database's apply state (`readApplyState`), when it has
   * one: the database is managed by Simetra. Only its snapshot is read,
   * narrowly (`markerSnapshot`); a snapshot of another shape throws. Absent —
   * the database has no apply state, and its objects are adopted as
   * application SQL.
   */
  marker?: Pick<MarkerRecord, "snapshot">
}

export interface ReverseResult {
  /** Підсумкова тека після злиття — саме її компілює генератор. */
  files: Map<string, string>
  /**
   * Зміни відносно `existing`; порожні, коли є помилка поза класом ремонту
   * (спека декларацій функцій §5.1): тека лише з помилками класу ремонту
   * законна, її лагодять наступні мутації.
   */
  changes: FileChange[]
  /** Помилки генератора й компіляції підсумкової теки. */
  diagnostics: Diagnostic[]
}

const qualified = (schema: string, name: string) => `${schema}.${name}`
const META = ".meta.json"

const pathOf = (kind: (typeof GENERATED_KINDS)[number], name: string) =>
  `${KIND_REGISTRY[kind].dir}/${name}/${name}`

/** Що в базі вже описують файли теки поза генератором. */
interface Elsewhere {
  /** Таблиці й енам-типи збережених об'єктів (`schema.name`). */
  relations: Set<string>
  /**
   * Ідентичності одиниць, які описує файл користувача, а не генератор: `.sql`
   * збережених файлів і обгортки запитів рухів (їх несе блок об'єкта).
   */
  units: Set<string>
  /** Основні таблиці збережених об'єктів — цілі `MetadataRef` для FK. */
  targets: Map<string, KindTableNames>
  /** Обробники збережених підписок (`schema.name`): їх кличе збережений файл. */
  handlers: Set<string>
}

/**
 * Що в базі вже описує тека поза файлами генератора: таблиці видів 1С та
 * одиниці їхніх `.sql` і обгортки рухів. Їх не можна описати вдруге — інакше
 * підсумкова тека мала б два описи одного об'єкта. Тека, що не компілюється,
 * цього не каже: над базою без marker причину назве компіляція результату, а
 * над базою Simetra — власні помилки теки поряд з `introspect.simetra-managed`
 * (жодна таблиця виду тоді не описана). Згенеровані
 * одиниці теки сюди не входять: платформні серед них упізнає за вмістом
 * `platformOf`, а решта — розбіжність, яку судить компілятор.
 */
function describedElsewhere(model: CompiledModel | undefined): Elsewhere {
  const found: Elsewhere = {
    relations: new Set(),
    units: new Set(),
    targets: new Map(),
    handlers: new Set(),
  }
  if (model === undefined) return found
  const kept = new Map(
    model.objects
      .filter((o) => !(GENERATED_KINDS as readonly string[]).includes(o.kind))
      .map((o) => [o.id, o])
  )
  for (const item of model.physical.enumTypes)
    if (kept.has(item.origin.objectId))
      found.relations.add(qualified(item.schema, item.name))
  for (const table of model.physical.tables) {
    // Таблицю платформи без об'єкта впізнає за вмістом `platformOf`
    if (!isObjectTable(table)) continue
    const object = kept.get(table.origin.objectId)
    if (object === undefined) continue
    const key = qualified(table.schema, table.name)
    found.relations.add(key)
    // Таблиця ТЧ чи похідна таблиця регістра `MetadataRef` не має: посилання
    // на об'єкт — це його основна таблиця.
    if (table.origin.tabularSectionId !== undefined || table.origin.part)
      continue
    const keys = new Map<string, KindKey>()
    for (const form of ["ref", "scopedRef"] as const) {
      const columns = kindKeyColumns(object, table, form)
      if (columns !== undefined) keys.set(columnsKey(columns), form)
    }
    found.targets.set(key, { kind: object.kind, object: object.name, keys })
  }
  for (const unit of model.sqlUnits)
    if (
      (unit.file !== undefined && !isGeneratedPath(unit.file)) ||
      isMovementQuery(unit)
    )
      found.units.add(unit.identity)
  for (const { handler } of model.contracts.eventSubscriptions)
    found.handlers.add(qualified(handler.schema, handler.name))
  return found
}

/**
 * Що з marker не описує збережена тека (спека П2 §9). Об'єкт виду — об'єкт
 * знімка, чий вид не вид зворотного генератора; описаний він, коли тека має
 * об'єкт з тим самим id. Таких об'єктів не всі мають таблицю (підписка, роль,
 * набір прав), а їхні одиниці теж виводить вид, тож рахуються всі. Таблиця
 * виду — таблиця знімка з об'єкта поза видами генератора, не описана текою;
 * таблиця платформи без об'єкта (outbox, сховище, нумерація) — не таблиця
 * виду, а таблиця об'єкта без запису в `objects` — таблиця виду: невідомий вид
 * не можна прийняти як SQL застосунку.
 */
function undescribedKind(
  marker: MarkerSnapshot,
  relations: ReadonlySet<string>,
  keptIds: ReadonlySet<string>
): { tables: string[]; objects: string[] } {
  const generated: ReadonlySet<string> = new Set(GENERATED_KINDS)
  return {
    tables: marker.tables
      .filter(isObjectTable)
      .filter((t) => {
        const kind = marker.kinds.get(t.origin.objectId)
        return kind === undefined || !generated.has(kind)
      })
      .map((t) => qualified(t.schema, t.name))
      .filter((key) => !relations.has(key))
      .sort(),
    objects: marker.objects
      .filter((o) => !generated.has(o.kind) && !keptIds.has(o.id))
      .map((o) => `${o.kind} ${o.name}`)
      .sort(),
  }
}

const listed = (list: readonly string[]) =>
  list.length === 0 ? "none" : list.join(", ")

/**
 * Еталонні тригери шару для тригерів каталогу: лише тригер з тим самим
 * іменем на тій самій таблиці каталогу, і лише коли таблиця має колонки
 * його генератора. Інакше еталона немає, і тригер іде в теку. Таблиця виду
 * збереженої теки (`kinds`) шару не бере: її тригери рендерить тека.
 */
function layerTriggers(
  catalog: CatalogModel,
  kinds: ReadonlySet<string>,
  parse: SqlParser
): PlatformReference["units"][number][] {
  const tables = new Map(
    catalog.tables.map((t) => [qualified(t.schema, t.name), t])
  )
  const found: PlatformReference["units"][number][] = []
  for (const unit of catalog.units) {
    if (unit.class !== "trigger") continue
    const target = unitTarget(unit, parse)
    if (target?.object === undefined || target.schema === "") continue
    const key = qualified(target.schema, target.object)
    const table = tables.get(key)
    if (table === undefined || kinds.has(key)) continue
    const entry = platformTriggers(table).find((e) => e.trigger === unit.name)
    // Еталон шару — із запису долі родини (`PLATFORM_FAMILY_FATE`); родина
    // без еталону шару без теки не впізнається
    const layer =
      entry === undefined ? undefined : PLATFORM_FAMILY_FATE[entry.family].layer
    if (layer === undefined) continue
    // Форма «за аргументами тригера» (нумерація): тригер несе факти контракту
    // в аргументах і впізнається за формою (без моделі): еталон — той самий
    // тригер, відрендерений із його власних аргументів, якщо вони пасують таблиці
    if (layer.form === "triggerArguments") {
      const kind = numberingKindOf(table, unit.name)
      const args = triggerArgs(unit.sql, parse)
      if (
        kind !== undefined &&
        args !== undefined &&
        numberingArgsFit(kind, args, table.columns)
      )
        found.push(
          renderNumberingTrigger(
            table,
            kind,
            unit.name,
            args,
            parse,
            new Map(table.columns.map((c) => [c.name, c.type]))
          )
        )
      continue
    }
    if (
      !layer.columns.every((name) => table.columns.some((c) => c.name === name))
    )
      continue
    const own = renderModelIndependentLayer(table, parse).find(
      (u) => u.class === "trigger" && u.identity === unit.identity
    )
    if (own !== undefined) found.push(own)
  }
  return found
}

/**
 * Розпізнавач платформного вмісту каталогу (`platformRecogniser`) з еталоном
 * за вмістом (спека П2 §9, «Платформне — за вмістом»): установка платформи,
 * шар, що не залежить від моделі, і шар прийнятої таблиці (`adoptedLayer`) для
 * таблиць без виду теки; тека, що компілюється, додає свої згенеровані одиниці з
 * тілом, яке фіксує платформа, і таблиці платформи своєї моделі — лише з
 * еталоном теки у формі каталогу (`reference`). Одиниці, крім грантів,
 * беруться з нього за ідентичностями згенерованих одиниць теки: каталог
 * проти каталогу, як у `diff`. Гранти порівнюються атомами дерева розбору,
 * які від форми не залежать, а ідентичність гранту в каталозі інша (одна
 * одиниця на колонку), тож їх дає модель теки. Тож
 * повторний прийом над текою першого не губить шару таблиць `CustomTable`.
 * Родини, вміст яких залежить від моделі видів, без теки еталона не мають і
 * йдуть у теку.
 */
async function platformOf(
  kept: CompiledModel | undefined,
  reference: CatalogModel | undefined,
  kinds: ReadonlySet<string>,
  catalog: CatalogModel,
  parse: SqlParser
): Promise<PlatformRecogniser> {
  const install = await platformInstall()
  const folder =
    kept === undefined || reference === undefined
      ? { tables: [], units: [] }
      : folderHalf(kept, reference, parse)
  return platformRecogniser(
    {
      tables: [...install.tables, ...folder.tables],
      // Одиниці теки — останніми: та сама ідентичність у теці важить більше
      units: [
        ...install.units,
        ...renderSharedTriggerFunctions(parse),
        ...layerTriggers(catalog, kinds, parse),
        ...catalog.tables
          .filter((t) => !kinds.has(qualified(t.schema, t.name)))
          .flatMap((t) => adoptedLayer(t, parse)),
        ...folder.units,
      ],
    },
    parse
  )
}

/**
 * Половина еталона від теки: таблиці платформи її моделі, її згенеровані
 * гранти й одиниці каталогу тіні під ідентичностями решти її згенерованих
 * одиниць. Обгортка запиту рухів несе запит автора: її описує блок об'єкта
 * (`describedElsewhere`), а не еталон.
 *
 * Таблиця, де еталон має колонки понад модель теки, тримає відкладені (спека
 * промоції §5): її гранти читання — переліком колонок, як у бажаному стані.
 */
function folderHalf(
  kept: CompiledModel,
  reference: CatalogModel,
  parse: SqlParser
): PlatformReference {
  const columnsOf = new Map(
    reference.tables.map((t) => [qualified(t.schema, t.name), t.columns])
  )
  const generated = withColumnReads(
    kept.sqlUnits.filter((u) => u.file === undefined && hasFixedBody(u)),
    kept.contracts.access,
    kept.physical.tables.flatMap((t) => {
      const columns = t.columns.map((c) => c.name)
      const deferred = columnsOf
        .get(qualified(t.schema, t.name))
        ?.some((c) => !columns.includes(c.name))
      return deferred === true
        ? [{ table: { schema: t.schema, name: t.name }, columns }]
        : []
    }),
    parse
  )
  const identities = new Set(
    generated.filter((u) => u.class !== "grant").map((u) => u.identity)
  )
  return {
    tables: kept.physical.tables.filter((t) => !isObjectTable(t)),
    units: [
      ...generated.filter((u) => u.class === "grant"),
      ...reference.units.filter(
        (u) => u.class !== "grant" && identities.has(u.identity)
      ),
    ],
  }
}

/**
 * Модель наявної теки разом з функціями, чий `EXECUTE` виводить платформа
 * (`functionExecute` тієї самої компіляції).
 */
export type KeptModel = CompiledModel & Pick<CompileResult, "functionExecute">

/**
 * Модель наявної теки, коли тека є (файл поза генератором і файлом
 * проєкту) і компілюється; інакше `undefined`.
 */
export async function keptModel(
  existing: ReadonlyMap<string, string>
): Promise<KeptModel | undefined> {
  if (!hasKeptFiles(existing)) return undefined
  return compiledExisting(existing)
}

/** Чи є в теці файл поза генератором і файлом проєкту. */
const hasKeptFiles = (existing: ReadonlyMap<string, string>): boolean =>
  [...existing.keys()].some((p) => p !== PROJECT_FILE && !isGeneratedPath(p))

/**
 * Модель наявної теки для `keptModel`. Ігнорується лише ратчет боргу
 * (спека П2 §8.6): тека без `sql-debt.json` чи з
 * застарілим переліком — саме та, яку introspect має розкласти й описати
 * переліком; будь-яка інша помилка, як і досі, робить теку такою, що не
 * компілюється. Компіляція з прийнятим боргом не ховає інших помилок: вплив
 * переліку — тільки `sql.debt-grows` і `sql.debt-stale`.
 */
const DEBT_RATCHET: ReadonlySet<string> = new Set([
  "sql.debt-grows",
  "sql.debt-stale",
])

async function compiledExisting(
  existing: ReadonlyMap<string, string>
): Promise<KeptModel | undefined> {
  const kept = (result: CompileResult): KeptModel | undefined =>
    result.model === undefined
      ? undefined
      : {
          ...result.model,
          ...(result.functionExecute === undefined
            ? {}
            : { functionExecute: result.functionExecute }),
        }
  // Режим ремонту: збережена тека з помилками класу ремонту (результат
  // попереднього прийому) теж модель — повторний прийом над нею працює
  const compiled = await compile(existing, { repair: true })
  if (compiled.model !== undefined) return kept(compiled)
  const errors = compiled.diagnostics.filter((d) => d.severity === "error")
  if (!errors.every((d) => DEBT_RATCHET.has(d.code) || isRepairError(d)))
    return undefined
  const debt = await currentDebt(existing)
  if (debt === undefined) return undefined
  const accepted = new Map(existing)
  accepted.set(SQL_DEBT_FILE, JSON.stringify({ units: debt }))
  return kept(await compile(accepted, { repair: true }))
}

/**
 * FK на таблицю моделі пишеться `MetadataRef` (одна форма посилання); ціль,
 * яку тека описує, але без такого посилання (таблиця ТЧ, похідна таблиця
 * регістра, колонка без логічного імені, колонки таблиці виду поза формою
 * ключа `ref`/`scopedRef`), — невиражена.
 */
function foreignKeyDiagnostics(
  table: CatalogTable,
  elsewhere: Elsewhere,
  targets: ReadonlyMap<string, TableNames | KindTableNames>
): Diagnostic[] {
  const result: Diagnostic[] = []
  for (const fk of table.foreignKeys) {
    const { schema, table: name, columns } = fk.references
    const key = qualified(schema, name)
    const target = targets.get(key)
    const missing =
      target === undefined
        ? elsewhere.relations.has(key)
        : "keys" in target
          ? !target.keys.has(columnsKey(columns))
          : columns.some((c) => !target.columns.has(c))
    if (missing)
      result.push(
        diagnostic("introspect.unrepresentable", "", "", {
          object: `${qualified(table.schema, table.name)}.${fk.name}`,
          property: "references",
          detail: `${key}(${columns.join(", ")}) has no metadata reference form`,
        })
      )
  }
  return result
}

/**
 * Розбіжність наявного проєкту з запитом: файл проєкту не переписується, тож
 * діють його `name`, `defaultSchema` і `naming.attributeCase`, а
 * виклик має про це знати, а не отримати інші імена й схеми мовчки.
 */
function projectMismatch(
  folder: ExistingFolder,
  requested: ReverseOptions["project"]
): Diagnostic[] {
  const project = folder.project
  if (project === undefined) return []
  const fields = [
    ["name", "/name", project.name, requested.name],
    [
      "defaultSchema",
      "/defaultSchema",
      project.defaultSchema,
      requested.defaultSchema,
    ],
    [
      "naming.attributeCase",
      "/naming/attributeCase",
      project.attributeCase,
      requested.attributeCase,
    ],
  ] as const
  return fields
    .filter(([, , own, asked]) => own !== asked)
    .map(([field, pointer, own, asked]) =>
      diagnostic("introspect.project-mismatch", PROJECT_FILE, pointer, {
        field,
        project: own,
        requested: asked,
      })
    )
}

/**
 * Identity sequence names are derived by the compiler, not declared; a
 * database sequence the compiler would name differently cannot be described.
 */
function sequenceDiagnostics(
  model: CompiledModel,
  tables: readonly CatalogTable[]
): Diagnostic[] {
  const compiled = new Map(
    model.physical.tables.map((t) => [qualified(t.schema, t.name), t])
  )
  const result: Diagnostic[] = []
  for (const table of tables) {
    const own = compiled.get(qualified(table.schema, table.name))
    for (const column of table.columns) {
      if (column.identity === undefined) continue
      const derived = own?.columns.find((c) => c.name === column.name)?.identity
        ?.sequence
      if (derived === column.identity.sequence) continue
      result.push(
        diagnostic("introspect.unrepresentable", "", "", {
          object: `${qualified(table.schema, table.name)}.${column.name}`,
          property: "identity.sequence",
          detail: `sequence ${column.identity.sequence} would be created as ${derived ?? "none"}`,
        })
      )
    }
  }
  return result
}

/**
 * Reverse generation (P2 spec §9): turns the catalog model of a live database
 * into `CustomTable`, `PgEnum` and verbatim `*.sql` files, merged into an
 * existing metadata folder. Identity is kept by `(kind, schema, physicalName)`
 * for objects and by physical name within a table for columns; generated
 * files whose object is gone are deleted, other files are left alone. The
 * merged folder is compiled; any error leaves `changes` empty.
 */
export async function reverseGenerate(
  model: CatalogModel,
  o: ReverseOptions
): Promise<ReverseResult> {
  // Знімок читається першим: інша форма — гучна відмова до будь-якої роботи
  const marker = o.marker === undefined ? undefined : markerSnapshot(o.marker)
  const folder = readExisting(o.existing, o.project.defaultSchema)
  const defaultSchema = folder.project?.defaultSchema ?? o.project.defaultSchema
  const style = folder.project?.attributeCase ?? o.project.attributeCase
  const diagnostics: Diagnostic[] = [
    ...folder.diagnostics,
    ...projectMismatch(folder, o.project),
  ]
  const kept = await keptModel(o.existing)
  const elsewhere = describedElsewhere(kept)
  // База Simetra, чиїх об'єктів виду тека не описує, не приймається зовсім
  // (спека П2 §9): її об'єкти виду інакше стали б SQL застосунку. Одна
  // помилка на базу; описане беремо до таблиць платформи, які додає нижче
  // розпізнавач, — таблиця виду ними не описується
  const managed =
    marker === undefined
      ? undefined
      : undescribedKind(
          marker,
          elsewhere.relations,
          new Set(kept?.objects.map((k) => k.id))
        )
  if (
    managed !== undefined &&
    (managed.tables.length > 0 || managed.objects.length > 0)
  ) {
    // Тека є, але не компілюється: її власні помилки — поряд, а не замість
    const own =
      kept === undefined && hasKeptFiles(o.existing)
        ? (await compile(o.existing, { repair: true })).diagnostics
        : []
    return {
      files: new Map(o.existing),
      changes: [],
      diagnostics: sortDiagnostics([
        ...diagnostics,
        ...own,
        diagnostic("introspect.simetra-managed", "", "", {
          tables: listed(managed.tables),
          objects: listed(managed.objects),
        }),
      ]),
    }
  }
  const platform = await platformOf(
    kept,
    o.reference,
    elsewhere.relations,
    model,
    o.parse
  )
  for (const table of model.tables)
    if (platform.table(table) === true)
      elsewhere.relations.add(qualified(table.schema, table.name))
  const existingOf = (kind: string, schema: string, physical: string) =>
    folder.objects.get(objectKey(kind, schema, physical))

  // Енам, якого модель теки не має, а її еталон має, тримає лише відкладена
  // колонка (спека промоції §5): описаний, він став би об'єктом застосунку
  const described = new Set(
    kept?.physical.enumTypes.map((e) => qualified(e.schema, e.name))
  )
  if (kept !== undefined)
    for (const type of o.reference?.enumTypes ?? []) {
      const key = qualified(type.schema, type.name)
      if (!described.has(key)) elsewhere.relations.add(key)
    }
  const candidates = model.tables.filter(
    (t) => !elsewhere.relations.has(qualified(t.schema, t.name))
  )
  const enumCandidates = model.enumTypes.filter(
    (e) => !elsewhere.relations.has(qualified(e.schema, e.name))
  )
  for (const table of candidates)
    diagnostics.push(...unrepresentableTable(table))
  for (const type of enumCandidates)
    diagnostics.push(...unrepresentableEnum(type))
  const broken = new Set(
    diagnostics
      .filter((d) => d.code === "introspect.unrepresentable")
      .map((d) => d.params?.object)
  )
  const tables = candidates.filter(
    (t) => !broken.has(qualified(t.schema, t.name))
  )
  const enumTypes = enumCandidates.filter(
    (e) => !broken.has(qualified(e.schema, e.name))
  )

  const names = objectNames([
    ...tables.map((t) => ({
      key: objectKey("CustomTable", t.schema, t.name),
      schema: t.schema,
      physical: t.name,
      preserved: existingOf("CustomTable", t.schema, t.name)?.raw.name as
        string | undefined,
    })),
    ...enumTypes.map((e) => ({
      key: objectKey("PgEnum", e.schema, e.name),
      schema: e.schema,
      physical: e.name,
      preserved: existingOf("PgEnum", e.schema, e.name)?.raw.name as
        string | undefined,
    })),
  ])
  const unnamed = (object: string) =>
    diagnostic("introspect.unrepresentable", "", "", {
      object,
      property: "name",
      detail: "the physical name has no valid logical name",
    })

  const tableNames = new Map<string, TableNames>()
  for (const table of tables) {
    const object = names.get(objectKey("CustomTable", table.schema, table.name))
    if (object === undefined) {
      diagnostics.push(unnamed(qualified(table.schema, table.name)))
      continue
    }
    const existing = existingOf("CustomTable", table.schema, table.name)
    const columns = columnNames(
      table.columns.map((c) => ({
        key: c.name,
        schema: "",
        physical: c.name,
        preserved: existing?.columns.get(c.name)?.name as string | undefined,
      })),
      style
    )
    const missing = table.columns.filter(
      (c) => columns.get(c.name) === undefined
    )
    for (const c of missing)
      diagnostics.push(
        unnamed(`${qualified(table.schema, table.name)}.${c.name}`)
      )
    if (missing.length === 0)
      tableNames.set(qualified(table.schema, table.name), {
        kind: "CustomTable",
        object,
        columns: columns as Map<string, string>,
      })
  }
  const enumNames = new Map<string, string>()
  for (const type of enumTypes) {
    const name = names.get(objectKey("PgEnum", type.schema, type.name))
    if (name === undefined)
      diagnostics.push(unnamed(qualified(type.schema, type.name)))
    else enumNames.set(qualified(type.schema, type.name), name)
  }

  const targets = new Map<string, TableNames | KindTableNames>([
    ...elsewhere.targets,
    ...tableNames,
  ])
  for (const table of tables)
    diagnostics.push(...foreignKeyDiagnostics(table, elsewhere, targets))
  const ctx: TablesContext = {
    defaultSchema,
    tables: targets,
    enums: enumNames,
  }
  const generated = new Map<string, string>()
  const sidecars = new Map<string, string>()
  for (const table of tables) {
    const key = qualified(table.schema, table.name)
    const own = tableNames.get(key)
    if (own === undefined) continue
    const base = pathOf("CustomTable", own.object)
    sidecars.set(key, `${base}.sql`)
    const data = customTableData(
      table,
      own,
      ctx,
      existingOf("CustomTable", table.schema, table.name)
    )
    generated.set(`${base}${META}`, JSON.stringify(data))
  }
  for (const type of enumTypes) {
    const name = enumNames.get(qualified(type.schema, type.name))
    if (name === undefined) continue
    const data = pgEnumData(
      type,
      name,
      defaultSchema,
      existingOf("PgEnum", type.schema, type.name)
    )
    generated.set(`${pathOf("PgEnum", name)}${META}`, JSON.stringify(data))
  }
  // Виклики тригерної функції рахуються й серед одиниць збережених файлів і
  // збережених підписок: функція, яку кличе ще й тригер чи підписка
  // довідника, не належить одній таблиці.
  const appUnits = model.units.filter((u) => platform.unit(u) !== true)
  const layout = (units: readonly CatalogUnit[]) =>
    layoutUnits(units, {
      parse: o.parse,
      defaultSchema,
      sidecars,
      described: elsewhere.units,
      handlers: elsewhere.handlers,
    })
  let laid = layout(appUnits)
  const fromDatabase = new Set(model.units.map((u) => u.identity))
  const nonGenerated = (): Map<string, string> => {
    const kept = new Map<string, string>()
    for (const [path, text] of o.existing) {
      if (!isGeneratedPath(path)) kept.set(path, text)
      else if (
        OBJECT_CODE_SUFFIXES.some(
          (suffix) =>
            path.endsWith(suffix) &&
            generated.has(`${path.slice(0, -suffix.length)}${META}`)
        )
      )
        kept.set(path, text)
    }
    return kept
  }
  // Підсумкова тека: файли генератора замінюються повністю; код таблиці —
  // ручні файли, тож лишаються, поки лишається їхня таблиця.
  const assemble = (
    generatedFiles: ReadonlyMap<string, string>,
    newId: IdSource
  ) => {
    const merged = nonGenerated()
    for (const [path, text] of generatedFiles) merged.set(path, text)
    const writable = new Set(
      [...generatedFiles.keys()].filter((path) => path.endsWith(META))
    )
    if (!o.existing.has(PROJECT_FILE)) {
      merged.set(
        PROJECT_FILE,
        formatProjectFile({
          name: o.project.name,
          defaultSchema: o.project.defaultSchema,
          naming: { attributeCase: o.project.attributeCase },
        })
      )
      writable.add(PROJECT_FILE)
    }
    return completeFiles(merged, { schemaPath: o.schemaPath, newId }, writable)
  }
  // Перелік боргу пише лише зворотна генерація (спека П2 §8.6): весь дослівний SQL поза закритою оболонкою, який вона щойно
  // розклала, — прийнятий стан бази; далі ратчет лише звужується. Пише
  // завжди, і порожнім: тека після introspect має явний перелік. Борг не
  // відомий лише на теці з помилками — тоді переліку не пише, а `changes` і
  // так порожні. До переліку йдуть лише одиниці каталогу бази: одиниця,
  // додана в теку, але відсутня в базі, в нього не потрапляє й далі валить
  // компіляцію.
  const withDebt = async (files: Map<string, string>) => {
    const debt = await currentDebt(files)
    if (debt !== undefined)
      files.set(
        SQL_DEBT_FILE,
        sqlDebtText(
          debt.filter((identity) => fromDatabase.has(identity)),
          o.schemaPath
        )
      )
    return files
  }
  // Мітки видів теки для `check`: контракти прав метаданих (`metadataRights`) без
  // SQL-стадій; ідентифікатори чернетки одноразові, її читають лише за контрактами
  const draft = () =>
    assemble(new Map([...generated, ...laid.files]), () => crypto.randomUUID())
  const kinds = async (): Promise<KindsByLabel | undefined> =>
    kindsByLabel(metadataRights(draft().files))
  // Функції політик визнає розпізнавач компілятора на тій самій чернетці, що
  // ляже в теку: декларації й похідні гранти від цього не залежать. Перелік
  // боргу підсумкова тека отримує заново (`withDebt`), тож збережений, навіть
  // зламаний, сюди не йде — він закрив би стадію 3, і з нею розпізнавання.
  // Стадію SQL чернетки рахує лише перша definer-функція і лише коли в теці є
  // політика: без неї функції політики немає
  const policyEntry = (
    identity: string,
    {
      purposes,
      externalRoles,
    }: Pick<PolicyFunction, "purposes" | "externalRoles">,
    refused = false
  ) => [identity, { purposes, externalRoles, refused }] as const
  let policies: ReturnType<DeclareInput["policyFunctions"]> | undefined
  const policyFunctions = () =>
    (policies ??= appUnits.some((u) => u.class === "policy")
      ? formPolicies(
          new Map([...draft().files].filter(([path]) => path !== SQL_DEBT_FILE))
        ).then(
          (found) =>
            new Map([
              ...found.functions.map((p) => policyEntry(p.unit.identity, p)),
              ...found.refused.map((p) => policyEntry(p.identity, p, true)),
            ])
        )
      : Promise.resolve(new Map()))
  const declared = await declareFunctions({
    units: appUnits,
    facts: o.executeFacts,
    defaultSchema,
    parse: o.parse,
    plpgsql: await loadPlpgsqlParser(),
    newId: o.newId,
    schemaPath: o.schemaPath,
    functionPaths: laid.functionPaths,
    routinePaths: laid.routinePaths,
    described: elsewhere.units,
    existing: o.existing,
    derivedExecute: new Map(
      (kept?.functionExecute ?? []).map((e) => [
        e.identity,
        {
          purposes: e.purposes,
          ...(e.form === undefined ? {} : { form: e.form }),
        },
      ])
    ),
    policyFunctions,
    kinds,
  })
  // Гранти задекларованих функцій відтворює генератор: з виходу їх прибрано
  if (declared.dropped.size > 0)
    laid = layout(appUnits.filter((u) => !declared.dropped.has(u)))
  diagnostics.push(...laid.diagnostics, ...declared.diagnostics)
  for (const [path, text] of laid.files) generated.set(path, text)
  for (const [path, text] of declared.files) generated.set(path, text)

  const completed = assemble(generated, o.newId)
  const files = await withDebt(completed.files)
  // Режим ремонту: тека з помилками лише класу ремонту законна й дає модель
  const compiled = await compile(files, { repair: true })
  diagnostics.push(...completed.diagnostics, ...compiled.diagnostics)
  if (compiled.model !== undefined)
    diagnostics.push(
      ...lostExecute({
        facts: o.executeFacts,
        units: appUnits,
        compiled: compiled.model.sqlUnits,
        pending: declared.pending,
        parse: o.parse,
      }),
      ...sequenceDiagnostics(
        compiled.model,
        tables.filter((t) => tableNames.has(qualified(t.schema, t.name)))
      )
    )

  const sorted = sortDiagnostics(diagnostics)
  return {
    files,
    changes: sorted.some((d) => d.severity === "error" && !isRepairError(d))
      ? []
      : changesBetween(o.existing, files),
    diagnostics: sorted,
  }
}
