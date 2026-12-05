import { beforeAll, describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { platformBeforeTriggerName } from "../before-trigger-names"
import { numberingNames } from "../numbering-units"
import { COMMAND_FUNCTIONS } from "../rights/command-units"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { executeGrants } from "../sql/execute-grants"
import { functionIdentity } from "../sql/identity"
import { platformTriggers } from "../platform-triggers"
import { TASK_ID, compiledPolicyDomain } from "./fixtures/rights"
import {
  bodyShape,
  expectedFunction,
  loadShapeParsers,
  tree,
} from "./fixtures/sql-shape"
import {
  catalog,
  document,
  expectClean,
  metaFiles,
  numerator,
  project,
} from "./helpers"

const INVOICE = "00000000-0000-4000-8000-0000000a0001"
const ITEM = "00000000-0000-4000-8000-0000000a0002"
const SHARED = "00000000-0000-4000-8000-0000000a0003"
const LABEL = "00000000-0000-4000-8000-0000000a0004"

/** Профіль `postgres` без ролей, а отже без функцій прав: префікса немає. */
let plain: CompiledModel
/** Домен політик: функції прав і `command_current` є, `Task` — скоупований документ. */
let rights: CompiledModel
/** Спільний числовий нумератор без періоду й без `unique`. */
let numeric: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  const compiled = await compile(
    metaFiles({
      "project.meta.json": project({ database: { provider: "postgres" } }),
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        id: INVOICE,
      }),
      "catalogs/Item/Item.meta.json": catalog("Item", { id: ITEM }),
      // Нумерація без автоматичного номера: призначення немає, реєстр є
      "catalogs/Label/Label.meta.json": catalog("Label", {
        id: LABEL,
        numbering: { autonumber: false },
      }),
    })
  )
  expectClean(compiled)
  plain = compiled.model!
  const withRights = await compiledPolicyDomain({})
  expectClean(withRights, { allow: ["rights.scope-kind-unread"] })
  rights = withRights.model!
  const shared = await compile(
    metaFiles({
      "project.meta.json": project({ database: { provider: "postgres" } }),
      "numerators/Common/Common.meta.json": numerator("Common", {
        id: SHARED,
        numberType: "Number",
        numberLength: 12,
        numberPeriodicity: "None",
        unique: false,
      }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        id: ITEM,
        numerator: { kind: "Numerator", name: "Common" },
      }),
    })
  )
  expectClean(shared)
  numeric = shared.model!
})

const unitsOf = (model: CompiledModel, table: string) =>
  model.sqlUnits.filter(
    (u) =>
      u.generator === "numbering" &&
      (u.identity.includes(`public.${table}_`) ||
        u.identity.includes(`public.${table}.`))
  )
const fn = (model: CompiledModel, name: string) =>
  model.sqlUnits.find((u) => u.identity === `function:public.${name}()`)!

const OVERFLOW =
  "RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.overflow', SCHEMA = 'public', TABLE = 'invoice', COLUMN = 'number';"

/** Оракул призначення документа: рядковий 11, період `Year`, без скоупу й без функцій прав. */
const ASSIGN_INVOICE = [
  "DECLARE",
  "  v_prefix text := '';",
  "  v_n bigint;",
  "  v_period date;",
  "  v_at timestamp with time zone;",
  "BEGIN",
  "  IF NOT (NEW.number IS NULL OR NEW.number = '') THEN",
  "    RETURN NEW;",
  "  END IF;",
  "  v_at := NEW.date;",
  "  v_period := date_trunc('year', (v_at AT TIME ZONE 'UTC'))::date;",
  "  INSERT INTO simetra.number_counters AS c (numerator, scope, period, prefix, last_value)",
  `  VALUES ('${INVOICE}'::uuid, NULL::uuid, v_period, v_prefix, 1)`,
  "  ON CONFLICT (numerator, scope, period, prefix) DO UPDATE SET last_value = c.last_value + 1",
  "  RETURNING c.last_value INTO v_n;",
  "  IF pg_catalog.char_length(v_n::text) > 11 - pg_catalog.char_length(v_prefix) THEN",
  `    ${OVERFLOW}`,
  "  END IF;",
  "  NEW.number := v_prefix || pg_catalog.lpad(v_n::text, 11 - pg_catalog.char_length(v_prefix), '0');",
  "  RETURN NEW;",
  "END",
].join("\n")

