import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_OWNER_ROLES,
  SIGNAL_OUTBOX,
  isObjectTable,
  type CatalogModel,
} from "simetra/model"
import {
  GENERATOR_FATE,
  PLATFORM_FAMILY_FATE,
  compile,
  grantAtoms,
  platformInstall,
  readSqlUnits,
  type CompiledModel,
  type SqlUnit,
} from "simetra/compiler"
import {
  applyStateOwnership,
  engineScope,
  readApplyState,
  type MarkerRecord,
  renderDesiredState,
  reverseGenerate,
} from "simetra/schema"
import {
  catalog,
  customTable,
  FIXTURES,
  metaFiles,
  superuserClient,
  testProvider,
  testRoleName,
} from "../../../../simetra/test/support"
import {
  applyOn,
  dropRoles,
  ownerLoginOf,
  withIdentityTarget,
} from "../../__tests__/support/db"
import {
  SIMETRA_FOLDERS,
  fateMembers,
  kindlessDefinerFolder,
  kindlessInvokerFolder,
  simetraManaged,
} from "../../__tests__/support/adoption-fixtures"
import { PUBLIC_DEFAULT_CLASSES } from "../../__tests__/support/platform-install"
import { createApplyDatabase } from ".."
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  READ_POLICY,
  policyFiles,
} from "../../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  CATALOG_OUTBOX_TABLE,
  CATALOG_UNIT_FORMS,
} from "../../../../simetra/src/compiler/__tests__/fixtures/platform-catalog-forms"
import {
  DERIVED_GRANTS,
  PLATFORM_FAMILIES,
  PLATFORM_GENERATORS,
  SHARED_PLATFORM_OBJECTS,
} from "./fixtures/adoption-fate-literal"
import {
  deployedRoundTrip,
  engine,
  errors,
  expectRefusals,
  extractWithFacts,
  inTarget,
  kindsOf,
  parser,
  schemaPath,
  tableKeys,
  tableKeysOfFiles,
  withClient,
} from "./round-trip.support"

/**
 * Живі інваріанти «платформне — лише за вмістом» (спека П2 §9) на шляху
 * моделі: ціль — бажаний стан скомпільованої теки (установка й шар
 * платформи в `simetra`), за потреби змінений одним SQL, → `engine.extract`
 * з межею моделі (має `simetra`) → `reverseGenerate` з нуля. Тести
 * реєструються з файлу кожного профілю (`round-trip.db.test.ts`,
 * `round-trip.supabase.db.test.ts`), бо проєкт `db-supabase` читає лише свої
 * файли; хуки тіней — `useRoundTrip` того файлу.
 */

/** Помилка прийому: код і файл теки, куди лягла одиниця. */
type Refusal = { code: string; file: string }

/**
 * Прийом з нуля бази з бажаного стану `files`, після якого виконано
 * `mutation`. Повертає помилки зворотної генерації (з компіляцією теки).
 */
async function adoptedFromScratch(
  files: Map<string, string>,
  mutation: string
): Promise<Refusal[]> {
  const compiled = await compile(files)
  expect(errors(compiled.diagnostics)).toEqual([])
  const model = compiled.model!
  const { scope } = await engineScope(model)
  // Межа моделі — з `simetra`: інакше тест ішов би межею `introspect`, де
  // об'єкти платформи ховає політика двигуна, а не розпізнавач
  expect(scope.schemas).toContain(SIGNAL_OUTBOX.schema)
  return inTarget(renderDesiredState(model).sql, scope, async (target) => {
    if (mutation !== "") await withClient(target, (c) => c.query(mutation))
    const extracted = await engine.extract(target, scope)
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
      parse: parser(),
    })
    return errors(reversed.diagnostics).map((d) => ({
      code: d.code,
      file: d.file,
    }))
  })
}

/** Порожній проєкт профілю прогону: лише установка платформи. */
const emptyProject = () =>
  metaFiles({
    "project.meta.json": {
      name: "PlatformContent",
      defaultSchema: "app",
      database: { provider: testProvider() },
    },
  })

