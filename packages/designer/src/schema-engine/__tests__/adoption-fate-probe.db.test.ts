import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  compile,
  grantAtoms,
  identityKey,
  loadSqlParser,
  platformInstall,
  platformRecogniser,
  platformTriggers,
  readSqlUnits,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import {
  KIND_REGISTRY,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_SCHEMAS,
  diffCatalogModels,
  type CatalogModel,
  type CatalogTable,
  type CatalogUnit,
  type MetadataKind,
} from "simetra/model"
import {
  appliedCatalog,
  applyStateOwnership,
  compareWithDesired,
  desiredForApply,
  readApplyState,
  reverseGenerate,
  statementSubjects,
  type DbConnection,
  type EngineScope,
  type Extracted,
  type ExecuteFacts,
} from "simetra/schema"
import { createApplyDatabase, createPgDeltaEngine } from ".."
import {
  INVITATIONS,
  adminRoles,
  catalog as rightsCatalog,
  commandCoreLayer,
  languagesLayer,
  policyDomain,
  rootCreationDomain,
  writeRoles,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import { POLICY_SHELL } from "../../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  acceptDebt,
  customTable,
  metaFiles,
  profileLayer,
  project,
  uuid,
} from "../../../../simetra/test/support"
import {
  ENV,
  call,
  freshProject,
  options,
  useDatabaseToolsCleanup,
} from "../../__tests__/database-tools.support"
import {
  ownerLoginOf,
  planOn,
  withModelTarget,
} from "../../__tests__/support/db"
import { errors, schemaPath } from "./round-trip.support"

/**
 * Проба долі прийому (#661, задача 1): ПОСПОСТЕРІГАЄ, що прийом з нуля робить
 * сьогодні з кожною згенерованою одиницею бази, збудованої Simetra, і нічого не
 * судить. Фікстури розгортаються застосуванням (marker є). Дві межі: корпусу
 * (з `simetra`, як `adoptedFromScratch`) і робоча (схеми застосунку без
 * `simetra`, як `introspect`). Матриця йде в JSON за шляхом
 * `ADOPTION_FATE_PROBE_OUT`; тест стверджує лише, що фікстури компілюються
 * чисто й розгортаються. DB-рівень потрібен, бо «що прочитав двигун» і
 * «що застосував раннер» виходить лише з живого каталогу.
 */

useDatabaseToolsCleanup()

const PROVIDER = "postgres" as const
const engine = createPgDeltaEngine()
const reader = createApplyDatabase({ readOnly: true })

type Result =
  "platform-dropped" | "files-clean" | `files-refused:${string}` | "not-read"
type MarkerState = "equal" | "differs" | "absent" | "unreadable" | "no-target"
type Boundary = "corpus" | "shipped"

interface Row {
  fixture: string
  boundary: Boundary
  identity: string
  class: string
  generator: string
  family: string
  schema: string
  result: Result
  marker: MarkerState
  /** Лише таблиці: свідок із знімка marker. */
  witness?: "object" | "declared" | "none"
  /** Чи складена тека дає цю одиницю згенерованою (лише коли тека скомпілювалась). */
  derived: boolean | null
  /** Чим відмову прив'язано до одиниці. */
  basis?: string
  /** Стан застосування, чужий для моделі: не одиниця джерела. */
  origin: "source" | "applyState" | "unattributed"
}

interface PlanStepRow {
  id: string
  verb: string
  head: string
  class: string
  subject: string
  destroyed: string[]
  produced: string[]
}

const out: Record<string, unknown> = {}

