import { beforeAll, describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { platformBeforeTriggerName } from "../before-trigger-names"
import {
  NUMBER_ASSIGN_FUNCTION,
  NUMBER_REGISTRY_FUNCTION,
  numberingArgsFit,
  numberingNames,
  renderNumberingTrigger,
  triggerArgs,
} from "../numbering-units"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { COMMAND_FUNCTIONS } from "../rights/command-units"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { executeGrants } from "../sql/execute-grants"
import { functionIdentity } from "../sql/identity"
import {
  SHARED_TRIGGER_FUNCTIONS,
  platformTriggers,
} from "../platform-triggers"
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
let parse: SqlParser
beforeAll(async () => {
  await loadShapeParsers()
  parse = await loadSqlParser()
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
  const sharedProject = await compile(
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
  expectClean(sharedProject)
  numeric = sharedProject.model!
})

const ASSIGN = [
  "DECLARE",
  "  v_row jsonb := to_jsonb(NEW);",
  "  v_numeric boolean := TG_ARGV[1] = 'Number';",
  "  v_length integer := TG_ARGV[2]::integer;",
  "  v_number text := v_row ->> TG_ARGV[5];",
  "  v_prefix text := '';",
  "  v_setting text;",
  "  v_object text;",
  "  v_root uuid;",
  "  v_scope uuid;",
  "  v_period date;",
  "  v_n bigint;",
  "BEGIN",
  "  IF NOT (v_row ? TG_ARGV[5]) OR NOT (v_row ? TG_ARGV[8])",
  "    OR (TG_ARGV[6] <> '' AND NOT (v_row ? TG_ARGV[6]))",
  "    OR (TG_ARGV[7] <> '' AND NOT (v_row ? TG_ARGV[7])) THEN",
  "    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.config', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;",
  "  END IF;",
  "  IF v_number IS NOT NULL AND (v_numeric OR v_number <> '') THEN",
  "    RETURN NEW;",
  "  END IF;",
  "  IF NOT v_numeric AND TG_ARGV[9] <> '' THEN",
  "    v_setting := pg_catalog.current_setting('simetra.number_prefix', true);",
  "    IF v_setting IS NOT NULL AND v_setting <> '' THEN",
  "      SELECT c.object, c.root INTO v_object, v_root FROM simetra.command_current() AS c;",
  "      IF v_object = TG_ARGV[9] AND v_root = (v_row ->> TG_ARGV[8])::uuid THEN",
  "        IF v_setting ~ '[0-9]$' THEN",
  "          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.prefix';",
  "        END IF;",
  "        v_prefix := v_setting;",
  "      END IF;",
  "    END IF;",
  "  END IF;",
  "  IF TG_ARGV[7] <> '' THEN",
  "    v_scope := (v_row ->> TG_ARGV[7])::uuid;",
  "  END IF;",
  "  IF TG_ARGV[3] <> '' THEN",
  "    v_period := date_trunc(TG_ARGV[3], ((v_row ->> TG_ARGV[6])::timestamp with time zone AT TIME ZONE TG_ARGV[4]))::date;",
  "  END IF;",
  "  INSERT INTO simetra.number_counters AS c (numerator, scope, period, prefix, last_value)",
  "  VALUES (TG_ARGV[0]::uuid, v_scope, v_period, v_prefix, 1)",
  "  ON CONFLICT (numerator, scope, period, prefix) DO UPDATE SET last_value = c.last_value + 1",
  "  RETURNING c.last_value INTO v_n;",
  "  IF pg_catalog.char_length(v_n::text) > v_length - pg_catalog.char_length(v_prefix) THEN",
  "    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.overflow', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME, COLUMN = TG_ARGV[5];",
  "  END IF;",
  "  IF v_numeric THEN",
  "    v_number := v_n::text;",
  "  ELSE",
  "    v_number := v_prefix || pg_catalog.lpad(v_n::text, v_length - pg_catalog.char_length(v_prefix), '0');",
  "  END IF;",
  "  NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[5], v_number));",
  "  RETURN NEW;",
  "END",
].join("\n")

const REGISTRY = [
  "DECLARE",
  "  v_row jsonb;",
  "  v_numeric boolean := TG_ARGV[2] = 'Number';",
  "  v_unique boolean := TG_ARGV[9]::boolean;",
  "  v_number text;",
  "  v_scope uuid;",
  "  v_period date;",
  "  v_rows integer;",
  "  v_match text[];",
  "BEGIN",
  "  IF TG_OP = 'TRUNCATE' THEN",
  "    DELETE FROM simetra.numbers WHERE object = TG_ARGV[0]::uuid;",
  "    RETURN NULL;",
  "  END IF;",
  "  v_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;",
  "  IF NOT (v_row ? TG_ARGV[5]) OR NOT (v_row ? TG_ARGV[8])",
  "    OR (TG_ARGV[6] <> '' AND NOT (v_row ? TG_ARGV[6]))",
  "    OR (TG_ARGV[7] <> '' AND NOT (v_row ? TG_ARGV[7])) THEN",
  "    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.config', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;",
  "  END IF;",
  "  IF TG_OP IN ('UPDATE', 'DELETE') THEN",
  "    DELETE FROM simetra.numbers WHERE object = TG_ARGV[0]::uuid AND row_id = (to_jsonb(OLD) ->> TG_ARGV[8])::uuid;",
  "  END IF;",
  "  IF TG_OP = 'DELETE' THEN",
  "    RETURN NULL;",
  "  END IF;",
  "  v_number := v_row ->> TG_ARGV[5];",
  "  IF v_number IS NULL OR (NOT v_numeric AND v_number = '') THEN",
  "    RETURN NULL;",
  "  END IF;",
  "  IF TG_ARGV[7] <> '' THEN",
  "    v_scope := (v_row ->> TG_ARGV[7])::uuid;",
  "  END IF;",
  "  IF TG_ARGV[3] <> '' THEN",
  "    v_period := date_trunc(TG_ARGV[3], ((v_row ->> TG_ARGV[6])::timestamp with time zone AT TIME ZONE TG_ARGV[4]))::date;",
  "  END IF;",
  "  INSERT INTO simetra.numbers (object, row_id, numerator, scope, period, number, uniq)",
  "  VALUES (TG_ARGV[0]::uuid, (v_row ->> TG_ARGV[8])::uuid, TG_ARGV[1]::uuid, v_scope, v_period, v_number, v_unique)",
  "  ON CONFLICT DO NOTHING;",
  "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
  "  IF v_rows = 0 AND v_unique THEN",
  "    RAISE EXCEPTION USING ERRCODE = 'unique_violation', MESSAGE = 'duplicate key value violates unique constraint \"' || TG_ARGV[10] || '\"', CONSTRAINT = TG_ARGV[10], SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;",
  "  END IF;",
  "  v_match := regexp_match(v_number, CASE WHEN v_numeric THEN '^()([0-9]+)$' ELSE '^(.*?)([0-9]+)$' END);",
  "  IF v_match IS NOT NULL AND v_match[2]::numeric <= 9223372036854775807 THEN",
  "    INSERT INTO simetra.number_counters AS c (numerator, scope, period, prefix, last_value)",
  "    VALUES (TG_ARGV[1]::uuid, v_scope, v_period, v_match[1], v_match[2]::bigint)",
  "    ON CONFLICT (numerator, scope, period, prefix) DO UPDATE SET last_value = GREATEST(c.last_value, EXCLUDED.last_value);",
  "  END IF;",
  "  RETURN NULL;",
  "END",
].join("\n")

const unitsOf = (model: CompiledModel, table: string) =>
  model.sqlUnits.filter(
    (u) =>
      u.generator === "numbering" && u.identity.includes(`public.${table}.`)
  )
const shared = (model: CompiledModel, name: string) =>
  model.sqlUnits.find((u) => u.identity === `function:simetra.${name}()`)!
const trigger = (model: CompiledModel, table: string, name: string) =>
  unitsOf(model, table).find(
    (u) => u.identity === `trigger:public.${table}.${name}`
  )

const ARGS_INVOICE = `'${INVOICE}', 'String', '11', 'year', 'UTC', 'number', 'date', '', 'id'`
const REGISTRY_INVOICE = `'${INVOICE}', '${INVOICE}', 'String', 'year', 'UTC', 'number', 'date', '', 'id', 'true', 'invoice_number_unique'`

describe("numbering functions and triggers (нумерація §5.3)", () => {
  it("the shared assignment function takes the next counter value, refuses an overflow before lpad and reads columns only from to_jsonb(NEW)", () => {
    expect(bodyShape(shared(plain, "number_assign").sql)).toEqual(
      bodyShape(expectedFunction("simetra.number_assign", ASSIGN))
    )
  })

  it("the shared registry function removes the old row, inserts the new one and moves the counter of the parsed prefix", () => {
    expect(bodyShape(shared(plain, "number_registry").sql)).toEqual(
      bodyShape(expectedFunction("simetra.number_registry", REGISTRY))
    )
  })

  it("no dynamic SQL: the function bodies have no EXECUTE and no format()", () => {
    for (const name of ["number_assign", "number_registry"]) {
      expect(shared(plain, name).sql).not.toMatch(/\bEXECUTE\b(?! FUNCTION)/)
      expect(shared(plain, name).sql).not.toContain("format(")
    }
  })

  it("the shared functions are the same text in a project with and without the rights functions; only the edge to command_current differs", () => {
    for (const name of ["number_assign", "number_registry"])
      expect(shared(rights, name).sql).toBe(shared(plain, name).sql)
    expect(shared(plain, "number_assign").requires).toBeUndefined()
    expect(shared(rights, "number_assign").requires).toEqual([
      {
        type: "unit",
        identity: functionIdentity(
          COMMAND_FUNCTIONS.current.schema,
          COMMAND_FUNCTIONS.current.name,
          []
        ),
      },
    ])
    expect(shared(rights, "number_registry").requires).toBeUndefined()
  })

  it("the facts of the contract are the trigger arguments; the context label is empty without functions of rights and the object label with them", () => {
    expect(trigger(plain, "invoice", "invoice_simetra_number")!.tree).toEqual(
      tree(
        `CREATE TRIGGER invoice_simetra_number BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW WHEN (NEW.number IS NULL OR (NEW.number)::text = ''::text) EXECUTE FUNCTION simetra.number_assign(${ARGS_INVOICE}, '');`
      )
    )
    // Призначення спрацьовує лише на порожній номер (`WHEN`): `UPDATE` іншої
    // колонки не серіалізує рядок
    const task = numberingOfTask()
    const assign = trigger(rights, task, `${task}_simetra_number`)!
    expect(assign.sql).toContain(`'id', 'task');`)
    // Скоуплена таблиця передає колонку носія скоупу
    expect(assign.sql).toMatch(
      /, 'year', 'UTC', 'number', 'date', '\w+', 'id', /
    )
  })

  it("the triggers: BEFORE assignment, AFTER row registry, AFTER UPDATE only on a changed number, date or scope, AFTER TRUNCATE", () => {
    const sql = (name: string) =>
      trigger(plain, "invoice", `invoice_simetra_number${name}`)?.tree
    expect({
      registry: sql("_registry"),
      truncate: sql("_registry_truncate"),
      update: sql("_registry_update"),
    }).toEqual({
      registry: tree(
        `CREATE TRIGGER invoice_simetra_number_registry AFTER INSERT OR DELETE ON public.invoice FOR EACH ROW EXECUTE FUNCTION simetra.number_registry(${REGISTRY_INVOICE});`
      ),
      truncate: tree(
        `CREATE TRIGGER invoice_simetra_number_registry_truncate AFTER TRUNCATE ON public.invoice FOR EACH STATEMENT EXECUTE FUNCTION simetra.number_registry(${REGISTRY_INVOICE});`
      ),
      // `varchar` у умові — із `::text`, як друкує каталог
      update: tree(
        `CREATE TRIGGER invoice_simetra_number_registry_update AFTER UPDATE ON public.invoice FOR EACH ROW WHEN ((OLD.number)::text IS DISTINCT FROM (NEW.number)::text OR OLD.date IS DISTINCT FROM NEW.date) EXECUTE FUNCTION simetra.number_registry(${REGISTRY_INVOICE});`
      ),
    })
  })

  it("a scoped table also watches its scope carrier", () => {
    const task = numberingOfTask()
    const update = trigger(
      rights,
      task,
      `${task}_simetra_number_registry_update`
    )!
    expect(update.sql.match(/IS DISTINCT FROM/g)).toHaveLength(3)
  })

  it("a numeric number has no context label and registers as the canonical text", () => {
    const assign = trigger(numeric, "item", "item_simetra_number")!
    expect(assign.tree).toEqual(
      tree(
        `CREATE TRIGGER item_simetra_number BEFORE INSERT OR UPDATE ON public.item FOR EACH ROW WHEN (NEW.code IS NULL) EXECUTE FUNCTION simetra.number_assign('${SHARED}', 'Number', '12', '', 'UTC', 'code', '', '', 'id', '');`
      )
    )
    expect(
      trigger(numeric, "item", "item_simetra_number_registry")!.sql
    ).toContain(
      `'${ITEM}', '${SHARED}', 'Number', '', 'UTC', 'code', '', '', 'id', 'false', 'item_number_unique'`
    )
  })

  it("without autonumber there is no assignment trigger, the registry stays", () => {
    const label = unitsOf(plain, "label").map((u) => u.identity)
    expect(label).toEqual([
      "trigger:public.label.label_simetra_number_registry",
      "trigger:public.label.label_simetra_number_registry_truncate",
      "trigger:public.label.label_simetra_number_registry_update",
    ])
  })

  it("the functions are SECURITY DEFINER with an empty search_path, executable by nobody", () => {
    for (const name of ["number_assign", "number_registry"]) {
      const unit = shared(plain, name)
      const create = (
        unit.tree as {
          CreateFunctionStmt: {
            options: { DefElem: { defname: string; arg?: unknown } }[]
          }
        }
      ).CreateFunctionStmt
      expect(routineLanguage(unit.tree as never)).toBe("plpgsql")
      expect(
        create.options.find((o) => o.DefElem.defname === "security")?.DefElem
          .arg
      ).toEqual({ Boolean: { boolval: true } })
      expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
      expect(
        plain.sqlUnits
          .filter(
            (u) => u.class === "grant" && u.sql.includes(`simetra.${name}()`)
          )
          .map((u) => u.sql)
          .sort()
      ).toEqual(executeGrants(`simetra.${name}()`, [], "postgres").sort())
    }
  })

  it("the units of an object belong to it, the shared functions to nobody", () => {
    expect(
      new Set(unitsOf(plain, "invoice").map((u) => u.ownerObjectId))
    ).toEqual(new Set([INVOICE]))
    expect(shared(plain, "number_assign").ownerObjectId).toBeUndefined()
  })

  it("platformTriggers lists the four triggers of the family with the shared functions; they are shared trigger functions", () => {
    const table = { schema: "public", name: "invoice" }
    expect(
      platformTriggers(table)
        .filter((e) => e.family === "numbering")
        .map((e) => [e.trigger, e.function.name, e.generator])
    ).toEqual([
      ["invoice_simetra_number", "number_assign", "numbering"],
      ["invoice_simetra_number_registry", "number_registry", "numbering"],
      [
        "invoice_simetra_number_registry_update",
        "number_registry",
        "numbering",
      ],
      [
        "invoice_simetra_number_registry_truncate",
        "number_registry",
        "numbering",
      ],
    ])
    expect(SHARED_TRIGGER_FUNCTIONS).toContainEqual(NUMBER_ASSIGN_FUNCTION)
    expect(SHARED_TRIGGER_FUNCTIONS).toContainEqual(NUMBER_REGISTRY_FUNCTION)
  })

  it("the assignment trigger sorts between the language state and the touch trigger: Postgres orders BEFORE triggers by name bytes", () => {
    const table = "a".repeat(60)
    const names = numberingNames({ schema: "public", name: table })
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
    ])
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(63)
  })
})