/** Проєкт з видом: таблиця виду несе механіку, тож база має `simetra.touch()`. */
const projectWithKind = () =>
  metaFiles({
    "project.meta.json": {
      name: "PlatformContent",
      defaultSchema: "app",
      database: { provider: testProvider() },
    },
    "catalogs/Item/Item.meta.json": catalog("Item"),
  })

/** Кластерна роль з тегом прогону на час `fn`; її створює суперкористувач стека. */
async function withTaggedRole<T>(fn: (role: string) => Promise<T>): Promise<T> {
  const role = testRoleName("platform_content")
  const client = await superuserClient()
  try {
    await client.query(`CREATE ROLE ${role} NOLOGIN`)
  } finally {
    await client.end()
  }
  try {
    return await fn(role)
  } finally {
    await dropRoles(role)
  }
}

const OUTBOX = `${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`

/** Чужий вміст під платформною ціллю чи ім'ям — гучна помилка теки. */
export function describeModelPathInvariants(): void {
  describe("from scratch over the model scope only the platform's content is the platform's", () => {
    // Контроль: та сама ціль без зміни приймається чисто, тож помилки нижче
    // дає саме зміна, а не форма каталогу
    it.each([
      ["an empty project", emptyProject],
      ["a project with a kind", projectWithKind],
    ])("%s is adopted without errors", async (_name, files) => {
      expect(await adoptedFromScratch(files(), "")).toEqual([])
    })

    // Пари нормалізації записано з живого extract; тут вони лишаються
    // формами живого каталогу на профілі прогону, інакше правило помічника
    // звіряло б не те, що дає база
    it("the recorded catalog forms are the live catalog's", async () => {
      const files = projectWithKind()
      const compiled = await compile(files)
      expect(errors(compiled.diagnostics)).toEqual([])
      const { scope } = await engineScope(compiled.model!)
      const live = await inTarget(
        renderDesiredState(compiled.model!).sql,
        scope,
        async (target) => (await engine.extract(target, scope)).model
      )
      const units = new Map(live.units.map((u) => [u.identity, u.sql]))
      expect(
        Object.fromEntries(
          Object.keys(CATALOG_UNIT_FORMS).map((id) => [id, units.get(id)])
        )
      ).toEqual(CATALOG_UNIT_FORMS)
      expect(
        live.tables.find(
          (t) =>
            t.schema === SIGNAL_OUTBOX.schema && t.name === SIGNAL_OUTBOX.name
        )
      ).toEqual(CATALOG_OUTBOX_TABLE)
    })

    it("a grant with the grant option under an install grant is refused", async () => {
      expect(
        await adoptedFromScratch(
          emptyProject(),
          `GRANT SELECT ON ${OUTBOX} TO ${PLATFORM_ROLES.signalConsumer} WITH GRANT OPTION`
        )
      ).toEqual([
        {
          code: "schema.reserved",
          file: `sql/simetra/grant__table__simetra_signal_outbox__${PLATFORM_ROLES.signalConsumer}__select.sql`,
        },
      ])
    })

    it("a grant on the outbox prune function to another role is refused", async () => {
      await withTaggedRole(async (role) => {
        expect(
          await adoptedFromScratch(
            emptyProject(),
            `GRANT EXECUTE ON FUNCTION simetra.signal_outbox_prune(interval) TO ${role}`
          )
        ).toEqual([
          {
            code: "schema.reserved",
            file: `sql/simetra/grant__function__simetra_signal_outbox_prune_interval__${role}__execute.sql`,
          },
        ])
      })
    })

    it("a grant on a shared mechanics function to another role is refused", async () => {
      await withTaggedRole(async (role) => {
        expect(
          await adoptedFromScratch(
            projectWithKind(),
            `GRANT EXECUTE ON FUNCTION simetra.touch() TO ${role}`
          )
        ).toEqual([
          {
            code: "schema.reserved",
            file: `sql/simetra/grant__function__simetra_touch__${role}__execute.sql`,
          },
        ])
      })
    })

    it("an outbox policy given to another role is refused", async () => {
      await withTaggedRole(async (role) => {
        expect(
          await adoptedFromScratch(
            emptyProject(),
            `ALTER POLICY signal_outbox_consumer_select ON ${OUTBOX} TO ${role}`
          )
        ).toEqual([
          {
            code: "schema.reserved",
            file: "sql/simetra/signal_outbox__signal_outbox_consumer_select.sql",
          },
        ])
      })
    })
  })
}

