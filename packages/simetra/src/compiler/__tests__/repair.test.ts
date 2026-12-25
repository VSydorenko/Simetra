import { describe, expect, it } from "vitest"
import {
  addElement,
  applyChanges,
  compile,
  createObject,
  deleteElement,
  fixFiles,
  promoteObject,
  renameElement,
  type SchemaPathResolver,
} from "simetra/compiler"
import {
  diagnostic,
  newRepairErrors,
  repairKeys,
  type Diagnostic,
} from "../diagnostics"
import { completeAndCompile } from "../operations/fix"
import { compileInput } from "../operations/refuse"
import { declaredPolicyFiles } from "./fixtures/policy-function"
import {
  CATALOG_FILE,
  COUNTERPARTY_FILE,
  counterpartyMapping,
  promotionProject,
} from "./fixtures/promotion"
import {
  acceptDebt,
  catalog,
  metaFiles,
  project,
  SCOPE_FUNCTIONS_FILE,
  uuid,
} from "./helpers"
import { pinnedSettingsClause } from "../sql/head-settings"

function counter(start = 870_000): () => string {
  let n = start
  return () => uuid(++n)
}

const schemaPath: SchemaPathResolver = (file, schemaFile) =>
  `schemas-of/${file}/${schemaFile}`

const options = () => ({ schemaPath, newId: counter() })

const ITEM = "catalogs/Item/Item.meta.json"
const FNS = "sql/public/fns.sql"
const FNS_FUNCTIONS = "sql/public/fns.functions.json"
const TEAM_SQL = "sql/public/team.sql"
const TEAM_FUNCTIONS = "sql/public/team.functions.json"
const ADP = "sql/app/adp.sql"

const definer = (name: string) =>
  `CREATE FUNCTION ${name}() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;\n`

/**
 * Тека з помилками лише класу ремонту: недекларована definer-функція, яку
 * роль API виконує за типовими привілеями провайдера, — те, що лишає
 * зворотна генерація (спека декларацій функцій §5.5).
 */
function repairOnly(entries: Record<string, unknown> = {}) {
  return metaFiles({
    "project.meta.json": project(),
    [ITEM]: catalog("Item"),
    [FNS]: definer("public.f"),
    ...entries,
  })
}

const errors = (r: { diagnostics: readonly Diagnostic[] }) =>
  r.diagnostics.filter((d) => d.severity === "error")

const keys = (r: { diagnostics: readonly Diagnostic[] }) =>
  errors(r).map((d) => [d.code, d.params?.schema, d.params?.name])

const F_KEY = ["sql.definer-caller-unchecked", "public", "f"]

const addNote = {
  target: { kind: "Catalog" as const, name: "Item" },
  collection: "attributes",
  element: { name: "note", type: "Boolean" },
}

describe("the fixture", () => {
  it("has only one repair-class error", async () => {
    expect(keys(await compile(repairOnly()))).toEqual([F_KEY])
  })
})

// Інваріант 5: модель з помилками класу не доходить до плану.
describe("compile: repair mode", () => {
  it("without the option a folder with repair-class errors only gives no model", async () => {
    const compiled = await compile(repairOnly())
    expect(compiled.ok).toBe(false)
    expect(compiled.model).toBeUndefined()
  })

  it("with repair an error outside the class still gives no model", async () => {
    const compiled = await compile(
      repairOnly({
        [ITEM]: catalog("Item", {
          attributes: [
            {
              id: uuid(870_900),
              name: "owner",
              physicalName: "owner",
              type: "Ref",
              ref: { kind: "Catalog", name: "Missing" },
            },
          ],
        }),
      }),
      { repair: true }
    )
    expect(compiled.ok).toBe(false)
    expect(compiled.model).toBeUndefined()
  })

  it("fix on such a folder writes nothing", async () => {
    const result = await fixFiles(repairOnly(), options())
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(keys(result)).toEqual([F_KEY])
  })
})