afterAll(async () => {
  const path = process.env.ADOPTION_FATE_PROBE_OUT
  if (path === undefined || path === "") return
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(out, null, 1)}\n`)
})

/** Рядок `project.meta.json` на профіль `postgres`. */
function onPostgres(files: Map<string, string>): Map<string, string> {
  const meta = JSON.parse(files.get("project.meta.json")!) as object
  files.set(
    "project.meta.json",
    JSON.stringify({ ...meta, database: { provider: PROVIDER } })
  )
  return files
}

const STORAGE = { maxBytes: 1024, mediaTypes: ["image/png"] }
const ATTACHMENT_FILE = "catalogs/Attachment/Attachment.meta.json"

/** Фікстура 1: права, творець кореня, сховище (спробою — одна тека). */
const fixture1 = () =>
  policyDomain(
    writeRoles(),
    adminRoles(),
    commandCoreLayer(),
    languagesLayer(),
    INVITATIONS,
    profileLayer(),
    {
      [ATTACHMENT_FILE]: rightsCatalog(uuid(9990), "Attachment", "attachment", {
        scope: "none",
        storage: STORAGE,
      }),
    }
  )

/** Фікстура 1б: вид із `rootCreator` (як `rights-root-creator.test.ts`). */
const fixture1b = () => onPostgres(rootCreationDomain())

/** Фікстура 2: модель лише з «Користувачами». */
const fixture2 = () =>
  metaFiles({
    "project.meta.json": project({
      defaultSchema: "app",
      database: { provider: PROVIDER },
    }),
    "catalogs/Users/Users.meta.json": rightsCatalog(
      uuid(6003),
      "Users",
      "users",
      { role: "users", scope: "none" }
    ),
  })

/** Фікстура 3: без видів — `CustomTable`, definer- та invoker-функції, схема `app`. */
async function fixture3(): Promise<Map<string, string>> {
  const fn = (name: string, shell: string) =>
    `CREATE FUNCTION app.${name}() RETURNS int LANGUAGE sql ${shell} AS $$ SELECT 1 $$;`
  return acceptDebt(
    metaFiles({
      "project.meta.json": project({
        defaultSchema: "app",
        database: { provider: PROVIDER },
      }),
      "custom-tables/Notes/Notes.meta.json": customTable("Notes", {
        id: uuid(9201),
        physicalName: "notes",
        columns: [
          {
            id: uuid(9202),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          {
            id: uuid(9203),
            name: "note",
            physicalName: "note",
            type: "String",
            length: 20,
          },
        ],
        primaryKey: { name: "notes_pkey", columns: ["id"] },
      }),
      "sql/app/fns.sql": [
        fn(
          "definer_fn",
          `STABLE SECURITY DEFINER ${POLICY_SHELL.split("SECURITY DEFINER ")[1]}`
        ),
        fn("invoker_fn", "STABLE SET search_path = ''"),
      ].join("\n"),
      "sql/app/fns.functions.json": {
        functions: [
          { id: uuid(9301), function: { name: "definer_fn" }, callers: [] },
          {
            id: uuid(9302),
            function: { name: "invoker_fn" },
            callers: ["user"],
          },
        ],
      },
    })
  )
}

const FIXTURES: [
  string,
  () => Map<string, string> | Promise<Map<string, string>>,
][] = [
  ["f1-rights-storage", fixture1],
  ["f1b-root-creator", fixture1b],
  ["f2-users-only", fixture2],
  ["f3-no-kinds", fixture3],
]

const sorted = (values: Iterable<string>) => [...values].sort()
const asDiagnostic = (d: {
  code: string
  severity: string
  file: string
  pointer: string
  params?: unknown
}) => ({
  code: d.code,
  severity: d.severity,
  file: d.file,
  pointer: d.pointer,
  params: d.params ?? null,
})

/** Атрибуція вихідної одиниці: сімейство тригерів і їхніх функцій за реєстром. */
function familyMap(model: CompiledModel): Map<string, string> {
  const families = new Map<string, Set<string>>()
  const add = (key: string, family: string) => {
    const set = families.get(key) ?? new Set<string>()
    set.add(family)
    families.set(key, set)
  }
  for (const table of model.physical.tables)
    for (const t of platformTriggers({
      schema: table.schema,
      name: table.name,
    })) {
      const family = t.contentUpdate ? `${t.family}(contentUpdate)` : t.family
      for (const unit of model.sqlUnits) {
        if (
          unit.class === "trigger" &&
          identityKey(unit.identity) ===
            `${table.schema}.${table.name}.${t.trigger}`
        )
          add(`trigger|${unit.identity}`, family)
        if (
          unit.class === "function" &&
          unit.schema === t.function.schema &&
          unit.name === t.function.name
        )
          add(`function|${unit.identity}`, t.family)
      }
    }
  return new Map(
    [...families].map(([key, set]) => [key, sorted(set).join("|")])
  )
}

interface FolderFacts {
  /** Дослівні одиниці `.sql` теки: ключ `клас|ідентичність`. */
  units: Map<string, { file: string; line: number | undefined }>
  grantAtoms: Set<string>
  /** `CustomTable` теки: `схема.ім'я` → файл. */
  tables: Map<string, string>
  derived: Set<string> | null
  derivedAtoms: Set<string> | null
}