const OWNER = PROVIDER_OWNER_ROLES[testProvider()]
const USER = PROVIDER_API_ROLES[testProvider()].user

const POLICY_FUNCTION_FIXTURE =
  "a policy function of debt called by a verbatim policy"

/**
 * Фікстура з функцією політики (спека декларацій функцій §5.8): функцію
 * множини без параметрів кличе дослівна політика `SELECT` прийнятої таблиці,
 * і вона проходить форму — зворотна генерація не пише їй ні декларації, ні
 * дослівного гранту, а `EXECUTE` виводить платформа. Форма існує лише на
 * `supabase`: актор — `auth.uid()`. На `postgres` актор — лише
 * `simetra.current_user_id()`, яку дає шар «Користувачів»; сирий вираз над
 * `current_setting` — `actorUnbound`. Видів у ній немає, а предмет — форма
 * функції політики, не доля прийому: ціль — рендер бажаного стану (шлях 1).
 */
const POLICY_FUNCTION_FIXTURES: [string, () => Map<string, string>][] =
  testProvider() === "supabase"
    ? [
        [
          POLICY_FUNCTION_FIXTURE,
          () =>
            policyFiles(
              POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT(),
              POLICY_DEBT()
            ),
        ],
      ]
    : []

/**
 * Runs `fn` on a target where `model` is deployed by plan and apply, so the
 * database has its apply state (a marker), on the profile of the run.
 */
function withAppliedTarget<T>(
  model: CompiledModel,
  fn: (url: string) => Promise<T>
): Promise<T> {
  return withIdentityTarget(async (url) => {
    const applied = await applyOn(url, model)
    if (applied.status !== "committed")
      throw new Error(`the model did not apply: ${applied.status}`)
    return fn(url)
  })
}

/** The marker of an applied target, read as the owner login. */
async function appliedMarker(url: string): Promise<MarkerRecord> {
  const state = await createApplyDatabase({ readOnly: true }).transaction(
    { url: ownerLoginOf(url) },
    "rollback",
    readApplyState
  )
  if (state.status !== "applied")
    throw new Error(`the target has no applied state: ${state.status}`)
  return state.marker
}

/**
 * Спостереження прогону для повноти: член `kindBound` — серед
 * одиниць джерела фікстури, яку прийом відмовив помилкою бази Simetra; член
 * `platform` і похідні гранти — спостережені тестом еквівалентності на
 * фікстурі без видів. Наповнюють ті самі кейси корпусу, не окрема компіляція.
 */
const observed = {
  refused: new Map<string, Set<string>>(),
  derived: new Map<string, Set<string>>(),
  grants: new Set<string>(),
}

const note = (map: Map<string, Set<string>>, member: string, fixture: string) =>
  map.set(member, (map.get(member) ?? new Set()).add(fixture))

/** Проєкт нової теки прийому з проєкту джерела. */
const projectOf = (model: CompiledModel) => ({
  name: model.project.name,
  defaultSchema: model.project.defaultSchema,
  attributeCase: model.project.naming.attributeCase,
  databaseProvider: model.project.database.provider,
})

async function compiledSource(
  files: Map<string, string>
): Promise<CompiledModel> {
  const compiled = await compile(files)
  expect(errors(compiled.diagnostics)).toEqual([])
  return compiled.model!
}

/**
 * База Simetra з видами, розгорнута застосуванням (marker є), без теки:
 * рівно одна помилка `introspect.simetra-managed` з таблицями й об'єктами
 * видів компіляції джерела, і нічого не записано (спека П2 §9). Межа
 * читання — межа моделі з `simetra`, як у корпусі.
 */
