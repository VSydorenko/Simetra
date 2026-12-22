import { isObjectOrigin, objectTable } from "simetra/model"
import { parsePlPgSQLSync } from "@libpg-query/parser"
import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  authorTableColumns,
  contentChangeCondition,
  contentColumns,
} from "../mechanics-units"
import { effectsTables, writesByCommandContract } from "../contracts"
import { writesByCommand } from "../rights/facts"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { executeGrants } from "../sql/execute-grants"
import { maintenanceSql } from "../rights/guard-units"
import type { SqlUnit } from "../sql/units"
import {
  COMMENT_TABLE,
  CHECKLIST_TABLE,
  HOURS_TABLES,
  INVITATIONS,
  RATE_TABLE,
  REASSIGN_ACTION_ID,
  REGION_FILE,
  REGION_NOTES_TABLE,
  TASK_FILE,
  authorCarrier,
  compileRights,
  globalConstant,
  policyDomain,
  rightsFiles,
  singleTenantRights,
  writableRegister,
  writeRoles,
} from "./fixtures/rights"
import {
  bodyShape,
  expectedFunction,
  funcNames,
  loadShapeParsers,
  nodes,
  relationsOf,
  tree,
} from "./fixtures/sql-shape"
import { expectClean, uuid } from "./helpers"
import { snakeCaseTwin } from "./fixtures/snake-case"
import { kitchenSink } from "./fixtures/kitchen-sink"

let domain: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  const result = await compileRights(
    policyDomain(writeRoles(), writableRegister())
  )
  expectClean(result)
  domain = result.model!
})

const effects = (model: CompiledModel) =>
  model.sqlUnits.filter((u) => u.generator === "effects")

function unit(model: CompiledModel, identity: string): SqlUnit {
  const found = model.sqlUnits.find((u) => u.identity === identity)
  expect(found, identity).toBeDefined()
  return found!
}

const tableOf = (model: CompiledModel, name: string) =>
  objectTable(model.physical.tables.find((t) => t.name === name)!)

/** Відмова тригера ефектів — оракул тесту, а не генератора. */
const refuse = (table: string, column?: string) =>
  `RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'effect', TABLE = '${table}'` +
  (column === undefined ? "" : `, COLUMN = '${column}'`) +
  ";"

const raiseIf = (condition: string, table: string, column?: string) => [
  `IF ${condition} THEN`,
  refuse(table, column),
  "END IF;",
]

/** Жодна з колонок `columns` не змінилася на оновленні. */
const unchanged = (table: string, columns: readonly string[]) =>
  columns.flatMap((c) =>
    raiseIf(`OLD.${c} IS DISTINCT FROM NEW.${c}`, table, c)
  )

const onUpdate = (lines: readonly string[]) => [
  "IF TG_OP = 'UPDATE' THEN",
  ...lines,
  "END IF;",
]

const PREAMBLE = [
  "DECLARE",
  "  v_action text;",
  "  v_object text;",
  "  v_root uuid;",
  "BEGIN",
  "  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM simetra.command_current() AS c;",
  "  IF v_action IS NULL THEN",
  "    RETURN NULL;",
  "  END IF;",
]

const fnOf = (model: CompiledModel, table: string) =>
  unit(model, `function:public.${table}_simetra_effects()`)