describe("mutations on a folder with repair-class errors only", () => {
  it("add writes the result: ok false, written, the class errors in diagnostics", async () => {
    const files = repairOnly()
    const result = await addElement(files, addNote, options())
    expect(result.ok).toBe(false)
    expect(result.written).toBe(true)
    expect(result.changes.map((c) => c.path)).toEqual([ITEM])
    expect(keys(result)).toEqual([F_KEY])
    const after = applyChanges(files, result.changes)
    expect(
      (
        JSON.parse(after.get(ITEM)!) as { attributes: { name: string }[] }
      ).attributes.map((a) => a.name)
    ).toEqual(["note"])
  })

  it("create writes the result the same way", async () => {
    const result = await createObject(
      repairOnly(),
      { kind: "Catalog", name: "Store", data: {} },
      options()
    )
    expect(result.ok).toBe(false)
    expect(result.written).toBe(true)
    expect(result.changes.map((c) => c.path)).toEqual([
      "catalogs/Store/Store.meta.json",
    ])
    expect(keys(result)).toEqual([F_KEY])
  })

  it("on a clean folder add stays ok without written", async () => {
    const files = repairOnly()
    files.delete(FNS)
    const result = await addElement(files, addNote, options())
    expect(result.ok).toBe(true)
    expect(result.written).toBeUndefined()
  })

  it("refuses an input with an error outside the class", async () => {
    const files = repairOnly({ "catalogs/Broken/Broken.meta.json": "{" })
    const result = await addElement(files, addNote, options())
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(result.changes).toEqual([])
    expect(result.diagnostics[0]!.code).toBe("operation.input-invalid")
  })

  it("does not write a result with an error outside the class", async () => {
    const result = await addElement(
      repairOnly(),
      {
        ...addNote,
        element: {
          name: "owner",
          type: "Ref",
          ref: { kind: "Catalog", name: "Missing" },
        },
      },
      options()
    )
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(errors(result).map((d) => d.code)).toContain("reference.unresolved")
  })

  it("a declared function that becomes a set function loses its declaration in the same change", async () => {
    // Функція, задекларована без викликачів, стає функцією множини нового виду
    // скоупу: без переходу (§5.1) декларація на форму платформи була б новою
    // помилкою класу, а з ним зникає в тій самій зміні, тож результат
    // пишеться з помилкою класу входу.
    const files = repairOnly({
      // Без явного `none` новий вид скоупу вимагав би скоупу від `Item`.
      [ITEM]: catalog("Item", { scope: "none" }),
      [TEAM_SQL]: `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT NULL::uuid $$;\n`,
      [TEAM_FUNCTIONS]: JSON.stringify({
        functions: [
          {
            id: uuid(870_901),
            function: { name: "team_ids" },
            callers: [],
          },
        ],
      }),
    })
    expect(keys(await compile(files))).toEqual([F_KEY])
    const result = await addElement(
      files,
      {
        target: { kind: "Project" },
        collection: "scopeKinds",
        element: {
          name: "team",
          root: {
            external: { schema: "public", table: "teams", column: "id" },
          },
          setFunction: { schema: "public", name: "team_ids" },
        },
      },
      options()
    )
    expect(result.ok).toBe(false)
    expect(result.written).toBe(true)
    expect(keys(result)).toEqual([F_KEY])
    expect(result.changes.map((c) => [c.path, c.content === null])).toEqual([
      ["project.meta.json", false],
      [TEAM_FUNCTIONS, true],
    ])
    // Функція множини викликачів не має: перехід нічого не розширює.
    expect(result.diagnostics.map((d) => d.code)).not.toContain(
      "sql.declaration-platform-form-widens"
    )
  })

  // Функція множини викликачів не має (спека декларацій функцій §5.1): її
  // декларацію прибирає й чужа зміна, і `EXECUTE` від того не розширюється.
  it("an unrelated add removes the declaration of an existing set function", async () => {
    const files = repairOnly({
      "project.meta.json": project({
        scopeKinds: [
          {
            id: uuid(870_911),
            name: "team",
            physicalName: "team_id",
            root: {
              external: { schema: "public", table: "teams", column: "id" },
            },
            setFunction: { schema: "public", name: "team_ids" },
          },
        ],
      }),
      [ITEM]: catalog("Item", { scope: "none" }),
      [TEAM_SQL]: `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT NULL::uuid $$;\n`,
      [TEAM_FUNCTIONS]: JSON.stringify({
        functions: [
          {
            id: uuid(870_912),
            function: { name: "team_ids" },
            callers: [],
          },
        ],
      }),
    })
    // Функція множини — авторська (`team.sql`): спільний файл фікстури
    // створив би другу.
    files.delete(SCOPE_FUNCTIONS_FILE)
    const result = await addElement(files, addNote, options())
    expect(result.changes.map((c) => [c.path, c.content === null])).toEqual([
      [ITEM, false],
      [TEAM_FUNCTIONS, true],
    ])
    expect(keys(result)).toEqual([F_KEY])
    expect(result.diagnostics.map((d) => d.code)).not.toContain(
      "sql.declaration-platform-form-widens"
    )
  })

  // Функцій політик `add` не бачить: тека, яку судить перехід, ще не має id
  // нового елемента, і стадія моделі на ній не будується. Тож запис не
  // видаляє перехід, а називає помилка класу ремонту. Відмову від
  // розширення доводять випадки `fix` і `declare-function`.
  it("an unrelated add leaves the declaration of a policy function as it is", async () => {
    const files = declaredPolicyFiles({ f: [] })
    files.set(ITEM, JSON.stringify(catalog("Item", { scope: "none" })))
    const result = await addElement(files, addNote, options())
    expect(result.changes.map((c) => c.path)).toEqual([ITEM])
    expect(keys(result)).toEqual([
      ["sql.declaration-platform-form", "sets", "f"],
    ])
  })

  it("rename refuses", async () => {
    const result = await renameElement(repairOnly(), {
      target: { kind: "Catalog", name: "Item" },
      newName: "Goods",
    })
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(result.changes).toEqual([])
    expect(result.diagnostics[0]!.code).toBe("operation.input-invalid")
  })

  it("delete refuses", async () => {
    const result = await deleteElement(repairOnly(), {
      target: { kind: "Catalog", name: "Item" },
    })
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(result.changes).toEqual([])
    expect(result.diagnostics[0]!.code).toBe("operation.input-invalid")
  })
})