async function expectSimetraManaged(
  fixture: string,
  files: Map<string, string>
): Promise<void> {
  const source = await compiledSource(files)
  const { scope } = await engineScope(source)
  await withAppliedTarget(source, async (url) => {
    const marker = await appliedMarker(url)
    const { extracted, facts } = await extractWithFacts({ url }, scope)
    const reversed = await reverseGenerate(extracted.model, {
      project: projectOf(source),
      existing: new Map(),
      newId: () => randomUUID(),
      schemaPath,
      parse: parser(),
      executeFacts: facts,
      marker,
    })
    expectRefusals(reversed.diagnostics, [
      { code: "introspect.simetra-managed", ...simetraManaged(source) },
    ])
    expect(reversed.changes).toEqual([])
    expect([...reversed.files.keys()]).toEqual([])
  })
  for (const member of fateMembers(source))
    note(observed.refused, member, fixture)
}

/**
 * Прийом з нуля бази без видів, розгорнутої застосуванням: межа моделі з
 * `simetra`, а об'єкти стану застосування з витягу прибирає те саме правило,
 * що й звірка плану (`applyStateOwnership`): їх веде раннер, а не тека.
 */
async function adoptedKindless(
  source: CompiledModel,
  url: string
): Promise<{
  catalog: CatalogModel
  reversed: Awaited<ReturnType<typeof reverseGenerate>>
}> {
  const marker = await appliedMarker(url)
  const { scope } = await engineScope(source)
  const { extracted, facts } = await extractWithFacts({ url }, scope)
  const { owns } = applyStateOwnership(source)
  const catalog: CatalogModel = {
    ...extracted.model,
    tables: extracted.model.tables.filter(
      (t) => !owns(`table:${t.schema}.${t.name}`)
    ),
    units: extracted.model.units.filter((u) => !owns(u.identity)),
  }
  const reversed = await reverseGenerate(catalog, {
    project: projectOf(source),
    existing: new Map(),
    newId: () => randomUUID(),
    schemaPath,
    parse: parser(),
    executeFacts: facts,
    marker,
  })
  return { catalog, reversed }
}

const tableKey = (t: { schema: string; name: string }) =>
  `${t.schema}.${t.name}`
const unitKey = (u: { class: string; identity: string }) =>
  `${u.class}|${u.identity}`
const grantAtomsOf = (units: readonly { class: string; identity: string }[]) =>
  new Set(
    units
      .filter((u) => u.class === "grant")
      .flatMap((u) => grantAtoms(u.identity))
  )

/** Об'єкти гранту без підпису: `function:simetra.touch`. */
const grantTargets = (identity: string) =>
  grantAtoms(identity).map((atom) => {
    const [, cls, object] = atom.split("|")
    return `${cls}:${object!.split("(")[0]}`
  })

/**
 * Ідентичності стану застосування в фікстурі без видів, ручним списком
 * (ключ `клас|ідентичність`), а не з `applyStateOwnership`: очікуваний бік
 * не залежить від предиката, який перевіряє. Таблиць стану в джерелі такої
 * фікстури немає.
 */
const KINDLESS_APPLY_STATE: ReadonlySet<string> = new Set([
  "grant|grant:grant:schema:simetra:simetra_signal_consumer:usage",
  "grant|grant:revoke:sequence:simetra.row_version:public:all",
  "grant|grant:revoke:sequence:simetra.row_version:simetra_anon:all",
  "grant|grant:revoke:sequence:simetra.row_version:simetra_user:all",
  "sequence|sequence:simetra.row_version",
])

/**
 * Очікувана доля одиниці фікстури без видів — лише з літералів
 * (`adoption-fate-literal.ts`) і установки провайдера, ніколи з запису:
 * установка й генератори долі `platform` — `derived`; спільні об'єкти
 * платформи в такій фікстурі не з'являються (їх спостерігає шлях 1 і
 * `mechanicsLoss`);
 * дослівний SQL і таблиці `CustomTable` — `files`; похідні гранти — ручна
 * таблиця; стан застосування — `applyState`; решта — `kindBound`, якої
 * в базі без видів бути не може, тож вона червоніє як нова розбіжність.
 */