async function folderFacts(
  files: ReadonlyMap<string, string>,
  defaultSchema: string,
  parse: SqlParser
): Promise<FolderFacts> {
  const sources = [...files]
    .filter(([path]) => path.endsWith(".sql"))
    .map(([file, text]) => ({
      file,
      text,
      schema: /^sql\/([^/]+)\//.exec(file)?.[1] ?? defaultSchema,
    }))
  const read = readSqlUnits(sources, parse, [])
  const units = new Map<string, { file: string; line: number | undefined }>()
  const atoms = new Set<string>()
  for (const u of read.units) {
    units.set(`${u.class}|${u.identity}`, { file: u.file!, line: u.line })
    if (u.class === "grant")
      for (const a of grantAtoms(u.identity)) atoms.add(a)
  }
  const tables = new Map<string, string>()
  for (const [path, text] of files) {
    if (!path.endsWith(".meta.json")) continue
    const meta = JSON.parse(text) as {
      kind?: string
      schema?: string
      physicalName?: string
    }
    if (meta.kind === "CustomTable" && meta.physicalName !== undefined)
      tables.set(`${meta.schema ?? defaultSchema}.${meta.physicalName}`, path)
  }
  const compiled = await compile(new Map(files))
  const generated = compiled.model?.sqlUnits.filter((u) => u.file === undefined)
  return {
    units,
    grantAtoms: atoms,
    tables,
    derived:
      generated === undefined
        ? null
        : new Set(generated.map((u) => `${u.class}|${u.identity}`)),
    derivedAtoms:
      generated === undefined
        ? null
        : new Set(
            generated
              .filter((u) => u.class === "grant")
              .flatMap((u) => grantAtoms(u.identity))
          ),
  }
}

interface Read {
  extracted: Extracted
  facts: ExecuteFacts
  files: Map<string, string>
  diagnostics: ReturnType<typeof asDiagnostic>[]
  errorList: {
    code: string
    file: string
    params: Record<string, unknown>
  }[]
  folder: FolderFacts
}

/** Межа читання: extract із фактами → зворотна генерація з нуля → факти теки. */
async function readBoundary(
  target: DbConnection,
  scope: EngineScope,
  model: CompiledModel,
  parse: SqlParser
): Promise<Read> {
  const { extracted, facts } = await engine.extractWithExecuteFacts(
    target,
    scope
  )
  expect(errors(extracted.diagnostics)).toEqual([])
  const reversed = await reverseGenerate(extracted.model, {
    project: {
      name: model.project.name,
      defaultSchema: model.project.defaultSchema,
      attributeCase: model.project.naming.attributeCase,
      databaseProvider: model.project.database.provider,
    },
    existing: new Map(),
    newId: () => randomUUID(),
    schemaPath,
    parse,
    executeFacts: facts,
  })
  return {
    extracted,
    facts,
    files: new Map(reversed.files),
    diagnostics: reversed.diagnostics.map(asDiagnostic),
    errorList: errors(reversed.diagnostics).map((d) => ({
      code: d.code,
      file: d.file,
      params: (d.params ?? {}) as Record<string, unknown>,
    })),
    folder: await folderFacts(
      reversed.files,
      model.project.defaultSchema,
      parse
    ),
  }
}