/**
 * Правило «до/після» хвоста мутації над теками, які мутація ще не вміє
 * породити сама (SQL правлять `declare-function` і людина): хвіст судить
 * лише різницю діагностик входу й результату.
 */
async function tail(before: Map<string, string>, after: Map<string, string>) {
  const input = await compileInput(before, { repair: true })
  if (!input.ok) throw new Error("the input must be accepted")
  return completeAndCompile(before, after, options(), new Set(), input.accepted)
}

// Помилка класу в сусідній таблиці промоції не заважає; план такої теки не
// приймає, доки помилка є.
describe("promote on a folder with repair-class errors only", () => {
  const OFF = "customTable.rls-off-reachable"
  const GRANTS = "sql/app/grants.sql"
  const read = (...tables: string[]) =>
    tables
      .map((t) => `GRANT SELECT ON TABLE app.${t} TO simetra_user;\n`)
      .join("")
  /** Тека промоції; `open` — таблиці без RLS, які читає роль запиту. */
  async function folder(open: string[], extra: Record<string, string> = {}) {
    const files = promotionProject({ module: false })
    const table = JSON.parse(files.get(COUNTERPARTY_FILE)!) as object
    if (open.includes("counterparties"))
      files.set(
        COUNTERPARTY_FILE,
        JSON.stringify({ ...table, rowLevelSecurity: "off" })
      )
    files.set(GRANTS, read(...open))
    for (const [path, text] of Object.entries(extra)) files.set(path, text)
    return acceptDebt(files)
  }
  const promote = (
    files: ReadonlyMap<string, string>,
    conversions: Record<string, "platform"> = {}
  ) => {
    const input = counterpartyMapping({ module: false })
    return promoteObject(
      files,
      { ...input, conversions: { ...input.conversions, ...conversions } },
      options()
    )
  }
  const GRANT = "grant:grant:table:app.counterparties:simetra_user:select"
  const NEIGHBOURS = [
    [OFF, "app", "counterparty_contacts"],
    [OFF, "app", "invoices"],
  ]

  it.each([
    [
      "the promoted table loses its error, the neighbours keep theirs",
      ["counterparties", "counterparty_contacts", "invoices"],
      [[OFF, "app", "counterparties"], ...NEIGHBOURS],
      { [GRANT]: "platform" as const },
    ],
    [
      "a table without the error is promoted beside tables with it",
      ["counterparty_contacts", "invoices"],
      NEIGHBOURS,
      {},
    ],
  ])("%s", async (_, open, before, conversions) => {
    const files = await folder(open)
    expect(keys(await compile(files)).sort()).toEqual(before)
    const result = await promote(files, conversions)
    expect(result.ok).toBe(false)
    expect(result.written).toBe(true)
    expect(result.record).toMatchObject({
      kind: "Catalog",
      tables: [{ from: "counterparties", to: "counterparty" }],
    })
    expect(keys(result).sort()).toEqual(NEIGHBOURS)
    const after = applyChanges(files, result.changes)
    expect(after.has(CATALOG_FILE)).toBe(true)
    expect(after.has(COUNTERPARTY_FILE)).toBe(false)
    // Без режиму ремонту — той самий перелік: план і застосування відмовлять
    const compiled = await compile(after)
    expect(compiled.model).toBeUndefined()
    expect(keys(compiled).sort()).toEqual(NEIGHBOURS)
  })

  it("the last promotion of such a table leaves no errors", async () => {
    const files = await folder(["counterparties"])
    const result = await promote(files, { [GRANT]: "platform" })
    expect(errors(result)).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.written).toBeUndefined()
  })

  it("refuses an input with an error outside the class", async () => {
    const files = await folder(["invoices"])
    files.set(ITEM, JSON.stringify(catalog("Item", { bogus: true })))
    const result = await promote(files)
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(result.changes).toEqual([])
    expect(result.record).toBeUndefined()
    expect(errors(result).map((d) => d.code)).toContain(
      "operation.input-invalid"
    )
  })

  // Функцію, яку кличе політика таблиці, судить помилка форми політики. Промоція
  // знімає політику, і та сама функція стає відкритою без перевірки викликача
  it("refuses a result with a new error of the class", async () => {
    const files = await folder(["invoices"], {
      "sql/app/helper.sql":
        definer("app.helper") +
        "GRANT EXECUTE ON FUNCTION app.helper() TO simetra_user;\n",
      "sql/app/policy.sql":
        "CREATE POLICY cp_read ON app.counterparties FOR SELECT TO simetra_user USING (app.helper() = 1);\n",
    })
    expect(keys(await compile(files)).sort()).toEqual([
      [OFF, "app", "invoices"],
      ["sql.policy-helper-correlated", "app", "helper"],
    ])
    const result = await promote(files, {
      "policy:app.counterparties.cp_read": "platform",
    })
    expect(keys(result).sort()).toEqual([
      [OFF, "app", "invoices"],
      ["sql.definer-caller-unchecked", "app", "helper"],
    ])
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(result.record).toBeUndefined()
  })
})