async function expectedFates(
  source: CompiledModel
): Promise<Record<string, string>> {
  const install = await platformInstall(source.project.database.provider)
  const installUnits = new Set(install.units.map(unitKey))
  const installTables = new Set(install.tables.map(tableKey))
  const shared = (u: SqlUnit) =>
    u.class === "grant"
      ? grantTargets(u.identity).every((o) =>
          SHARED_PLATFORM_OBJECTS.includes(o)
        )
      : SHARED_PLATFORM_OBJECTS.includes(`${u.class}:${u.schema}.${u.name}`)
  const custom = new Set(
    source.objects.filter((o) => o.kind === "CustomTable").map((o) => o.id)
  )
  return Object.fromEntries([
    ...source.sqlUnits.map((u) => {
      const fate: string = KINDLESS_APPLY_STATE.has(unitKey(u))
        ? "applyState"
        : u.file !== undefined
          ? "files"
          : (DERIVED_GRANTS[u.identity] ??
            (installUnits.has(unitKey(u)) ||
            PLATFORM_GENERATORS.includes(u.generator ?? "") ||
            shared(u)
              ? "derived"
              : "kindBound"))
      return [unitKey(u), fate]
    }),
    ...source.physical.tables.map((t) => {
      const key = tableKey(t)
      const fate =
        isObjectTable(t) && custom.has(t.origin.objectId)
          ? "files"
          : installTables.has(key)
            ? "derived"
            : "kindBound"
      return [`table|${key}`, fate]
    }),
  ])
}

/**
 * Спостережена доля кожної одиниці й таблиці джерела (спека П2 §9, «Доля прийому»): `files` —
 * тека прийому має її дослівно; `derived` — вона є в прочитаному каталозі,
 * її немає у файлах, і бажаний стан прийнятої теки її має. Гранти — атомами
 * ідентичності; відкликання без власної одиниці є в каталозі як відсутність
 * привілею, який воно відкликає; `dropped` — є в каталозі, але ні у файлах, ні
 * в бажаному стані прийнятої теки. Об'єкти стану застосування
 * витяг уже не має: їх названо тим самим правилом.
 */

/**
 * Що тека прийому має понад джерело: дослівна одиниця, атом гранту чи
 * таблиця, яким у джерелі не відповідає одиниця чи таблиця з очікуваною
 * долею `files`. Без цього спостереження за одиницями джерела не бачило б
 * зайвого дослівного SQL.
 */
function folderExtras(
  source: CompiledModel,
  expected: Readonly<Record<string, string>>,
  files: ReadonlyMap<string, string>
): string[] {
  const read = readSqlUnits(
    [...files]
      .filter(([path]) => path.endsWith(".sql"))
      .map(([file, text]) => ({
        file,
        text,
        schema:
          /^sql\/([^/]+)\//.exec(file)?.[1] ?? source.project.defaultSchema,
      })),
    parser(),
    []
  )
  const verbatim = source.sqlUnits.filter(
    (u) => expected[unitKey(u)] === "files"
  )
  const atoms = grantAtomsOf(verbatim)
  return [
    ...read.units
      .filter((u) => u.class !== "grant")
      .map(unitKey)
      .filter((key) => expected[key] !== "files"),
    ...[...grantAtomsOf(read.units)].filter((atom) => !atoms.has(atom)),
    ...tableKeysOfFiles(files, source.project.defaultSchema)
      .map((key) => `table|${key}`)
      .filter((key) => expected[key] !== "files"),
  ]
}