/** Оракул реєстру довідника: рядковий код, без періоду й скоупу, `unique`. */
const REGISTRY_ITEM = [
  "DECLARE",
  "  v_rows integer;",
  "  v_match text[];",
  "  v_period date;",
  "BEGIN",
  "  IF TG_OP = 'TRUNCATE' THEN",
  `    DELETE FROM simetra.numbers WHERE object = '${ITEM}'::uuid;`,
  "    RETURN NULL;",
  "  END IF;",
  "  IF TG_OP IN ('UPDATE', 'DELETE') THEN",
  `    DELETE FROM simetra.numbers WHERE object = '${ITEM}'::uuid AND row_id = OLD.id;`,
  "  END IF;",
  "  IF TG_OP = 'DELETE' THEN",
  "    RETURN NULL;",
  "  END IF;",
  "  IF (NEW.code IS NULL OR NEW.code = '') THEN",
  "    RETURN NULL;",
  "  END IF;",
  "  v_period := NULL::date;",
  "  INSERT INTO simetra.numbers (object, row_id, numerator, scope, period, number, uniq)",
  `  VALUES ('${ITEM}'::uuid, NEW.id, '${ITEM}'::uuid, NULL::uuid, v_period, NEW.code, true)`,
  "  ON CONFLICT DO NOTHING;",
  "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
  "  IF v_rows = 0 THEN",
  `    RAISE EXCEPTION USING ERRCODE = 'unique_violation', MESSAGE = 'duplicate key value violates unique constraint "item_number_unique"', CONSTRAINT = 'item_number_unique', SCHEMA = 'public', TABLE = 'item';`,
  "  END IF;",
  "  v_match := regexp_match(NEW.code, '^(.*?)([0-9]+)$');",
  "  IF v_match IS NOT NULL AND v_match[2]::numeric <= 9223372036854775807 THEN",
  "    INSERT INTO simetra.number_counters AS c (numerator, scope, period, prefix, last_value)",
  `    VALUES ('${ITEM}'::uuid, NULL::uuid, v_period, v_match[1], v_match[2]::bigint)`,
  "    ON CONFLICT (numerator, scope, period, prefix) DO UPDATE SET last_value = GREATEST(c.last_value, EXCLUDED.last_value);",
  "  END IF;",
  "  RETURN NULL;",
  "END",
].join("\n")