const tableKey = (t: { schema: string; name: string }) =>
  `${t.schema}.${t.name}`

/** Свідок таблиці — із знімка marker (Р-ДП-4 (а)). */
function witnessOf(
  snapshot: unknown,
  table: { schema: string; name: string }
): "object" | "declared" | "none" {
  const snap = snapshot as {
    physical?: {
      tables?: {
        schema: string
        name: string
        origin?: { objectId?: string }
      }[]
    }
    objects?: { id: string; kind: string }[]
  }
  const found = snap.physical?.tables?.find(
    (t) => t.schema === table.schema && t.name === table.name
  )
  const objectId = found?.origin?.objectId
  if (objectId === undefined) return "none"
  const object = snap.objects?.find((o) => o.id === objectId)
  if (object === undefined) return "none"
  const def = KIND_REGISTRY[object.kind as MetadataKind]
  return def.declared && def.materializes === "table" ? "declared" : "object"
}

/** Результат одиниці на межі: у теці, прибрано як платформне чи не прочитано. */
function resultOf(
  read: Read | undefined,
  present: boolean,
  inFolder: { file: string; line?: number | undefined } | undefined,
  rowKey: string,
  unitFiles: Map<string, { file: string; line: number | undefined }>,
  tableFile: string | undefined
): { result: Result; basis?: string } {
  if (read === undefined || !present) return { result: "not-read" }
  if (inFolder === undefined && tableFile === undefined)
    return { result: "platform-dropped" }
  // Правило прив'язки відмови до одиниці: `params.identity`, потім
  // `params.schema`+`name`, далі файл (з рядком, якщо він є)
  const [cls, ...rest] = rowKey.split("|")
  const identity = rest.join("|")
  for (const d of read.errorList) {
    const p = d.params
    if (typeof p.identity === "string" && p.identity === identity)
      return { result: `files-refused:${d.code}`, basis: "identity" }
  }
  const file = inFolder?.file ?? tableFile
  for (const d of read.errorList) {
    if (d.file !== file) continue
    if (tableFile !== undefined)
      return { result: `files-refused:${d.code}`, basis: "table-file" }
    const sameFile = [...unitFiles.values()].filter((u) => u.file === file)
    if (typeof d.params.line === "number" && inFolder?.line !== undefined)
      return d.params.line === inFolder.line
        ? { result: `files-refused:${d.code}`, basis: "file-line" }
        : { result: "files-clean" }
    return {
      result: `files-refused:${d.code}`,
      basis: sameFile.length > 1 ? "file(shared)" : "file",
    }
  }
  void cls
  return { result: "files-clean" }
}

const atomsOf = (units: readonly { class: string; identity: string }[]) =>
  new Set(
    units
      .filter((u) => u.class === "grant")
      .flatMap((u) => grantAtoms(u.identity))
  )

interface MarkerSide {
  appliedUnits: Map<string, CatalogUnit>
  appliedAtoms: Set<string>
  appliedTables: Map<string, CatalogTable>
  unreadable: CatalogUnit[]
  recogniser: ReturnType<typeof platformRecogniser>
  snapshot: unknown
}