async function observedFates(
  source: CompiledModel,
  catalog: CatalogModel,
  files: ReadonlyMap<string, string>
): Promise<Record<string, string>> {
  const adopted = await compile(new Map(files))
  expect(errors(adopted.diagnostics)).toEqual([])
  const desired = adopted.model!
  const read = readSqlUnits(
    [...files]
      .filter(([path]) => path.endsWith(".sql"))
      .map(([file, text]) => ({
        file,
        text,
        schema:
          /^sql\/([^/]+)\//.exec(file)?.[1] ?? source.project.defaultSchema,
      })),
    parser(),
    []
  )
  expect(read.diagnostics).toEqual([])
  const fileUnits = new Set(read.units.map(unitKey))
  const fileAtoms = grantAtomsOf(read.units)
  const fileTables = new Set(
    tableKeysOfFiles(files, source.project.defaultSchema)
  )
  const catalogUnits = new Set(catalog.units.map(unitKey))
  const catalogAtoms = grantAtomsOf(catalog.units)
  const desiredUnits = new Set(desired.sqlUnits.map(unitKey))
  const desiredAtoms = grantAtomsOf(desired.sqlUnits)
  const desiredTables = new Set(desired.physical.tables.map(tableKey))
  const catalogTables = new Set(catalog.tables.map(tableKey))
  const { owns } = applyStateOwnership(source)
  const fate = (inFiles: boolean, inCatalog: boolean, inDesired: boolean) =>
    inFiles
      ? "files"
      : inCatalog && inDesired
        ? "derived"
        : inCatalog
          ? "dropped"
          : `not read (desired: ${inDesired})`
  // Відкликання без власної одиниці каталог несе як відсутність привілею,
  // який воно відкликає; бажаний стан теки — лише як одиницю. `PUBLIC` має
  // типові привілеї на функції й типи (`acldefault`), а двигун читає лише
  // відхилення від них: там відкликання — лише явний атом каталогу
  const inCatalogAtom = (atom: string) => {
    if (catalogAtoms.has(atom)) return true
    const [action, cls, , role] = atom.split("|")
    if (action !== "revoke") return false
    if (role === "public" && PUBLIC_DEFAULT_CLASSES.has(cls!)) return false
    return !catalogAtoms.has(`grant|${atom.slice("revoke|".length)}`)
  }
  return Object.fromEntries([
    ...source.sqlUnits.map((u) => {
      if (owns(u.identity)) return [unitKey(u), "applyState"]
      if (u.class !== "grant")
        return [
          unitKey(u),
          fate(
            fileUnits.has(unitKey(u)),
            catalogUnits.has(unitKey(u)),
            desiredUnits.has(unitKey(u))
          ),
        ]
      const atoms = grantAtoms(u.identity)
      return [
        unitKey(u),
        fate(
          atoms.every((a) => fileAtoms.has(a)),
          atoms.every(inCatalogAtom),
          atoms.every((a) => desiredAtoms.has(a))
        ),
      ]
    }),
    ...source.physical.tables.map((t) => {
      const key = tableKey(t)
      if (owns(`table:${key}`)) return [`table|${key}`, "applyState"]
      return [
        `table|${key}`,
        fate(
          fileTables.has(key),
          catalogTables.has(key),
          desiredTables.has(key)
        ),
      ]
    }),
  ])
}

/**
 * Корпус прийому з нуля фікстур розгортання (спека П2 §9): кожна має
 * види, розгортається застосуванням (marker є) і без теки дає точну помилку
 * бази Simetra. Фікстура функції політики (лише `supabase`) видів не має:
 * вона йде повним ланцюжком §9 чужої бази.
 */