describe("maintenance functions (нумерація §5.2, Р-К1-16)", () => {
  const fn = (model: CompiledModel, name: string, signature: string) =>
    model.sqlUnits.find(
      (u) => u.identity === `function:simetra.${name}(${signature})`
    )!
  const reseed = (model: CompiledModel) =>
    fn(model, "number_counter_reseed", "uuid,uuid")
  const rebuild = (model: CompiledModel) => fn(model, "numbers_rebuild", "uuid")
  const verify = (model: CompiledModel) => fn(model, "numbers_verify", "uuid")

  /** Вибірка реєстру з таблиці — літерал, незалежний від фрагмента генератора. */
  const INVOICE_SELECT = `SELECT '${INVOICE}'::uuid, t.id, '${INVOICE}'::uuid, NULL::uuid, date_trunc('year', (t.date::timestamp with time zone AT TIME ZONE 'UTC'))::date, t.number::text, true FROM public.invoice AS t WHERE t.number IS NOT NULL AND t.number::text <> ''`
  const ITEM_SELECT = `SELECT '${ITEM}'::uuid, t.id, '${ITEM}'::uuid, NULL::uuid, NULL::date, t.code::text, true FROM public.item AS t WHERE t.code IS NOT NULL AND t.code::text <> ''`
  // Спільний числовий нумератор: канонічний текст `n::text`, порожнього рядка немає
  const NUMERIC_SELECT = `SELECT '${ITEM}'::uuid, t.id, '${SHARED}'::uuid, NULL::uuid, NULL::date, t.code::text, false FROM public.item AS t WHERE t.code IS NOT NULL`
  const INSERT =
    "INSERT INTO simetra.numbers (object, row_id, numerator, scope, period, number, uniq)"

  it("the reseed takes the table lock before it computes, and assigns the registry maximum instead of GREATEST", () => {
    const sql = reseed(plain).sql
    const lock = sql.indexOf(
      "LOCK TABLE simetra.number_counters IN SHARE ROW EXCLUSIVE MODE;"
    )
    expect(lock).toBeGreaterThan(-1)
    expect(sql.indexOf("INSERT INTO simetra.number_counters")).toBeGreaterThan(
      lock
    )
    expect(sql).toContain("DO UPDATE SET last_value = EXCLUDED.last_value;")
    expect(sql).not.toContain("GREATEST")
    // Ключ — (нумератор, скоуп): `NULL` скоупу означає ключ без скоупу
    expect(sql).toContain(
      "n.numerator = p_numerator AND n.scope IS NOT DISTINCT FROM p_scope"
    )
  })

  it("the reseed is the same text in every project: it reads only the registry", () => {
    expect(reseed(rights).sql).toBe(reseed(plain).sql)
    expect(reseed(numeric).sql).toBe(reseed(plain).sql)
    expect(reseed(plain).requires).toBeUndefined()
  })

  it("the rebuild takes the table of the object, then the registry, and selects the rows with the same select as the verification", () => {
    const sql = rebuild(plain).sql
    for (const select of [INVOICE_SELECT, ITEM_SELECT])
      expect(sql).toContain(`${INSERT} ${select};`)
    for (const table of ["invoice", "item", "label"]) {
      const at = sql.indexOf(`LOCK TABLE public.${table} IN SHARE MODE;`)
      expect(at).toBeGreaterThan(-1)
      expect(
        sql.indexOf(
          "LOCK TABLE simetra.numbers IN SHARE ROW EXCLUSIVE MODE;",
          at
        )
      ).toBe(at + `LOCK TABLE public.${table} IN SHARE MODE;\n    `.length)
    }
    for (const select of [INVOICE_SELECT, ITEM_SELECT])
      expect(verify(plain).sql).toContain(`(${select}) AS e (`)
  })

  it("both functions have one branch for each object with numbering and refuse an unknown object", () => {
    const objects = [INVOICE, ITEM, LABEL]
    for (const unit of [rebuild(plain), verify(plain)]) {
      for (const id of objects) expect(unit.sql).toContain(`'${id}'::uuid`)
      expect(unit.sql).toContain(
        "RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'numbering.config';"
      )
    }
    expect(rebuild(plain).sql.match(/LOCK TABLE public\./g)).toHaveLength(3)
    expect(verify(plain).sql.match(/RETURN QUERY/g)).toHaveLength(4)
  })

  it("the functions are definer functions with an empty search_path and no dynamic SQL; the ones that read object tables switch row_security off", () => {
    for (const unit of [reseed(plain), rebuild(plain), verify(plain)]) {
      expect(unit.sql).toContain("SECURITY DEFINER")
      expect(unit.sql).toContain("SET search_path = ''")
      expect(unit.sql).not.toMatch(/\bEXECUTE\b(?! FUNCTION)/)
      expect(unit.sql).not.toContain("format(")
      expect(unit.generator).toBe("numbering")
    }
    expect(reseed(plain).sql).not.toContain("row_security")
    for (const unit of [rebuild(plain), verify(plain)])
      expect(unit.sql).toContain("SET row_security = off")
    expect(
      verify(plain).sql.startsWith(
        "CREATE OR REPLACE FUNCTION simetra.numbers_verify(p_object uuid DEFAULT NULL)\nRETURNS TABLE (object uuid, row_id uuid, problem text)"
      )
    ).toBe(true)
  })

  it("EXECUTE of the three functions is revoked from PUBLIC and from the roles of the API, and granted to nobody", () => {
    for (const [name, signature] of [
      ["number_counter_reseed", "uuid, uuid"],
      ["numbers_verify", "uuid"],
      ["numbers_rebuild", "uuid"],
    ] as const) {
      const grants = plain.sqlUnits
        .filter(
          (u) =>
            u.class === "grant" &&
            u.sql.includes(`FUNCTION simetra.${name}(${signature})`)
        )
        .map((u) => u.sql)
      expect(grants).toContain(
        `REVOKE EXECUTE ON FUNCTION simetra.${name}(${signature}) FROM PUBLIC;`
      )
      expect(grants.filter((sql) => sql.startsWith("GRANT"))).toEqual([])
      expect(grants.length).toBeGreaterThan(1)
    }
  })

  it("the functions that depend on the model are owned by no object; a project without numbering has none of them", () => {
    expect(rebuild(plain).ownerObjectId).toBeUndefined()
    expect(verify(plain).ownerObjectId).toBeUndefined()
    expect(rebuild(numeric).sql).toContain(`${INSERT} ${NUMERIC_SELECT};`)
    expect(rebuild(numeric).sql).not.toContain(INVOICE)
  })
})