function markerOfUnit(
  unit: { class: string; identity: string },
  target: CatalogModel,
  side: MarkerSide
): MarkerState {
  if (unit.class === "grant") {
    const atoms = grantAtoms(unit.identity)
    if (!atoms.every((a) => atomsOf(target.units).has(a))) return "no-target"
    if (atoms.every((a) => side.appliedAtoms.has(a))) return "equal"
    return atoms.some((a) => side.appliedAtoms.has(a)) ? "differs" : "absent"
  }
  const targetUnit = target.units.find(
    (u) => u.class === unit.class && u.identity === unit.identity
  )
  if (targetUnit === undefined) return "no-target"
  const applied = side.appliedUnits.get(`${unit.class}|${unit.identity}`)
  if (applied === undefined)
    return side.unreadable.some(
      (u) => u.sql === targetUnit.sql || u.identity === targetUnit.identity
    )
      ? "unreadable"
      : "absent"
  return side.recogniser.unit(targetUnit) ? "equal" : "differs"
}

function markerOfTable(
  table: { schema: string; name: string },
  target: CatalogModel,
  side: MarkerSide
): MarkerState {
  const targetTable = target.tables.find((t) => tableKey(t) === tableKey(table))
  if (targetTable === undefined) return "no-target"
  const applied = side.appliedTables.get(tableKey(table))
  if (applied === undefined) return "absent"
  return diffCatalogModels(
    { tables: [applied], enumTypes: [], units: [] },
    { tables: [targetTable], enumTypes: [], units: [] },
    { columnOrder: false }
  ).length === 0
    ? "equal"
    : "differs"
}

const refText = (r: {
  kind: string
  schema: string
  table?: string
  name: string
}) =>
  `${r.kind}:${r.schema}.${r.table === undefined ? "" : `${r.table}.`}${r.name}`

const head = (sql: string) => sql.trim().split("\n")[0]!.slice(0, 140)