describe("buildEffectsUnits", () => {
  it("checks the root row against the effects of the command action", () => {
    const t = "task"
    // Колонки порівняння — змістові без ключа (тригери ключа) і скоупу
    // (окрема умова, `docs/architecture/rights.md`
    // «Політики запису й ядро команди»). Авторство — механіка (спека П4 §6.8):
    // поза змістом, а автор рядка — серед незмінних (спека П4 §6.8).
    const content = contentColumns(tableOf(domain, t), "camelCase")
      .map((c) => c.name)
      .filter((c) => c !== "id" && c !== "org_id")
    expect(content).toEqual([
      "number",
      "date",
      "posted",
      "posted_at",
      "posted_by_id",
      "deletion_mark",
      "created_at",
      "assignee_id",
      "project_id",
      "region_id",
    ])
    const except = (...columns: string[]) =>
      content.filter((c) => !columns.includes(c))
    // Шапка `update` — уся шапка без колонок переходів
    // (`docs/architecture/rights.md` «Словник дій і граф вимог»), тож
    // оновлення порівнює саме їх. posted_at і posted_by_id пише лише ядро post:
    // `update` їх не змінює.
    const updateCompared = [
      "posted",
      "posted_at",
      "posted_by_id",
      "deletion_mark",
    ]
    const direction = (from: boolean, to: boolean) =>
      raiseIf(
        `OLD.posted IS DISTINCT FROM NEW.posted AND (OLD.posted IS DISTINCT FROM ${from} OR NEW.posted IS DISTINCT FROM ${to})`,
        t,
        "posted"
      )
    const onlyOp = (op: string) => raiseIf(`TG_OP NOT IN ('${op}')`, t)
    const body = [
      ...PREAMBLE,
      // Незмінні колонки — лише на оновленні: вставка під `create` свій
      // скоуп лише отримує (`docs/architecture/rights.md`
      // «Політики запису й ядро команди»). Ключ тут не перевіряється: його
      // тримають тригери ключа для будь-якого автора
      // (`docs/architecture/rights-administration.md`
      // «Ролі, дельти й рядки членства»).
      ...raiseIf(
        "TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id",
        t,
        "org_id"
      ),
      ...raiseIf(
        "TG_OP = 'UPDATE' AND OLD.created_by_id IS DISTINCT FROM NEW.created_by_id",
        t,
        "created_by_id"
      ),
      ...raiseIf(
        "TG_OP = 'INSERT' AND NEW.deletion_mark IS DISTINCT FROM false",
        t,
        "deletion_mark"
      ),
      ...raiseIf(
        "TG_OP = 'INSERT' AND NEW.posted IS DISTINCT FROM false",
        t,
        "posted"
      ),
      // Некореневий рядок — за природною `update`, а не вихід.
      "IF v_object <> 'task' OR NOT coalesce(OLD.id = v_root OR NEW.id = v_root, false) THEN",
      ...onUpdate(unchanged(t, updateCompared)),
      "RETURN NULL;",
      "END IF;",
      "IF v_action = 'create' THEN",
      ...onlyOp("INSERT"),
      "ELSIF v_action = 'update' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate(unchanged(t, updateCompared)),
      "ELSIF v_action = 'markDeletion' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate(unchanged(t, except("deletion_mark"))),
      "ELSIF v_action = 'delete' THEN",
      ...onlyOp("DELETE"),
      "ELSIF v_action = 'post' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate([
        ...unchanged(t, except("posted", "posted_at", "posted_by_id")),
        ...direction(false, true),
      ]),
      "ELSIF v_action = 'unpost' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate([
        ...unchanged(t, except("posted", "posted_at", "posted_by_id")),
        ...direction(true, false),
      ]),
      `ELSIF v_action = '${REASSIGN_ACTION_ID}' THEN`,
      ...onlyOp("UPDATE"),
      ...onUpdate(unchanged(t, except("assignee_id"))),
      "ELSE",
      refuse(t),
      "END IF;",
      "RETURN NULL;",
      "END",
    ].join("\n")
    expect(bodyShape(fnOf(domain, t).sql)).toEqual(
      bodyShape(expectedFunction("public.task_simetra_effects", body))
    )
    // Позначка видалення — рівно змістові колонки без неї (і без незмінних).
    expect(except("deletion_mark")).toEqual(
      content.filter((c) => c !== "deletion_mark")
    )
  })

  it("a tabular section follows its owner's effects, deletion cascades", () => {
    const t = CHECKLIST_TABLE
    const fk = tableOf(domain, t).foreignKeys.find(
      (k) => k.references.table === "task"
    )!
    expect(fk.columns).toEqual(["org_id", "parent_id"])
    const body = [
      ...PREAMBLE,
      // Скоуп рядка ТЧ і його власник незмінні (`docs/architecture/rights.md`
      // «Політики запису й ядро команди»): рядок не переходить ні до іншого
      // тенанта, ні до іншого документа.
      ...raiseIf(
        "TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id",
        t,
        "org_id"
      ),
      ...raiseIf(
        "TG_OP = 'UPDATE' AND OLD.parent_id IS DISTINCT FROM NEW.parent_id",
        t,
        "parent_id"
      ),
      "IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.task WHERE org_id = OLD.org_id AND id = OLD.parent_id) THEN",
      "RETURN NULL;",
      "END IF;",
      // Природна дія ТЧ — `update` власника з ТЧ: дозволено все.
      "IF v_object <> 'task' OR NOT coalesce(OLD.parent_id = v_root OR NEW.parent_id = v_root, false) THEN",
      "RETURN NULL;",
      "END IF;",
      "IF v_action = 'create' THEN",
      ...raiseIf("TG_OP NOT IN ('INSERT')", t),
      "ELSIF v_action = 'update' THEN",
      "ELSIF v_action = 'markDeletion' THEN",
      refuse(t),
      "ELSIF v_action = 'delete' THEN",
      refuse(t),
      "ELSIF v_action = 'post' THEN",
      refuse(t),
      "ELSIF v_action = 'unpost' THEN",
      refuse(t),
      `ELSIF v_action = '${REASSIGN_ACTION_ID}' THEN`,
      refuse(t),
      "ELSE",
      refuse(t),
      "END IF;",
      "RETURN NULL;",
      "END",
    ].join("\n")
    expect(bodyShape(fnOf(domain, t).sql)).toEqual(
      bodyShape(expectedFunction(`public.${t}_simetra_effects`, body))
    )
  })

  it("the scope column is compared only on update", () => {
    // `docs/architecture/rights.md` «Політики запису й ядро команди»: на
    // вставці `OLD` немає — новий рядок під `create` і рядок ТЧ свій скоуп лише
    // отримують, тож жодна умова з `NEW.org_id` не діє поза `UPDATE`.
    for (const table of ["task", CHECKLIST_TABLE]) {
      const conditions = bodyShape(fnOf(domain, table).sql).flatMap((s) =>
        s.expressions.filter((e) => e.role === "condition").map((e) => e.tree)
      )
      const scoped = conditions.filter((c) =>
        JSON.stringify(c).includes(
          '{"String":{"sval":"new"}},{"String":{"sval":"org_id"}}'
        )
      )
      expect(scoped, table).toEqual([
        tree(
          "SELECT TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id"
        ),
      ])
    }
  })

  it("protects membership acceptance and platform user fields on command updates", () => {
    const conditions = (table: string) =>
      bodyShape(fnOf(domain, table).sql)
        .flatMap((statement) => statement.expressions)
        .filter((expression) => expression.role === "condition")
        .map((expression) => expression.tree)
    expect(conditions("org_member")).toContainEqual(
      tree(
        "SELECT TG_OP = 'UPDATE' AND OLD.user_id IS DISTINCT FROM NEW.user_id AND NOT v_provision AND (OLD.user_id IS NOT NULL OR NEW.user_id IS DISTINCT FROM (SELECT simetra.current_user_id()) OR EXISTS (SELECT 1 FROM public.org_member AS member WHERE member.org_id = NEW.org_id AND member.user_id = NEW.user_id AND member.id <> NEW.id))"
      )
    )
    for (const column of ["invalid", "user_kind"]) {
      expect(conditions("users")).toContainEqual(
        tree(
          `SELECT TG_OP = 'UPDATE' AND OLD.${column} IS DISTINCT FROM NEW.${column}`
        )
      )
    }
    expect(fnOf(domain, "org_member").requires).toEqual(
      expect.arrayContaining([
        { type: "table", schema: "public", name: "org_member" },
        { type: "unit", identity: "function:simetra.current_user_id()" },
      ])
    )
  })

  // Спека запрошень §3, §4: вставка учасника під командою — лише порожнім чи
  // актором на будь-якому довіднику членства; видалення лише запрошення — там,
  // де вид має запрошення й відкрите ядро `delete`.
  it.each([
    ["without invitations", [], false],
    ["with invitations", [INVITATIONS], true],
  ] as const)(
    "membership insert and delete rules %s",
    async (_, layers, deletes) => {
      const result = await compileRights(policyDomain(writeRoles(), ...layers))
      expectClean(result)
      const conditions = bodyShape(fnOf(result.model!, "org_member").sql)
        .flatMap((statement) => statement.expressions)
        .filter((expression) => expression.role === "condition")
        .map((expression) => expression.tree)
      const insert = tree(
        "SELECT TG_OP = 'INSERT' AND NEW.user_id IS DISTINCT FROM (SELECT simetra.current_user_id()) AND NEW.user_id IS NOT NULL"
      )
      const remove = tree("SELECT TG_OP = 'DELETE' AND OLD.user_id IS NOT NULL")
      expect(conditions).toContainEqual(insert)
      if (deletes) expect(conditions).toContainEqual(remove)
      else expect(conditions).not.toContainEqual(remove)
    }
  )

  it("the registry and the contract forms of writing by command agree", async () => {
    // Стадія 4 судить за реєстром (`writesByCommand`), генератори — за
    // контрактом (`writesByCommandContract`): розбіжність дала б тригер без
    // зарезервованого імені чи резерв без тригера.
    const models = [
      (
        await compileRights(
          policyDomain(writeRoles(), writableRegister(), globalConstant())
        )
      ).model!,
      (await compileRights(kitchenSink())).model!,
    ]
    const seen = new Set<boolean>()
    for (const model of models) {
      const byId = new Map(model.objects.map((o) => [o.id, o]))
      for (const contract of model.contracts.rights) {
        const object = byId.get(contract.objectId)!
        expect(writesByCommand(object), contract.kindLabel).toBe(
          writesByCommandContract(contract)
        )
        seen.add(writesByCommandContract(contract))
      }
    }
    // Обидві відповіді трапляються: системні довідники прав лише читаються.
    expect([...seen].sort()).toEqual([false, true])
  })

  it("every table with effects has a reserved function name", async () => {
    // Резервування стадії 4 (`writesByCommand`) і умова генератора (контракт
    // з дією з DML) — дві форми одного предиката: на моделях з функціями прав
    // вони дають ті самі таблиці.
    const constant = (await compileRights(policyDomain(globalConstant())))
      .model!
    for (const model of [domain, constant]) {
      const byId = new Map(model.objects.map((o) => [o.id, o]))
      const reserved = effectsTables(model.physical)
        .filter(({ table }) =>
          writesByCommand(byId.get(table.origin.objectId)!)
        )
        .map(
          ({ table }) =>
            `function:${table.schema}.${table.name}_simetra_effects()`
        )
        .sort()
      const generated = effects(model)
        .filter((u) => u.class === "function")
        .map((u) => u.identity)
        .sort()
      expect(generated.length).toBeGreaterThan(0)
      expect(generated).toEqual(reserved)
    }
  })

  it("the effects function is a closed definer granted to nobody", () => {
    const units = effects(domain)
    const functions = units.filter((u) => u.class === "function")
    expect(functions.map((u) => u.identity)).toContain(
      "function:public.task_simetra_effects()"
    )
    for (const fn of functions) {
      const create = (
        fn.tree as {
          CreateFunctionStmt: {
            options: { DefElem: { defname: string; arg?: unknown } }[]
          }
        }
      ).CreateFunctionStmt
      expect(routineLanguage(fn.tree as never), fn.identity).toBe("plpgsql")
      expect(
        create.options.find((o) => o.DefElem.defname === "security")?.DefElem
          .arg,
        fn.identity
      ).toEqual({ Boolean: { boolval: true } })
      expect(hasEmptySearchPath(fn.tree as never), fn.identity).toBe(true)
      // `row_security = off`: власник під RLS дав би гучну помилку замість
      // тихого «власника немає» (як кроки копій носіїв, спека промоції §7.2).
      expect(
        nodes(create.options, "VariableSetStmt").map((v) => {
          const set = v as {
            name: string
            args: { A_Const: { sval?: { sval: string } } }[]
          }
          return [set.name, set.args[0]!.A_Const.sval?.sval]
        }),
        fn.identity
      ).toEqual([
        ["search_path", ""],
        ["row_security", "off"],
      ])
      const signature = fn.identity.slice("function:".length)
      expect(
        units
          .filter(
            (u) =>
              u.class === "grant" && u.sql.includes(`FUNCTION ${signature} `)
          )
          .map((u) => u.sql)
          .sort()
      ).toEqual(executeGrants(signature, []).sort())
      const table = tableOf(domain, fn.name.replace(/_simetra_effects$/, ""))
      const membership = domain.contracts.membership.find(
        (m) => m.objectId === table.origin.objectId
      )
      const parent =
        table.origin.tabularSectionId === undefined
          ? undefined
          : domain.physical.tables.find(
              (candidate) =>
                isObjectOrigin(candidate.origin) &&
                candidate.origin.objectId === table.origin.objectId &&
                candidate.origin.tabularSectionId === undefined &&
                candidate.origin.part === undefined
            )
      // Правила службових користувачів (спека М9 §5.2) читають
      // «Користувачів» і факт рівня: правило членства — вид у винятку
      // провізії, предикат рівня факту, вид у правилі входу; правило рівня
      // глобальних призначень — лише предикат рівня факту.
      const globalAssignments = domain.contracts.rightsCatalogs.some(
        (c) =>
          c.level.level === "global" &&
          c.assignments.objectId === table.origin.objectId
      )
      const service =
        parent !== undefined
          ? []
          : membership !== undefined
            ? relationsOf(
                tree(
                  "SELECT 1 FROM public.users AS su, public.users AS su, simetra.service_users AS f, public.users AS su"
                )
              )
            : globalAssignments
              ? relationsOf(
                  tree(
                    "SELECT 1 FROM public.users AS su, simetra.service_users AS f"
                  )
                )
              : []
      const expected = [
        ...service,
        ...(parent !== undefined
          ? relationsOf(tree(`SELECT 1 FROM ${parent.schema}.${parent.name}`))
          : membership !== undefined
            ? relationsOf(
                tree(
                  `SELECT 1 FROM ${membership.table.schema}.${membership.table.name} AS member`
                )
              )
            : []),
      ]
      expect(
        relationsOf(
          bodyShape(fn.sql).map((s) => s.expressions.map((e) => e.tree))
        ),
        fn.identity
      ).toEqual(expected)
    }
    expect(
      units.filter((u) => u.class === "grant" && u.sql.startsWith("GRANT"))
    ).toEqual([])
  })

  it("fires after the row is final and skips copy-only updates", () => {
    const comment = tableOf(domain, COMMENT_TABLE)
    expect(
      effects(domain)
        .filter(
          (u) =>
            u.class === "trigger" &&
            u.identity.startsWith(`trigger:public.${COMMENT_TABLE}.`)
        )
        .map((u) => u.tree)
    ).toEqual([
      tree(
        `CREATE TRIGGER ${COMMENT_TABLE}_simetra_effects AFTER INSERT OR DELETE ON public.${COMMENT_TABLE} FOR EACH ROW EXECUTE FUNCTION public.${COMMENT_TABLE}_simetra_effects();`
      ),
      tree(
        `CREATE TRIGGER ${COMMENT_TABLE}_simetra_effects_update AFTER UPDATE ON public.${COMMENT_TABLE} FOR EACH ROW WHEN (${contentChangeCondition(comment, "camelCase")}) EXECUTE FUNCTION public.${COMMENT_TABLE}_simetra_effects();`
      ),
    ])
    expect(
      unit(domain, "trigger:public.task.task_simetra_effects").tree
    ).toEqual(
      tree(
        "CREATE TRIGGER task_simetra_effects AFTER INSERT OR UPDATE OR DELETE ON public.task FOR EACH ROW EXECUTE FUNCTION public.task_simetra_effects();"
      )
    )
    expect(
      effects(domain).some(
        (u) => u.identity === "trigger:public.task.task_simetra_effects_update"
      )
    ).toBe(false)
  })

  it("a change of the author alone reaches the effects on a table with copies", async () => {
    // Копія носія `Note` виводиться з `createdBy`,
    // тож зміна лише `created_by_id` змінює й копію. Без авторства в
    // `watched` умова була б хибною, і незмінність автора тримав би лише
    // грант.
    const result = await compileRights(singleTenantRights(authorCarrier()))
    expectClean(result)
    const model = result.model!
    const changed = (columns: readonly string[]) =>
      columns.map((c) => `OLD.${c} IS DISTINCT FROM NEW.${c}`).join(" OR ")
    const when =
      `((${changed(["id", "code", "description", "deletion_mark", "predefined_name", "created_at", "text"])}) ` +
      `OR (${changed(["created_by_id", "updated_by_id"])})) ` +
      `OR NOT (${changed(["created_by_id_mentor_id"])})`
    expect(
      unit(model, "trigger:public.note.note_simetra_effects_update").tree
    ).toEqual(
      tree(
        `CREATE TRIGGER note_simetra_effects_update AFTER UPDATE ON public.note FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION public.note_simetra_effects();`
      )
    )
    expect(
      unit(model, "trigger:public.note.note_simetra_touch_update").tree
    ).toEqual(
      tree(
        `CREATE TRIGGER note_simetra_touch_update BEFORE UPDATE ON public.note FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION simetra.touch();`
      )
    )
    // Автор рядка — серед незмінних, автор зміни — ні (його примушує тригер).
    const conditions = bodyShape(fnOf(model, "note").sql)
      .flatMap((statement) => statement.expressions)
      .filter((expression) => expression.role === "condition")
      .map((expression) => expression.tree)
    expect(conditions).toContainEqual(
      tree(
        "SELECT TG_OP = 'UPDATE' AND OLD.created_by_id IS DISTINCT FROM NEW.created_by_id"
      )
    )
    expect(
      JSON.stringify(conditions).includes('{"String":{"sval":"updated_by_id"}}')
    ).toBe(false)
    expect(
      authorTableColumns(tableOf(model, "note"), "camelCase").map((c) => c.name)
    ).toEqual(["created_by_id", "updated_by_id"])
  })

  it("a snake_case project finds the platform user fields and the author by its styled names", async () => {
    // Близнюк у snake_case: `origin.standard` несе ім'я в стилі
    // проєкту, тож порівняння з літералом `userKind` пропустило б `user_kind`
    // (спека П4 §6.8), і тригер ефектів розійшовся б з camelCase.
    const snake = await compileRights(
      snakeCaseTwin(policyDomain(writeRoles(), writableRegister()))
    )
    expectClean(snake)
    const sql = (model: CompiledModel) =>
      effects(model).map((u) => [u.identity, u.sql])
    expect(sql(snake.model!)).toEqual(sql(domain))
  })

  it("refuses with the effect code and no row data", () => {
    // `opt_type` розбору plpgsql: 0 ERRCODE, 1 MESSAGE, 2 DETAIL, 3 HINT,
    // 4 COLUMN, 7 TABLE.
    const OPTION = { 0: "ERRCODE", 1: "MESSAGE", 2: "DETAIL", 3: "HINT" }
    let raises = 0
    for (const fn of effects(domain).filter((u) => u.class === "function")) {
      const parsed = parsePlPgSQLSync(fn.sql)
      for (const raise of nodes(parsed, "PLpgSQL_stmt_raise")) {
        raises += 1
        const options = new Map(
          (
            raise as {
              options: {
                PLpgSQL_raise_option: {
                  opt_type: number
                  expr: { PLpgSQL_expr: { query: string } }
                }
              }[]
            }
          ).options.map(({ PLpgSQL_raise_option: o }) => [
            o.opt_type,
            o.expr.PLpgSQL_expr.query,
          ])
        )
        expect(options.get(0), fn.identity).toBe("'42501'")
        expect(options.get(1), fn.identity).toBe("'command.forbidden'")
        expect(options.get(2), fn.identity).toBe("'effect'")
        expect(options.get(7), fn.identity).toMatch(/^'[a-z_]+'$/)
        for (const [type, query] of options) {
          if (type in OPTION) {
            expect(query, `${fn.identity} ${type}`).not.toMatch(/NEW\.|OLD\./)
          }
          // Значення відмови — лише літерали: даних рядка в ній немає.
          expect(query, fn.identity).toMatch(/^'[^']*'$/)
        }
      }
    }
    expect(raises).toBeGreaterThan(0)
  })

  // Єдиний виняток — вираз режиму обслуговування правил службових
  // користувачів (Р-ПМ1-8): поза ним прапорців функція не читає.
  it("reads no flags, depth or current user", () => {
    const maintenance = maintenanceSql()
    const withMaintenance: string[] = []
    for (const fn of effects(domain).filter((u) => u.class === "function")) {
      if (fn.sql.includes(maintenance)) withMaintenance.push(fn.name)
      const shape = bodyShape(fn.sql.split(maintenance).join("false"))
      const calls = funcNames(shape)
      expect(calls, fn.identity).not.toContain("current_setting")
      expect(calls, fn.identity).not.toContain("pg_trigger_depth")
      // `current_user`/`session_user` — не виклики, а вузли SQLValueFunction.
      expect(
        nodes(
          shape.map((s) => s.expressions.map((e) => e.tree)),
          "SQLValueFunction"
        ),
        fn.identity
      ).toEqual([])
    }
    expect(withMaintenance.sort()).toEqual([
      "global_role_assignments_simetra_effects",
      "org_member_simetra_effects",
    ])
  })

  it("no effects triggers on registers, constants or without rights functions", async () => {
    const tablesWithEffects = (model: CompiledModel) =>
      new Set(
        effects(model)
          .filter((u) => u.class === "trigger")
          .map((u) => u.identity.split(".")[1])
      )
    const onDomain = tablesWithEffects(domain)
    expect(onDomain.has("task")).toBe(true)
    expect(onDomain.has(CHECKLIST_TABLE)).toBe(true)
    for (const table of [REGION_NOTES_TABLE, ...Object.values(HOURS_TABLES)]) {
      expect(onDomain.has(table), table).toBe(false)
    }
    const constant = await compileRights(policyDomain(globalConstant()))
    expectClean(constant)
    expect(tablesWithEffects(constant.model!).has(RATE_TABLE)).toBe(false)
    // Константа без кореневої родини: «решта» за природною `update` на
    // вставці й оновленні, без умови кореня.
    const rate = constant
      .model!.sqlUnits.filter(
        (u) =>
          u.class === "policy" &&
          u.identity.startsWith(`policy:public.${RATE_TABLE}.`) &&
          /_(insert|update|delete)_(root|rest)_/.test(u.name)
      )
      .map((u) => u.name)
      .sort()
    expect(rate).toEqual([
      `${RATE_TABLE}_insert_rest_any`,
      `${RATE_TABLE}_update_rest_any`,
    ])
    expect(
      constant
        .model!.sqlUnits.filter((u) =>
          u.identity.startsWith(`policy:public.${RATE_TABLE}.`)
        )
        .map((u) => u.sql)
        .join(" ")
    ).not.toContain("command_root")
    const plain = await compileRights(rightsFiles())
    expect(effects(plain.model!)).toEqual([])
  })

  it("keeps long header and section effects functions distinct", async () => {
    const long = "e".repeat(60)
    const result = await compileRights(
      policyDomain({
        [TASK_FILE]: {
          physicalName: long,
          tabularSections: [
            {
              id: uuid(6511),
              name: "checklist",
              physicalName: `${long}_a`,
              attributes: [],
            },
          ],
        },
      })
    )
    expectClean(result)
    const identities = effects(result.model!)
      .filter((unit) => unit.class === "function")
      .map((unit) => unit.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })
})