describe("recognition by form (reverse generation without the model)", () => {
  const live = (table: string, name: string) => ({
    sql: trigger(plain, table, name)!.sql,
  })

  it("the arguments read back from the trigger text fit the table and are rendered again to the same tree", () => {
    const u = live("invoice", "invoice_simetra_number_registry_update")
    const args = triggerArgs(u.sql, parse)!
    expect(args).toHaveLength(11)
    const columns = ["id", "number", "date"]
    expect(numberingArgsFit("update", args, columns)).toBe(true)
    expect(
      renderNumberingTrigger(
        { schema: "public", name: "invoice" },
        "update",
        "invoice_simetra_number_registry_update",
        args,
        parse,
        new Map([["number", "character varying(11)"]])
      ).tree
    ).toEqual(
      trigger(plain, "invoice", "invoice_simetra_number_registry_update")!.tree
    )
  })

  it("arguments of another shape or naming a missing column are not the platform's", () => {
    const args = triggerArgs(
      live("invoice", "invoice_simetra_number_registry").sql,
      parse
    )!
    const columns = ["id", "number", "date"]
    expect(numberingArgsFit("registry", args.slice(1), columns)).toBe(false)
    expect(numberingArgsFit("registry", args, ["id", "number"])).toBe(false)
    expect(
      numberingArgsFit(
        "registry",
        args.map((a) => (a === "String" ? "Text" : a)),
        columns
      )
    ).toBe(false)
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