describe("adoption fate probe (observes, does not judge)", () => {
  it.each(FIXTURES)(
    "%s deploys with apply state and its adoption is recorded",
    async (name, build) => {
      const parse = await loadSqlParser()
      const compiled = await compile(await build())
      expect(errors(compiled.diagnostics)).toEqual([])
      const model = compiled.model!
      const desired = await desiredForApply(model)
      const fullScope = desired.scope
      const shipped: EngineScope = {
        ...fullScope,
        schemas: fullScope.schemas.filter(
          (s) => s !== "simetra" && !PROVIDER_SCHEMAS[PROVIDER].includes(s)
        ),
      }
      const families = familyMap(model)
      const owns = applyStateOwnership(model).owns

      await withModelTarget(model, async (url) => {
        const target: DbConnection = { url }
        const state = await reader.transaction(
          { url: ownerLoginOf(url) },
          "rollback",
          readApplyState
        )
        expect(state.status).toBe("applied")
        if (state.status !== "applied") return
        const applied = appliedCatalog(state.marker.catalog, parse)
        const side: MarkerSide = {
          appliedUnits: new Map(
            applied.catalog.units.map((u) => [`${u.class}|${u.identity}`, u])
          ),
          appliedAtoms: atomsOf(applied.catalog.units),
          appliedTables: new Map(
            applied.catalog.tables.map((t) => [tableKey(t), t])
          ),
          unreadable: applied.unreadable,
          recogniser: platformRecogniser(
            { tables: [], units: applied.catalog.units },
            parse
          ),
          snapshot: state.marker.snapshot,
        }

        const corpus = await readBoundary(target, fullScope, model, parse)
        const work = await readBoundary(target, shipped, model, parse)
        const reads: [Boundary, Read][] = [
          ["corpus", corpus],
          ["shipped", work],
        ]

        // Інструмент `introspect` — один виклик: чи збігається його підсумок з
        // власним читанням робочої межі
        const dir = await freshProject()
        const tool = await call(
          "introspect",
          {
            schemas: shipped.schemas,
            project: {
              name: model.project.name,
              attributeCase: model.project.naming.attributeCase,
              database: { provider: PROVIDER },
            },
          },
          options(dir, { [ENV]: url })
        )

        const rows: Row[] = []
        for (const [boundary, read] of reads) {
          const targetModel = read.extracted.model
          const targetUnits = new Set(
            targetModel.units.map((u) => `${u.class}|${u.identity}`)
          )
          const seen = new Set<string>()
          for (const u of model.sqlUnits) {
            const key = `${u.class}|${u.identity}`
            seen.add(key)
            const isGrant = u.class === "grant"
            const atoms = isGrant ? grantAtoms(u.identity) : []
            const present = isGrant
              ? atoms.every((a) => atomsOf(targetModel.units).has(a))
              : targetUnits.has(key)
            const inFolder = isGrant
              ? atoms.every((a) => read.folder.grantAtoms.has(a))
                ? { file: "(grants)", line: undefined }
                : undefined
              : read.folder.units.get(key)
            const fate = resultOf(
              read,
              present,
              inFolder,
              key,
              read.folder.units,
              undefined
            )
            rows.push({
              fixture: name,
              boundary,
              identity: u.identity,
              class: u.class,
              generator:
                u.generator ?? (u.file === undefined ? "none" : "verbatim"),
              family: families.get(key) ?? "-",
              schema: u.schema,
              ...fate,
              marker: markerOfUnit(u, corpus.extracted.model, side),
              derived:
                read.folder.derived === null
                  ? null
                  : isGrant
                    ? atoms.every((a) => read.folder.derivedAtoms!.has(a))
                    : read.folder.derived.has(key),
              origin: "source",
            })
          }
          for (const t of model.physical.tables) {
            const key = tableKey(t)
            const present = targetModel.tables.some((x) => tableKey(x) === key)
            const tableFile = read.folder.tables.get(key)
            const fate = resultOf(
              read,
              present,
              undefined,
              `table|${key}`,
              read.folder.units,
              tableFile
            )
            rows.push({
              fixture: name,
              boundary,
              identity: key,
              class: "table",
              generator: "table",
              family: "-",
              schema: t.schema,
              ...fate,
              marker: markerOfTable(t, corpus.extracted.model, side),
              witness: witnessOf(side.snapshot, t),
              derived: null,
              origin: "source",
            })
          }
          // Об'єкти цілі, яких джерело не має: стан застосування й решта
          const sourceTables = new Set(model.physical.tables.map(tableKey))
          for (const t of targetModel.tables) {
            if (sourceTables.has(tableKey(t))) continue
            const fate = resultOf(
              read,
              true,
              undefined,
              `table|${tableKey(t)}`,
              read.folder.units,
              read.folder.tables.get(tableKey(t))
            )
            rows.push({
              fixture: name,
              boundary,
              identity: tableKey(t),
              class: "table",
              generator: "none",
              family: "-",
              schema: t.schema,
              ...fate,
              marker: markerOfTable(t, corpus.extracted.model, side),
              witness: witnessOf(side.snapshot, t),
              derived: null,
              origin: owns(`table:${tableKey(t)}`)
                ? "applyState"
                : "unattributed",
            })
          }
          for (const u of targetModel.units) {
            const key = `${u.class}|${u.identity}`
            if (seen.has(key)) continue
            // Гранти джерела порівнюються атомами, тож цільовий грант без
            // одиниці-двійника за ідентичністю ще може бути покритий
            if (
              u.class === "grant" &&
              grantAtoms(u.identity).every((a) =>
                model.sqlUnits
                  .filter((s) => s.class === "grant")
                  .some((s) => grantAtoms(s.identity).includes(a))
              )
            )
              continue
            const fate = resultOf(
              read,
              true,
              read.folder.units.get(key),
              key,
              read.folder.units,
              undefined
            )
            rows.push({
              fixture: name,
              boundary,
              identity: u.identity,
              class: u.class,
              generator: "none",
              family: "-",
              schema: u.schema,
              ...fate,
              marker: markerOfUnit(u, corpus.extracted.model, side),
              derived: null,
              origin: owns(u.identity) ? "applyState" : "unattributed",
            })
          }
        }

        // Перший план після прийому робочою межею
        const adopted = await compile(new Map(work.files))
        let firstPlan: Record<string, unknown>
        if (adopted.model === undefined) {
          firstPlan = {
            compiled: false,
            errors: errors(adopted.diagnostics).map(asDiagnostic),
          }
        } else {
          // Дії бачимо й тоді, коли план відмовлено (`plan.identity-trigger-locked`):
          // звірка цілі з бажаним станом теки дає ті самі дії без вироку плану
          const wanted = await desiredForApply(adopted.model)
          const compared = await compareWithDesired(
            engine,
            { target: { url: ownerLoginOf(url) } },
            wanted.sql,
            wanted.scope,
            wanted.diagnostics
          )
          const actions =
            compared.status === "compared"
              ? compared.plan.actions.map((a) => ({
                  verb: a.verb,
                  head: head(a.sql),
                  destroys: a.destroys,
                  produces: a.produces,
                }))
              : []
          const outcome = await planOn(url, adopted.model)
          const steps: PlanStepRow[] =
            outcome.status === "planned"
              ? outcome.artifact.steps.map((s) => {
                  let subject: string
                  try {
                    const [first] = statementSubjects(s.sql, parse)
                    subject =
                      first === undefined
                        ? "-"
                        : "schema" in first
                          ? `${first.kind}:${first.schema}.${first.name}`
                          : first.kind
                  } catch {
                    subject = "unparsable"
                  }
                  return {
                    id: s.id,
                    verb: s.verb,
                    head: head(s.sql),
                    class: s.class,
                    subject,
                    destroyed: s.destroyed.map(refText),
                    produced: s.produced.map(refText),
                  }
                })
              : []
          firstPlan = {
            compiled: true,
            warnings: adopted.diagnostics.map(asDiagnostic),
            status: outcome.status,
            diagnostics: outcome.diagnostics.map((d) => ({
              code: d.code,
              severity: d.severity,
            })),
            steps,
            comparison: compared.status,
            actions,
          }
        }

        const install = await platformInstall(PROVIDER)
        const installUnits = new Set(
          install.units.map((u) => `${u.class}|${u.identity}`)
        )
        const installTables = new Set(install.tables.map(tableKey))
        const bySchema = (items: { schema: string }[]) =>
          Object.fromEntries(
            sorted(new Set(items.map((i) => i.schema))).map((s) => [
              s,
              items.filter((i) => i.schema === s).length,
            ])
          )

        out[name] = {
          scope: { corpus: fullScope.schemas, shipped: shipped.schemas },
          identitySource: PROVIDER_IDENTITY_SOURCES[PROVIDER].table,
          compileWarnings: compiled.diagnostics.map(asDiagnostic),
          applyStateStatus: state.status,
          unreadable: applied.unreadable.map((u) => ({
            class: u.class,
            identity: u.identity,
            sql: u.sql.slice(0, 200),
          })),
          modelDependent: {
            units: bySchema(
              model.sqlUnits.filter(
                (u) => !installUnits.has(`${u.class}|${u.identity}`)
              )
            ),
            tables: bySchema(
              model.physical.tables.filter(
                (t) => !installTables.has(tableKey(t))
              )
            ),
          },
          tool: {
            ok: tool.ok,
            written: tool.written ?? false,
            diagnostics: tool.diagnostics.map(asDiagnostic),
          },
          reads: Object.fromEntries(
            reads.map(([b, r]) => [
              b,
              {
                files: sorted(r.files.keys()),
                diagnostics: r.diagnostics,
                extractedUnits: r.extracted.model.units.length,
                extractedTables: r.extracted.model.tables.length,
                folderUnits: r.folder.units.size,
              },
            ])
          ),
          firstPlan,
          rows,
        }
      })
    },
    300_000
  )
})