describe("conditional publicRead: the mark unpublishes, a marked row is not published (Р-D1-10)", () => {
  const conditionalRegion = {
    [REGION_FILE]: { publicRead: { role: "anon", published: true } },
  }
  let conditional: CompiledModel
  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(writeRoles(), writableRegister(), conditionalRegion)
    )
    expectClean(result)
    conditional = result.model!
  })

  it("markDeletion requires published = false both ways, publish refuses a marked row", () => {
    const t = "region"
    const content = contentColumns(tableOf(conditional, t), "camelCase")
      .map((c) => c.name)
      .filter((c) => c !== "id" && c !== "org_id")
    expect(content).toEqual([
      "code",
      "description",
      "deletion_mark",
      "published",
      "predefined_name",
      "created_at",
    ])
    const except = (...columns: string[]) =>
      content.filter((c) => !columns.includes(c))
    // Обидві колонки — переходи: `update` їх лише порівнює.
    const transitions = ["deletion_mark", "published"]
    const direction = (from: boolean, to: boolean) =>
      raiseIf(
        `OLD.published IS DISTINCT FROM NEW.published AND (OLD.published IS DISTINCT FROM ${from} OR NEW.published IS DISTINCT FROM ${to})`,
        t,
        "published"
      )
    const onlyOp = (op: string) => raiseIf(`TG_OP NOT IN ('${op}')`, t)
    const body = [
      ...PREAMBLE,
      ...raiseIf(
        "TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id",
        t,
        "org_id"
      ),
      ...raiseIf(
        "TG_OP = 'INSERT' AND NEW.deletion_mark IS DISTINCT FROM false",
        t,
        "deletion_mark"
      ),
      ...raiseIf(
        "TG_OP = 'INSERT' AND NEW.published IS DISTINCT FROM false",
        t,
        "published"
      ),
      "IF v_object <> 'region' OR NOT coalesce(OLD.id = v_root OR NEW.id = v_root, false) THEN",
      ...onUpdate(unchanged(t, transitions)),
      "RETURN NULL;",
      "END IF;",
      "IF v_action = 'create' THEN",
      ...onlyOp("INSERT"),
      "ELSIF v_action = 'update' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate(unchanged(t, transitions)),
      "ELSIF v_action = 'markDeletion' THEN",
      ...onlyOp("UPDATE"),
      // Шапка позначки несе й `published`; зняття позначки теж не лишає
      // публікації — умова без напрямку позначки.
      ...onUpdate([
        ...unchanged(t, except(...transitions)),
        ...raiseIf("NEW.published IS DISTINCT FROM false", t, "published"),
      ]),
      "ELSIF v_action = 'delete' THEN",
      ...onlyOp("DELETE"),
      "ELSIF v_action = 'publish' THEN",
      ...onlyOp("UPDATE"),
      // Позначку `publish` не змінює, тож позначений рядок — відмова.
      ...onUpdate([
        ...unchanged(t, except("published")),
        ...direction(false, true),
        ...raiseIf(
          "NEW.deletion_mark IS DISTINCT FROM false",
          t,
          "deletion_mark"
        ),
      ]),
      "ELSIF v_action = 'unpublish' THEN",
      ...onlyOp("UPDATE"),
      ...onUpdate([
        ...unchanged(t, except("published")),
        ...direction(true, false),
      ]),
      "ELSE",
      refuse(t),
      "END IF;",
      "RETURN NULL;",
      "END",
    ].join("\n")
    expect(bodyShape(fnOf(conditional, t).sql)).toEqual(
      bodyShape(expectedFunction("public.region_simetra_effects", body))
    )
  })

  it("an object without the condition keeps its body", async () => {
    // Той самий домен без умови: тіла ефектів інших таблиць не залежать від
    // умови `Region`, а тіло `region` не має жодної перевірки пов'язаної колонки.
    const sqlOf = (model: CompiledModel) =>
      new Map(effects(model).map((u) => [u.identity, u.sql]))
    const plain = sqlOf(domain)
    const withCondition = sqlOf(conditional)
    for (const [identity, sql] of plain) {
      if (identity.includes("region_simetra_effects")) continue
      expect(withCondition.get(identity), identity).toBe(sql)
    }
    const region = plain.get("function:public.region_simetra_effects()")!
    expect(region).toBeDefined()
    // Позитивний контроль: той самий вираз знаходить перевірку в умовного.
    const coupledCheck = /IF NEW\.\w+ IS DISTINCT FROM/
    expect(
      withCondition.get("function:public.region_simetra_effects()")
    ).toMatch(coupledCheck)
    expect(region).not.toMatch(coupledCheck)
  })
})