// Інваріант 6: мутація не додає помилки класу.
describe("the before/after rule", () => {
  it("refuses a result that removes one class error and adds another on another function", async () => {
    const before = repairOnly()
    const after = new Map(before)
    after.set(FNS, definer("public.g"))
    // Кількість та сама — різниться лише ключ.
    expect(errors(await compile(after))).toHaveLength(1)
    const result = await tail(before, after)
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(keys(result)).toEqual([
      ["sql.definer-caller-unchecked", "public", "g"],
    ])
  })

  it("accepts a result whose class errors were all on the input", async () => {
    const before = repairOnly({ "sql/public/g.sql": definer("public.g") })
    const after = new Map(before)
    after.delete("sql/public/g.sql")
    const result = await tail(before, after)
    expect(result.written).toBe(true)
    expect(keys(result)).toEqual([F_KEY])
  })

  // Ключ ADP — ідентичність одиниці: другий ADP на ту саму схему й роль з
  // іншим отримувачем — нова помилка класу, а не та сама.
  it("refuses a second ADP grant on an existing schema and role", async () => {
    const adp = (to: string) =>
      `ALTER DEFAULT PRIVILEGES FOR ROLE simetra_owner IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO ${to};\n`
    const before = await acceptDebt(repairOnly({ [ADP]: adp("simetra_anon") }))
    const after = await acceptDebt(
      repairOnly({ [ADP]: adp("simetra_anon") + adp("simetra_user") })
    )
    const result = await tail(before, after)
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(
      newRepairErrors(
        repairKeys(errors(await compile(before))),
        errors(result)
      ).map((d) => d.params?.name)
    ).toEqual([expect.stringContaining("simetra_user")])
  })
})

// §5.1: ключ — кортеж; ідентифікатори в лапках з крапкою не зливаються.
describe("newRepairErrors compares keys as tuples", () => {
  const at = (schema: string, name: string) =>
    diagnostic("sql.definer-caller-unchecked", FNS, "", {
      schema,
      name,
      function: `${schema}.${name}`,
    })

  it('{schema:"a.b",name:"c"} and {schema:"a",name:"b.c"} are different keys', () => {
    expect(
      newRepairErrors(repairKeys([at("a.b", "c")]), [at("a", "b.c")])
    ).toEqual([at("a", "b.c")])
  })

  it("the same tuple is not new, wherever the error points", () => {
    expect(
      newRepairErrors(repairKeys([at("a.b", "c")]), [
        { ...at("a.b", "c"), file: FNS_FUNCTIONS, pointer: "/functions/3" },
      ])
    ).toEqual([])
  })

  it("a different code on the same function is a different key", () => {
    const missing = diagnostic(
      "sql.declaration-check-missing",
      FNS_FUNCTIONS,
      "/functions/0",
      { schema: "public", name: "f" }
    )
    expect(newRepairErrors(repairKeys([at("public", "f")]), [missing])).toEqual(
      [missing]
    )
  })
})