export function describeAdoptionFromScratch(): void {
  describe("adoption from scratch: a deployed fixture with kinds is refused as Simetra-managed", () => {
    for (const [name, fixture] of FIXTURES)
      it(
        name,
        () => expectSimetraManaged(name, fixture(testProvider())),
        300_000
      )
  })

  // Форма С9 (Р-980-1): каталог друкує політику як `( SELECT f() AS f)`, і
  // зворотна генерація пише саме цей текст; компіляція теки його приймає.
  if (testProvider() === "postgres") {
    describe("adoption from scratch: the catalog form of a wrapped current user", () => {
      it("a verbatim policy over (SELECT simetra.current_user_id()) comes back aliased and compiles", async () => {
        const column = (n: number, physicalName: string) => ({
          id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          name: physicalName.replace(/_(.)/g, (_, c: string) =>
            c.toUpperCase()
          ),
          physicalName,
          type: "UUID",
          notNull: true,
        })
        const debt = [
          "policy:public.docs.docs_own",
          `grant:grant:table:public.docs:${USER}:select`,
        ].sort()
        const files = metaFiles({
          "project.meta.json": {
            name: "PlatformContent",
            database: { provider: "postgres" },
          },
          "catalogs/Users/Users.meta.json": catalog("Users", {
            id: "00000000-0000-4000-8000-000000000070",
            role: "users",
            scope: "none",
          }),
          "custom-tables/Docs/Docs.meta.json": customTable("Docs", {
            physicalName: "docs",
            rowLevelSecurity: "enabled",
            columns: [column(7001, "id"), column(7002, "owner_id")],
            primaryKey: { name: "docs_pkey", columns: ["id"] },
          }),
          "sql/public/policies.sql": `CREATE POLICY docs_own ON public.docs FOR SELECT TO ${USER} USING (owner_id = (SELECT simetra.current_user_id()));\nGRANT SELECT ON TABLE public.docs TO ${USER};\n`,
          "sql-debt.json": { units: debt },
        })
        // Шар «Користувачів» — вид: зворотна генерація відмовляє його об'єкти
        // як платформні (помилки тут не предмет), тож повної теки не буде.
        // Предмет — текст політики, який дає каталог цілі, і його компіляція.
        const compiled = await compile(files)
        expect(errors(compiled.diagnostics)).toEqual([])
        const model = compiled.model!
        const { scope } = await engineScope(model)
        const printed = await inTarget(
          renderDesiredState(model).sql,
          scope,
          async (target) => {
            const extracted = await engine.extract(target, scope)
            expect(errors(extracted.diagnostics)).toEqual([])
            const reversed = await reverseGenerate(extracted.model, {
              project: projectOf(model),
              existing: new Map(),
              newId: () => randomUUID(),
              schemaPath,
              parse: parser(),
            })
            return [...reversed.files]
              .filter(([path]) => path.endsWith(".sql"))
              .map(([, text]) => text)
              .find((text) => text.includes("docs_own"))
          }
        )
        expect(printed, "the reversed policy file").toBeDefined()
        expect(printed).toMatch(
          /SELECT simetra\.current_user_id\(\) AS current_user_id\)/
        )
        // Текст каталогу — та сама форма С9: компіляція без `sql.bare-current-user`
        const again = await compile(
          new Map(files).set("sql/public/policies.sql", printed!)
        )
        expect(errors(again.diagnostics)).toEqual([])
      })
    })
  }

  // Порожній `describe` vitest вважає помилкою файлу
  if (POLICY_FUNCTION_FIXTURES.length === 0) return
  describe("adoption from scratch: a policy function survives the round trip", () => {
    for (const [name, fixture] of POLICY_FUNCTION_FIXTURES) {
      it(name, async () => {
        const { source, result } = await deployedRoundTrip(
          fixture(),
          new Map(),
          true
        )
        const model = result!.model
        // Таблиці повертаються як `CustomTable` з тими самими фізичними іменами
        expect(tableKeys(model)).toEqual(tableKeys(source))
        expect(
          kindsOf(model).filter(
            (kind) => kind !== "CustomTable" && kind !== "PgEnum"
          )
        ).toEqual([])
        // Усі файли `.sql` повернутої теки, а не фільтр за шляхом: понад
        // джерело тека має лише коментар схеми `public` з пресета Supabase
        // (таблиці фікстури стоять у `public`, тож схема в межі прийому)
        const verbatim = model.sqlUnits.filter((u) => u.file !== undefined)
        expect(verbatim.map((u) => u.identity).sort()).toEqual(
          [
            ...source.sqlUnits
              .filter((u) => u.file !== undefined)
              .map((u) => u.identity),
            "comment:schema:public",
          ].sort()
        )
        expect(
          verbatim
            .filter((u) => u.schema === SIGNAL_OUTBOX.schema)
            .map((u) => u.identity)
        ).toEqual([])
        // Функція політики після прийому — знову форма: без декларації й
        // дослівних грантів `EXECUTE`, а виведений грант ціль і тінь мають
        // однаковий — роль політики-викликача
        expect(
          [...result!.files.keys()].filter((path) =>
            path.endsWith(".functions.json")
          )
        ).toEqual([])
        expect(
          verbatim
            .filter(
              (u) =>
                u.class === "grant" &&
                u.identity.includes("function:public.f()")
            )
            .map((u) => u.identity)
        ).toEqual([])
        expect(
          model.sqlUnits
            .filter(
              (u) =>
                u.generator === "functionExecute" && u.sql.startsWith("GRANT ")
            )
            .map((u) => u.sql)
        ).toEqual([`GRANT EXECUTE ON FUNCTION public.f() TO ${USER};`])
        for (const shape of [result!.target, result!.shadow])
          expect(
            shape.acls
              .find((a) => a.object === "f:public.f()")
              ?.acl.map((item) => item.split("=")[0])
              .filter((role) => role !== "" && role !== OWNER)
              .sort()
          ).toEqual([USER])
      })
    }
  })
}