describe("buildNumberingUnits (нумерація §5.3)", () => {
  it("the assignment of a periodic string number takes the next counter value and refuses an overflow before lpad", () => {
    expect(bodyShape(fn(plain, "invoice_simetra_number").sql)).toEqual(
      bodyShape(
        expectedFunction("public.invoice_simetra_number", ASSIGN_INVOICE)
      )
    )
  })

  it("the registry function removes the old row, inserts the new one and moves the counter of the parsed prefix", () => {
    expect(bodyShape(fn(plain, "item_simetra_number_registry").sql)).toEqual(
      bodyShape(
        expectedFunction("public.item_simetra_number_registry", REGISTRY_ITEM)
      )
    )
  })

  it("without functions of rights the context is never read and the function has no edge to command_current", () => {
    const assign = fn(plain, "invoice_simetra_number")
    expect(assign.sql).not.toContain("command_current")
    expect(assign.sql).not.toContain("number_prefix")
    expect(assign.requires).toBeUndefined()
  })

  it("with functions of rights the prefix is read from the setting, then the non-strict context is asked for the root row", () => {
    const task = numberingOfTask()
    const assign = fn(rights, `${task}_simetra_number`)
    expect(assign.sql).toContain(
      "current_setting('simetra.number_prefix', true)"
    )
    // Безвинятковий `command_current`, не строгий `command_root`: імпорт і
    // мігратор пишуть без контексту
    expect(assign.sql).toContain(
      "SELECT c.object, c.root INTO v_object, v_root FROM simetra.command_current() AS c"
    )
    expect(assign.sql).not.toContain("command_root")
    expect(assign.sql).toContain("v_object = 'task' AND v_root = NEW.id")
    expect(assign.sql).toContain("IF v_setting ~ '[0-9]$' THEN")
    expect(assign.sql).toContain("MESSAGE = 'numbering.prefix'")
    expect(assign.requires).toEqual([
      {
        type: "unit",
        identity: functionIdentity(
          COMMAND_FUNCTIONS.current.schema,
          COMMAND_FUNCTIONS.current.name,
          []
        ),
      },
    ])
  })

  it("a scoped table keys the counter by the scope carrier of the row", () => {
    const task = numberingOfTask()
    const assign = fn(rights, `${task}_simetra_number`).sql
    expect(assign).toMatch(/v_scope := NEW\.\w+;/)
    expect(assign).toContain("VALUES (")
    expect(assign).toContain(", v_scope, v_period, v_prefix, 1)")
    const update = unitsOf(rights, task).find((u) =>
      u.identity.endsWith("_simetra_number_registry_update")
    )!
    // Умова зміни: номер, дата й носій скоупу
    expect(update.sql.match(/IS DISTINCT FROM/g)).toHaveLength(3)
  })

  it("a numeric number has no prefix and overflows by digits; it registers as the canonical text", () => {
    const assign = fn(numeric, "item_simetra_number").sql
    expect(assign).toContain("IF pg_catalog.char_length(v_n::text) > 12 THEN")
    expect(assign).toContain("NEW.code := v_n;")
    expect(assign).not.toContain("v_prefix ||")
    expect(assign).not.toContain("current_setting")
    const registry = fn(numeric, "item_simetra_number_registry").sql
    expect(registry).toContain("NEW.code::text")
    expect(registry).toContain("regexp_match(NEW.code::text, '^()([0-9]+)$')")
    // `unique` вимкнено: відмови унікальності в тригері немає
    expect(registry).not.toContain("unique_violation")
    expect(registry).toContain("false)")
  })

  it("without autonumber there is no assignment function or trigger, the registry stays", () => {
    const label = unitsOf(plain, "label").map((u) => u.identity)
    expect(label.filter((i) => i.includes("simetra_number()"))).toEqual([])
    expect(label).toContain("function:public.label_simetra_number_registry()")
    expect(label.some((i) => i.endsWith("label_simetra_number"))).toBe(false)
  })

  it("the functions are SECURITY DEFINER with an empty search_path, executable by nobody", () => {
    const create = (name: string) =>
      (
        fn(plain, name).tree as {
          CreateFunctionStmt: {
            options: { DefElem: { defname: string; arg?: unknown } }[]
          }
        }
      ).CreateFunctionStmt
    for (const name of [
      "invoice_simetra_number",
      "invoice_simetra_number_registry",
    ]) {
      expect(routineLanguage(fn(plain, name).tree as never)).toBe("plpgsql")
      expect(
        create(name).options.find((o) => o.DefElem.defname === "security")
          ?.DefElem.arg
      ).toEqual({ Boolean: { boolval: true } })
      expect(hasEmptySearchPath(fn(plain, name).tree as never)).toBe(true)
      expect(
        unitsOf(plain, "invoice")
          .filter((u) => u.class === "grant" && u.sql.includes(`${name}()`))
          .map((u) => u.sql)
          .sort()
      ).toEqual(executeGrants(`public.${name}()`, [], "postgres").sort())
    }
  })

  it("the triggers: BEFORE assignment, AFTER row registry, AFTER UPDATE only on a changed number, date or scope, AFTER TRUNCATE", () => {
    const trigger = (name: string) =>
      unitsOf(plain, "invoice").find(
        (u) => u.identity === `trigger:public.invoice.${name}`
      )?.tree
    expect({
      invoice_simetra_number: trigger("invoice_simetra_number"),
      invoice_simetra_number_registry: trigger(
        "invoice_simetra_number_registry"
      ),
      invoice_simetra_number_registry_truncate: trigger(
        "invoice_simetra_number_registry_truncate"
      ),
      invoice_simetra_number_registry_update: trigger(
        "invoice_simetra_number_registry_update"
      ),
    }).toEqual({
      invoice_simetra_number: tree(
        "CREATE TRIGGER invoice_simetra_number BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION public.invoice_simetra_number();"
      ),
      invoice_simetra_number_registry: tree(
        "CREATE TRIGGER invoice_simetra_number_registry AFTER INSERT OR DELETE ON public.invoice FOR EACH ROW EXECUTE FUNCTION public.invoice_simetra_number_registry();"
      ),
      invoice_simetra_number_registry_truncate: tree(
        "CREATE TRIGGER invoice_simetra_number_registry_truncate AFTER TRUNCATE ON public.invoice FOR EACH STATEMENT EXECUTE FUNCTION public.invoice_simetra_number_registry();"
      ),
      invoice_simetra_number_registry_update: tree(
        "CREATE TRIGGER invoice_simetra_number_registry_update AFTER UPDATE ON public.invoice FOR EACH ROW WHEN (OLD.number IS DISTINCT FROM NEW.number OR OLD.date IS DISTINCT FROM NEW.date) EXECUTE FUNCTION public.invoice_simetra_number_registry();"
      ),
    })
  })

  it("the units belong to the object and use the numbering generator", () => {
    const owners = new Set(
      unitsOf(plain, "invoice").map((u) =>
        [u.generator, u.ownerObjectId].join()
      )
    )
    expect([...owners]).toEqual([`numbering,${INVOICE}`])
  })

  it("platformTriggers lists the four triggers of the family with their functions", () => {
    const table = { schema: "public", name: "invoice" }
    expect(
      platformTriggers(table)
        .filter((e) => e.family === "numbering")
        .map((e) => [e.trigger, e.function.name, e.generator])
    ).toEqual([
      ["invoice_simetra_number", "invoice_simetra_number", "numbering"],
      [
        "invoice_simetra_number_registry",
        "invoice_simetra_number_registry",
        "numbering",
      ],
      [
        "invoice_simetra_number_registry_update",
        "invoice_simetra_number_registry",
        "numbering",
      ],
      [
        "invoice_simetra_number_registry_truncate",
        "invoice_simetra_number_registry",
        "numbering",
      ],
    ])
  })

  it("the assignment trigger sorts between the language state and the touch trigger: Postgres orders BEFORE triggers by name bytes", () => {
    const table = "a".repeat(60)
    const names = numberingNames({ schema: "public", name: table })
    expect(names.assignFn).toEqual({ schema: "public", name: names.assign })
    const order = [
      platformBeforeTriggerName(table, "simetra_language"),
      names.assign,
      platformBeforeTriggerName(table, "simetra_touch"),
    ]
    expect(
      [...order].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    ).toEqual(order)
    for (const name of [
      names.assign,
      names.registry,
      names.registryUpdate,
      names.registryTruncate,
      names.registryFn.name,
    ])
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(63)
  })
})

describe("the unique refusal of a number in the runtime catalog (Р-К1-13)", () => {
  it("the main table gets a synthetic unique entry named by the contract, on the number column", () => {
    const catalog = buildRuntimeCatalog(rights)
    const withNumbering = catalog.objects.flatMap((o) => {
      const contract = rights.contracts.numbering.find(
        (c) => c.objectId === o.id
      )
      return contract === undefined ? [] : [{ o, contract }]
    })
    expect(withNumbering.length).toBeGreaterThan(0)
    for (const { o, contract } of withNumbering) {
      expect(
        o.constraints.filter((c) => c.name === contract.uniqueName)
      ).toEqual(
        contract.unique
          ? [
              {
                name: contract.uniqueName,
                kind: "unique",
                columns: [contract.column],
              },
            ]
          : []
      )
    }
  })
})

/** Фізичне ім'я таблиці `Task` у домені політик (id документа — константа фікстури). */
function numberingOfTask(): string {
  const table = rights.physical.tables.find(
    (t) =>
      isObjectTable(t) &&
      t.origin.objectId === TASK_ID &&
      t.origin.tabularSectionId === undefined &&
      t.origin.part === undefined
  )!
  return table.name
}