/**
 * Оракул долі прийому (спека П2 §9, «Доля прийому») на профілі `postgres`:
 * фікстури бази Simetra з видами — точна помилка бази Simetra; фікстура без
 * видів приймається, і доля кожної її одиниці дорівнює літералу; наприкінці —
 * повнота спостережень цього прогону. Реєструється після
 * `describeAdoptionFromScratch`: його фікстури теж спостереження повноти.
 */
export function describeAdoptionFate(): void {
  describe("adoption fate: a Simetra database with kinds is refused as Simetra-managed", () => {
    for (const [name, fixture] of SIMETRA_FOLDERS)
      it(name, () => expectSimetraManaged(name, fixture()), 300_000)
  })

  describe("adoption fate: a Simetra database without kinds is adopted, and every unit has the literal's fate", () => {
    it("a table and an invoker function", async () => {
      const source = await compiledSource(await kindlessInvokerFolder())
      const expected = await expectedFates(source)
      await withAppliedTarget(source, async (url) => {
        const { catalog, reversed } = await adoptedKindless(source, url)
        expectRefusals(reversed.diagnostics, [])
        expect(await observedFates(source, catalog, reversed.files)).toEqual(
          expected
        )
        expect(folderExtras(source, expected, reversed.files)).toEqual([])
      })
      for (const u of source.sqlUnits) {
        if (expected[unitKey(u)] !== "derived" || u.generator === undefined)
          continue
        note(observed.derived, `generator:${u.generator}`, "kindless")
      }
      for (const identity of Object.keys(DERIVED_GRANTS))
        if (expected[`grant|${identity}`] !== undefined)
          observed.grants.add(identity)
    }, 300_000)

    it("a definer function nobody may call keeps the caller refusal (#665)", async () => {
      // Після застосування функція має `EXECUTE` для ролей API, хоч джерело
      // їх відкликало (#665), тож прийом бачить викликачів, яких декларація
      // не дозволяє: відмова класу ремонту, як до блоку
      const source = await compiledSource(await kindlessDefinerFolder())
      await withAppliedTarget(source, async (url) => {
        const { reversed } = await adoptedKindless(source, url)
        expectRefusals(reversed.diagnostics, [
          {
            code: "sql.definer-caller-unchecked",
            schema: "app",
            name: "definer_fn",
          },
        ])
      })
    }, 300_000)
  })

  describe("adoption fate: completeness of the corpus", () => {
    it("every member of the fate record was observed by this run", () => {
      // Домен — ключі запису; бік спостереження — з літерала
      const members = [
        ...Object.keys(GENERATOR_FATE).map((g) => ({
          member: `generator:${g}`,
          platform: PLATFORM_GENERATORS.includes(g),
        })),
        ...Object.keys(PLATFORM_FAMILY_FATE).map((f) => ({
          member: `family:${f}`,
          platform: PLATFORM_FAMILIES.includes(f),
        })),
      ]
      expect(
        members
          .filter(({ member, platform }) =>
            platform
              ? !observed.derived.has(member)
              : !observed.refused.has(member)
          )
          .map(({ member }) => member)
      ).toEqual([])
      expect([...observed.grants].sort()).toEqual(
        Object.keys(DERIVED_GRANTS).sort()
      )
    })
  })
}
