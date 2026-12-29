import { objectTable } from "simetra/model"
import { parsePlPgSQLSync } from "@libpg-query/parser"
import { beforeAll, describe, expect, it } from "vitest"
import type { CompileResult, CompiledModel } from "simetra/compiler"
import { tableRights } from "../contracts"
import {
  catalogCommandContracts,
  type CatalogCommandContract,
} from "../catalog-command/contracts"
import { rightsCheck } from "../catalog-command/rights-check"
import {
  buildCatalogCommandUnits,
  fieldsDiffer,
  keyColumns,
  referenceViolations,
} from "../catalog-command/units"
import { HIERARCHY_LOCK_SPACE } from "../hierarchy-units"
import { executeGrants } from "../sql/execute-grants"
import { hasPinReader } from "../platform/units"
import { hasEmptySearchPath, pinnedSettingProblem } from "../sql/closed-forms"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { ownerGraphOf } from "../stages/owner-closure"
import {
  TICKET_CHECKLIST_TABLE,
  catalog,
  commandCoreLayer,
  compileRights,
  compiledPolicyDomain,
  grant,
  objects,
  policyDomain,
  role,
  rootCreationDomain,
  ticketParentHandler,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { snakeCaseTwin } from "./fixtures/snake-case"
import {
  bodyShape,
  loadShapeParsers,
  lockStrengths,
  nodes,
  tree,
} from "./fixtures/sql-shape"
import { uuid } from "./helpers"

let parse: SqlParser
let plpgsql: PlpgsqlParser
let domain: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
  domain = await compiled(
    compileRights(policyDomain(writeRoles(), commandCoreLayer()))
  )
})

async function compiled(
  result: CompileResult | Promise<CompileResult>
): Promise<CompiledModel> {
  const { model, diagnostics } = await result
  expect(diagnostics).toEqual([])
  return model!
}

function contractOf(
  model: CompiledModel,
  table: string
): CatalogCommandContract {
  const found = catalogCommandContracts({
    access: model.contracts.access,
    rights: model.contracts.rights,
    physical: model.physical,
    objects: model.objects,
    folders: model.folders,
    attributeCase: model.project.naming.attributeCase,
    owners: ownerGraphOf(model.objects, model.project.defaultSchema),
    scopeRootIds: new Set(
      model.scopeKinds.flatMap((k) =>
        "objectId" in k.root ? [k.root.objectId] : []
      )
    ),
    subscriptions: model.contracts.eventSubscriptions,
    units: model.sqlUnits,
    parse,
    plpgsql,
  }).find((c) => c.table.name === table)
  expect(found, table).toBeDefined()
  return found!
}

const saveSql = (model: CompiledModel, table: string) => {
  const unit = model.sqlUnits.find(
    (u) => u.identity === `function:public.${table}_save(jsonb,int8,jsonb)`
  )
  expect(unit, table).toBeDefined()
  return unit!.sql
}

type Shape = ReturnType<typeof bodyShape>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** Індекс оператора `type`, чий перший вираз — дерево `sql`. */
const at = (shape: Shape, type: string, sql: string, from = 0) =>
  shape.findIndex(
    (s, i) =>
      i >= from && s.type === type && same(s.expressions[0]?.tree, tree(sql))
  )
const ifAt = (shape: Shape, condition: string, from = 0) =>
  at(shape, "if", `SELECT ${condition}`, from)
const rightsOf = (model: CompiledModel, table: string) =>
  tableRights(model.contracts.rights).find(
    (r) => r.objectId === contractOf(model, table).objectId
  )!
const mainOf = (model: CompiledModel, table: string) =>
  objectTable(model.physical.tables.find((t) => t.name === table)!)
const context = (action: string, label: string) =>
  `(SELECT simetra.command_action()) IS DISTINCT FROM '${action}' OR (SELECT simetra.command_root('${label}')) IS DISTINCT FROM v_in.id`
const lock = (table: string) =>
  `SELECT pg_advisory_xact_lock(${HIERARCHY_LOCK_SPACE}, 'public.${table}'::regclass::oid::int)`
/** Рядкові константи дерева в порядку обходу. */
const strings = (value: unknown) =>
  nodes(value, "A_Const").flatMap((c) => {
    const text = (c as { sval?: { sval: string } }).sval?.sval
    return text === undefined ? [] : [text]
  })
/** Рядкові константи масиву `ARRAY[…]` дерева. */
const arrayLiterals = (value: unknown) => strings(nodes(value, "A_ArrayExpr"))
/** Блоки plpgsql, чий власний обробник ловить `condition`. */
const handlerBlocks = (sql: string, condition: string) =>
  (
    nodes(parsePlPgSQLSync(sql), "PLpgSQL_stmt_block") as {
      body: unknown[]
      exceptions?: unknown
    }[]
  ).filter((b) => nodes(b.exceptions, "condname").includes(condition))
/** Вид вузла виразу дерева DML оператора. */
const dmlKind = (s: Shape[number]) =>
  ["InsertStmt", "UpdateStmt", "DeleteStmt"].find(
    (kind) => nodes(s.expressions[0]?.tree, kind).length > 0
  )

describe("buildCatalogCommandUnits — <t>_save", () => {
  it("порядок зміни: контекст → замок → версія → право «до» → поля → право «після» → UPDATE → GET DIAGNOSTICS", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const rights = rightsOf(domain, "ticket")
    const main = mainOf(domain, "ticket")
    const ctx = ifAt(shape, context("update", "ticket"))
    const lockAt = shape.findIndex(
      (s) => s.type === "execsql" && s.target?.variable === "v_old"
    )
    // Заданий `p_expected_values` заміняє версію полями (спека П4 §6.6).
    const version = ifAt(
      shape,
      "$3 IS NULL AND v_old.version IS DISTINCT FROM $2"
    )
    const before = ifAt(
      shape,
      `(${rightsCheck(rights, "update", main, "v_old", "update")}) IS NOT TRUE`
    )
    // Поля — після права над «до» (спека П4 §6.6): розбіжність не стає
    // оракулом змісту для того, кому дія над рядком не дозволена.
    const fields = ifAt(
      shape,
      fieldsDiffer(main, contractOf(domain, "ticket").updateKeys)
    )
    const after = ifAt(
      shape,
      `(${rightsCheck(rights, "update", main, "v_new", "update")}) IS NOT TRUE`
    )
    const update = shape.findIndex(
      (s, i) => i > ctx && dmlKind(s) === "UpdateStmt"
    )
    // Форма шапки без ключа (спека П4 §6.6) — другий `UPDATE` шапки.
    const lastUpdate = shape.findIndex(
      (s, i) =>
        i > update &&
        dmlKind(s) === "UpdateStmt" &&
        nodes(s.expressions[0]!.tree, "relname").includes("ticket")
    )
    const order = [ctx, lockAt, version, before, fields, after, update]
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(new Set(order).size).toBe(order.length)
    // Замок — `FOR NO KEY UPDATE` у дереві запиту рядка «до» (спека П4 §6.6):
    // `FOR UPDATE` конфліктував би з `KEY SHARE` RI-перевірок.
    expect(shape[lockAt]!.expressions[0]!.tree).toEqual(
      tree(
        "SELECT * FROM public.ticket r WHERE r.id = v_in.id FOR NO KEY UPDATE"
      )
    )
    expect(lockStrengths(shape[lockAt]!.expressions[0]!.tree)).toEqual([
      "LCS_FORNOKEYUPDATE",
    ])
    // `GET DIAGNOSTICS` іде одразу після `UPDATE` кожної форми, за
    // останньою — відмова на нулі.
    expect(shape[lastUpdate + 1]).toMatchObject({
      type: "getdiag",
      target: { variable: "v_count" },
    })
    expect(ifAt(shape, "v_count = 0", lastUpdate + 2)).toBe(lastUpdate + 2)
  })

  it("порядок створення: контекст → exists → посилання → копії → право → INSERT", () => {
    const contract = contractOf(domain, "task_comment")
    const shape = bodyShape(saveSql(domain, "task_comment"))
    const rights = rightsOf(domain, "task_comment")
    const main = mainOf(domain, "task_comment")
    const [link] = contract.carrierLinks
    const copy = link!.copies[0]!
    const ctx = ifAt(shape, context("create", "task_comment"))
    const exists = at(
      shape,
      "perform",
      "SELECT 1 FROM public.task_comment r WHERE r.id = v_in.id"
    )
    const reference = ifAt(
      shape,
      "v_new.task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.task g WHERE g.id = v_new.task_id)"
    )
    const copies = at(
      shape,
      "execsql",
      `SELECT s.${copy.column} FROM public.task s WHERE s.org_id = v_new.org_id AND s.id = v_new.task_id`
    )
    expect(shape[copies]?.target).toEqual({
      variable: expect.stringContaining("v_new"),
    })
    const check = ifAt(
      shape,
      `(${rightsCheck(rights, "create", main, "v_new", "insert")}) IS NOT TRUE`
    )
    const insert = shape.findIndex((s) => dmlKind(s) === "InsertStmt")
    const order = [ctx, exists, reference, copies, check, insert]
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it("перевірка права — дерево rightsCheck над v_old і v_new", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const rights = rightsOf(domain, "ticket")
    const main = mainOf(domain, "ticket")
    for (const [action, row, dml] of [
      ["create", "v_new", "insert"],
      ["update", "v_old", "update"],
      ["update", "v_new", "update"],
    ] as const) {
      expect(
        ifAt(
          shape,
          `(${rightsCheck(rights, action, main, row, dml)}) IS NOT TRUE`
        ),
        `${action} ${row}`
      ).toBeGreaterThan(0)
    }
    // Створення скоупленої таблиці повторює межу тенанта `scope_insert`.
    expect(
      ifAt(
        shape,
        "(v_new.org_id = ANY (ARRAY(SELECT public.org_member_member_scopes()))) IS NOT TRUE"
      )
    ).toBeGreaterThan(0)
  })

  it("ТЧ: DELETE і UPDATE мають parent = корінь у WHERE; INSERT бере parent з кореня", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const ts = `public.${TICKET_CHECKLIST_TABLE}`
    const items = `$1 -> 'tabular' -> '${TICKET_CHECKLIST_TABLE}'`
    const elements = `jsonb_array_elements(${items}) WITH ORDINALITY AS x(e, ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, x.e) AS v`
    const dml = (kind: string) =>
      shape
        .filter(
          (s) =>
            dmlKind(s) === kind &&
            nodes(s.expressions[0]!.tree, "relname").includes(
              TICKET_CHECKLIST_TABLE
            )
        )
        .map((s) => s.expressions[0]!.tree)
    expect(dml("DeleteStmt")).toEqual([
      tree(
        `DELETE FROM ${ts} r WHERE r.parent_id = v_in.id AND r.id <> ALL (shell.v_ids)`
      ),
    ])
    expect(dml("UpdateStmt")).toEqual([
      tree(
        `UPDATE ${ts} r SET line_region_id = CASE WHEN x.e ? 'line_region_id' THEN v.line_region_id ELSE r.line_region_id END, related_id = CASE WHEN x.e ? 'related_id' THEN v.related_id ELSE r.related_id END, subject_type = CASE WHEN x.e ? 'subject_type' THEN v.subject_type ELSE r.subject_type END, subject_id = CASE WHEN x.e ? 'subject_id' THEN v.subject_id ELSE r.subject_id END, line_number = x.ord FROM ${elements} WHERE r.id = v.id AND r.parent_id = v_in.id`
      ),
    ])
    expect(dml("InsertStmt")).toEqual([
      tree(
        `INSERT INTO ${ts} (id, parent_id, line_number, org_id, line_region_id, related_id, subject_type, subject_id) SELECT v.id, v_in.id, x.ord, v_new.org_id, n.line_region_id, n.related_id, n.subject_type, n.subject_id FROM ${elements} CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, shell.v_after -> (x.ord - 1)::int) AS n WHERE NOT EXISTS (SELECT 1 FROM ${ts} r WHERE r.id = v.id AND r.parent_id = v_in.id)`
      ),
    ])
    // Видимий рядок іншого власника — відмова до DML ТЧ (спека П4 §6.6).
    expect(
      ifAt(
        shape,
        `EXISTS (SELECT 1 FROM ${ts} r WHERE r.id = ANY (shell.v_ids) AND r.parent_id <> v_in.id)`
      )
    ).toBeLessThan(
      shape.findIndex(
        (s) =>
          dmlKind(s) === "DeleteStmt" &&
          nodes(s.expressions[0]!.tree, "relname").includes(
            TICKET_CHECKLIST_TABLE
          )
      )
    )
  })

  // Рядки ТЧ — той самий механізм, що шапка (спека П4 §6.6): замок рядків власника
  // і звірка кількості рядків кожного DML, інакше рядок, який відсікла
  // політика `DELETE`/`UPDATE`, мовчки загубив би зміну.
  it("ТЧ: замок шапки → UPDATE шапки → замок рядків ТЧ → ще раз замок шапки → DELETE → звірка → UPDATE → звірка → INSERT", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const ts = `public.${TICKET_CHECKLIST_TABLE}`
    const ofTs = (s: Shape[number]) =>
      nodes(s.expressions[0]?.tree, "relname").includes(TICKET_CHECKLIST_TABLE)
    const headerLock = shape.findIndex(
      (s) => s.type === "execsql" && s.target?.variable === "v_old"
    )
    const headerUpdate = shape.findIndex(
      (s, i) => i > headerLock && dmlKind(s) === "UpdateStmt" && !ofTs(s)
    )
    const rowsLock = at(
      shape,
      "execsql",
      `SELECT count(*) FILTER (WHERE l.id <> ALL (shell.v_ids)), count(*) FILTER (WHERE l.id = ANY (shell.v_ids)) FROM (SELECT r.id FROM ${ts} r WHERE r.parent_id = v_in.id ORDER BY r.id FOR NO KEY UPDATE) AS l`
    )
    const dml = (kind: string) =>
      shape.findIndex((s) => dmlKind(s) === kind && ofTs(s))
    const remove = dml("DeleteStmt")
    const update = dml("UpdateStmt")
    const insert = dml("InsertStmt")
    const order = [headerLock, headerUpdate, rowsLock, remove, update, insert]
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    // Точна ціль у порядку виразів: переставлені цілі звіряли б кожен DML з
    // чужою кількістю, а `stringContaining` цього не бачив би.
    expect(shape[rowsLock]!.target).toEqual({
      variable: "v_ts_delete, v_ts_update",
    })
    expect(lockStrengths(shape[rowsLock]!.expressions[0]!.tree)).toEqual([
      "LCS_FORNOKEYUPDATE",
    ])
    // Повторний замок шапки — перший оператор після замка рядків і лише для
    // зміни: до нього він не побачив би втрати доступу між ними, а створенню
    // відмовляв би тому, хто має тільки `create`. DB-кейс ні місця, ні умови
    // не розрізняє.
    expect(ifAt(shape, "$2 IS NOT NULL", rowsLock)).toBe(rowsLock + 1)
    const held = at(
      shape,
      "perform",
      "SELECT FROM public.ticket r WHERE r.id = v_in.id FOR NO KEY UPDATE"
    )
    expect(held).toBe(rowsLock + 2)
    expect(ifAt(shape, "NOT FOUND", held)).toBe(held + 1)
    expect(strings(shape[held + 2]!.expressions)).toEqual([
      "42501",
      "command.forbidden",
      "no-right",
    ])
    expect(remove).toBeGreaterThan(held)
    // Кожен DML рядків ТЧ: одразу `GET DIAGNOSTICS`, звірка з очікуваною
    // кількістю й відмова `no-right`, як нуль рядків шапки.
    for (const [statement, expected] of [
      [remove, "v_ts_delete"],
      [update, "v_ts_update"],
    ] as const) {
      expect(shape[statement + 1], expected).toMatchObject({
        type: "getdiag",
        target: { variable: "v_count" },
      })
      const check = ifAt(
        shape,
        `v_count IS DISTINCT FROM ${expected}`,
        statement + 2
      )
      expect(check, expected).toBe(statement + 2)
      expect(strings(shape[check + 1]!.expressions)).toEqual([
        "42501",
        "command.forbidden",
        "no-right",
      ])
    }
  })

  // Посилання рядка ТЧ перевіряються над рядком «після» (`n`): наявний рядок
  // цього власника з накладеними ключами елемента, новий — значення за
  // замовчуванням з накладеним входом. Над самим входом (`v`) відсутній
  // ключ пари читався б як `NULL` і пропускав перевірку цілі. Змінене
  // звіряється зі збереженим рядком (`o`): незмінене невидиме значення не
  // перевіряється знову.
  it("ТЧ: посилання рядка — над рядком «після», змінене — проти збереженого", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const ts = `public.${TICKET_CHECKLIST_TABLE}`
    const items = `$1 -> 'tabular' -> '${TICKET_CHECKLIST_TABLE}'`
    const after = (c: string) =>
      `CASE WHEN x.e ? '${c}' THEN v.${c} WHEN o.id IS NOT NULL THEN o.${c} ELSE NULL END AS ${c}`
    const owned = `jsonb_array_elements(${items}) WITH ORDINALITY AS x(e, ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, x.e) AS v LEFT JOIN ${ts} o ON o.id = v.id AND o.parent_id = v_in.id`
    // Рядок «після» обчислюється один раз (`v_after`) до перевірок; і
    // перевірки, і `INSERT` читають його, а не обчислюють значення за
    // замовчуванням заново.
    const materialize = at(
      shape,
      "assign",
      `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(n.*) ORDER BY x.ord), '[]') FROM ${owned} CROSS JOIN LATERAL (SELECT ${["line_region_id", "related_id", "subject_type", "subject_id"].map(after).join(", ")}) AS n)`
    )
    expect(materialize).toBeGreaterThan(0)
    expect(shape[materialize]!.target).toEqual({ variable: "v_after" })
    const rows = `${owned} CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, shell.v_after -> (x.ord - 1)::int) AS n`
    const target = (table: string) =>
      `EXISTS (SELECT 1 FROM public.${table} g WHERE g.id = n.subject_id AND g.org_id = v_new.org_id)`
    const changed =
      "(n.subject_type IS DISTINCT FROM o.subject_type OR n.subject_id IS DISTINCT FROM o.subject_id)"
    for (const [column, condition] of [
      [
        "related_id",
        "n.related_id IS NOT NULL AND n.related_id IS DISTINCT FROM o.related_id AND NOT EXISTS (SELECT 1 FROM public.ticket g WHERE g.id = n.related_id)",
      ],
      [
        "subject_type",
        `n.subject_type IS NOT NULL AND ${changed} AND n.subject_type <> ALL (ARRAY['project', 'region']::text[])`,
      ],
      [
        "subject_id",
        `n.subject_type IS NOT NULL AND ${changed} AND NOT (CASE n.subject_type WHEN 'project' THEN ${target("project")} WHEN 'region' THEN ${target("region")} ELSE true END)`,
      ],
    ] as const) {
      const check = ifAt(
        shape,
        `EXISTS (SELECT 1 FROM ${rows} WHERE ${condition})`
      )
      expect(check, column).toBeGreaterThan(materialize)
      expect(strings(shape[check + 1]!.expressions)).toEqual([
        "22023",
        "command.invalid",
        `tabular.${TICKET_CHECKLIST_TABLE}.${column}`,
      ])
    }
  })

  it("ТЧ: дозволені ключі елемента — rowKeys і ключ ТЧ", () => {
    const [section] = contractOf(domain, "ticket").tabularSections
    const shape = bodyShape(saveSql(domain, "ticket"))
    const check = shape.filter(
      (s) =>
        s.type === "execsql" &&
        s.target?.variable === "v_key" &&
        JSON.stringify(s.expressions[0]!.tree).includes(
          '"jsonb_array_elements"'
        ) &&
        arrayLiterals(s.expressions[0]!.tree).length > 0
    )
    expect(check.map((s) => arrayLiterals(s.expressions[0]!.tree))).toEqual([
      [...section!.rowKeys, section!.key],
    ])
  })

  // Колонка ключа в `SET` бере замок `FOR UPDATE` навіть за незмінного
  // значення (спека П4 §6.6), тож форма з ключем — лише коли вхід змінює ключ.
  it("UPDATE шапки — дві форми: з колонками ключа лише за зміни ключа", () => {
    const { updateKeys, table } = contractOf(domain, "ticket")
    const shape = bodyShape(saveSql(domain, "ticket"))
    const keys = keyColumns(table)
    const changed = updateKeys.filter((c) => keys.has(c))
    // Без колонки ключа серед updateKeys кейс нічого не доводить.
    expect(changed).toEqual(["external_key"])
    const update = (columns: string[]) =>
      `UPDATE public.ticket r SET ${columns
        .map(
          (c) => `${c} = CASE WHEN $1 ? '${c}' THEN v_in.${c} ELSE r.${c} END`
        )
        .join(", ")} WHERE r.id = v_in.id RETURNING *`
    const updates = shape.filter(
      (s) =>
        dmlKind(s) === "UpdateStmt" &&
        nodes(s.expressions[0]!.tree, "relname").includes("ticket")
    )
    expect(updates.map((s) => s.expressions[0]!.tree)).toEqual([
      tree(update(updateKeys)),
      tree(update(updateKeys.filter((c) => !keys.has(c)))),
    ])
    // Обидві форми — гілки одного IF за умовою зміни ключа, з ключем — THEN.
    const choice = ifAt(
      shape,
      "($1 ? 'external_key' AND v_in.external_key IS DISTINCT FROM v_old.external_key)"
    )
    expect(choice).toBeGreaterThan(0)
    const [withKeys, withoutKeys] = updates.map((s) => shape.indexOf(s))
    expect(withKeys).toBe(choice + 1)
    expect(shape[withKeys!]!.depth).toBe(shape[choice]!.depth + 1)
    expect(shape[withoutKeys!]!.depth).toBe(shape[choice]!.depth + 1)
    expect(shape[withKeys! + 1]!.type).toBe("getdiag")
    expect(withoutKeys).toBe(withKeys! + 2)
  })

  it("UPDATE шапки без колонок ключа в updateKeys — одна форма без IF", () => {
    const contract = contractOf(domain, "ticket")
    const keys = keyColumns(contract.table)
    const updateKeys = contract.updateKeys.filter((c) => !keys.has(c))
    const [save] = buildCatalogCommandUnits({
      catalogCommands: [{ ...contract, updateKeys }],
      contracts: domain.contracts,
      scopeKinds: domain.scopeKinds,
      physical: domain.physical,
      attributeCase: domain.project.naming.attributeCase,
      pinReader: hasPinReader(domain.project),
      module: "test",
      units: domain.sqlUnits.filter((u) => u.generator !== "catalogCommand"),
      parse,
      plpgsql,
    }).filter(
      (u) => u.identity === "function:public.ticket_save(jsonb,int8,jsonb)"
    )
    const shape = bodyShape(save!.sql)
    const updates = shape.filter(
      (s) =>
        dmlKind(s) === "UpdateStmt" &&
        nodes(s.expressions[0]!.tree, "relname").includes("ticket")
    )
    expect(updates.map((s) => s.expressions[0]!.tree)).toEqual([
      tree(
        `UPDATE public.ticket r SET ${updateKeys
          .map(
            (c) => `${c} = CASE WHEN $1 ? '${c}' THEN v_in.${c} ELSE r.${c} END`
          )
          .join(", ")} WHERE r.id = v_in.id RETURNING *`
      ),
    ])
    // Без IF вибору: `UPDATE` на глибині гілки зміни, як замок рядка «до».
    const update = shape.indexOf(updates[0]!)
    expect(shape[update]!.depth).toBe(
      shape.find((s) => s.target?.variable === "v_old")!.depth
    )
  })

  it("колонки ключа — за правилом Postgres: без предиката й без виразів", () => {
    const table = {
      ...mainOf(domain, "ticket"),
      primaryKey: { name: "t_pkey", columns: ["id"] },
      uniques: [
        { name: "t_u", columns: ["org_id", "code"], nullsNotDistinct: false },
      ],
      indexes: [
        {
          name: "t_plain",
          unique: true,
          method: "btree",
          keys: [{ column: "plain" }],
          include: ["included"],
          nullsNotDistinct: false,
        },
        {
          name: "t_partial",
          unique: true,
          method: "btree",
          keys: [{ column: "predefined_name" }],
          include: [],
          where: "predefined_name IS NOT NULL",
          nullsNotDistinct: false,
        },
        {
          name: "t_expression",
          unique: true,
          method: "btree",
          keys: [{ column: "mixed" }, { expression: "lower(description)" }],
          include: [],
          nullsNotDistinct: false,
        },
        {
          name: "t_nonunique",
          unique: false,
          method: "btree",
          keys: [{ column: "parent_id" }],
          include: [],
          nullsNotDistinct: false,
        },
      ],
    }
    expect([...keyColumns(table)].sort()).toEqual([
      "code",
      "id",
      "org_id",
      "plain",
    ])
  })

  describe("CAS за полями (спека П4 §6.6)", () => {
    const shape = () => bodyShape(saveSql(domain, "ticket"))
    const refusal = ["22023", "command.invalid", "p_expected_values"]
    /** Оператор `i` лежить у тілі `IF p_expected_values IS NOT NULL`. */
    const guarded = (s: Shape, i: number) =>
      s.some(
        (x, j) =>
          j < i &&
          x.type === "if" &&
          x.depth < s[i]!.depth &&
          same(x.expressions[0]?.tree, tree("SELECT $3 IS NOT NULL")) &&
          // Між ним і оператором немає виходу з його тіла.
          s.slice(j + 1, i).every((y) => y.depth > x.depth)
      )

    it("поля: кожен ключ зміни — у кодуванні результату, лише заданий", () => {
      const contract = contractOf(domain, "ticket")
      const main = mainOf(domain, "ticket")
      expect(contract.updateKeys.length).toBeGreaterThan(0)
      expect(fieldsDiffer(main, contract.updateKeys)).toBe(
        contract.updateKeys
          .map(
            (c) =>
              `($3 ? '${c}' AND (v_expected -> '${c}') IS DISTINCT FROM (v_current -> '${c}'))`
          )
          .join(" OR ")
      )
    })

    it("поля: json, json[] і jsonb — у тому самому кодуванні, що й решта", () => {
      const main = mainOf(domain, "ticket")
      const table = {
        ...main,
        columns: [
          ...main.columns,
          { ...main.columns[0]!, name: "raw", type: "json" },
          { ...main.columns[0]!, name: "raws", type: "json[]" },
          { ...main.columns[0]!, name: "doc", type: "jsonb" },
        ],
      }
      expect(fieldsDiffer(table, ["raw", "raws", "doc"])).toBe(
        [
          "($3 ? 'raw' AND (v_expected -> 'raw') IS DISTINCT FROM (v_current -> 'raw'))",
          "($3 ? 'raws' AND (v_expected -> 'raws') IS DISTINCT FROM (v_current -> 'raws'))",
          "($3 ? 'doc' AND (v_expected -> 'doc') IS DISTINCT FROM (v_current -> 'doc'))",
        ].join(" OR ")
      )
    })

    it("поля: база й «до» — тим самим виразом, що й результат ядра", () => {
      const s = shape()
      const result = s.find(
        (x) => x.type === "assign" && x.target?.variable === "v_result"
      )!
      const encoded = (row: string) =>
        JSON.stringify(result.expressions[0]!.tree).replaceAll(
          '"v_row"',
          `"${row}"`
        )
      for (const [variable, row] of [
        ["v_expected", "v_exp"],
        ["v_current", "v_old"],
      ] as const) {
        const at = s.findIndex(
          (x) => x.type === "assign" && x.target?.variable === variable
        )
        expect(at, variable).toBeGreaterThan(0)
        expect(JSON.stringify(s[at]!.expressions[0]!.tree)).toBe(encoded(row))
        expect(guarded(s, at), variable).toBe(true)
      }
    })

    it("поля: відмова — conflict fields з поточною версією, лише коли база задана", () => {
      const s = shape()
      const main = mainOf(domain, "ticket")
      const fields = ifAt(
        s,
        fieldsDiffer(main, contractOf(domain, "ticket").updateKeys)
      )
      expect(fields).toBeGreaterThan(0)
      expect(guarded(s, fields)).toBe(true)
      expect(strings(s[fields + 1]!.expressions)).toEqual([
        "P0001",
        "command.conflict",
        "fields",
      ])
      expect(s[fields + 1]!.expressions.at(-1)!.tree).toEqual(
        tree("SELECT v_old.version::text")
      )
    })

    it("вхід бази: ключі зміни без ключа таблиці й tabular, розбір у v_exp", () => {
      const contract = contractOf(domain, "ticket")
      const s = shape()
      const unknown = s.filter(
        (x) =>
          x.type === "execsql" &&
          x.target?.variable === "v_key" &&
          nodes(x.expressions[0]!.tree, "FuncCall").some((f) =>
            same((f as { args?: unknown[] }).args, [
              { ParamRef: { number: 3 } },
            ])
          )
      )
      expect(unknown.map((x) => arrayLiterals(x.expressions[0]!.tree))).toEqual(
        [[...contract.updateKeys]]
      )
      expect(contract.updateKeys).not.toContain(contract.key)
      // База — в окрему змінну: `v_in` лишається входом зміни.
      const parsed = (variable: string, param: string) =>
        s.filter(
          (x) =>
            x.type === "assign" &&
            x.target?.variable === variable &&
            same(
              x.expressions[0]!.tree,
              tree(
                `SELECT jsonb_populate_record(NULL::public.ticket, ${param})`
              )
            )
        )
      expect(parsed("v_exp", "$3")).toHaveLength(1)
      expect(parsed("v_in", "$3")).toEqual([])
      expect(parsed("v_in", "$1")).toHaveLength(1)
      // Без обов'язкового ключа: ключ таблиці бази не перевіряється.
      expect(ifAt(s, "v_exp.id IS NULL")).toBe(-1)
    })

    it.each([
      ["не об'єкт", "jsonb_typeof($3) IS DISTINCT FROM 'object'"],
      [
        "зі створенням, ТЧ чи порожня",
        "$2 IS NULL OR $1 ? 'tabular' OR $3 = '{}'::jsonb",
      ],
      [
        "набір ключів ≠ набору ключів зміни",
        "ARRAY(SELECT k.k FROM jsonb_object_keys($1) AS k(k) WHERE k.k <> 'id' ORDER BY k.k) IS DISTINCT FROM ARRAY(SELECT k.k FROM jsonb_object_keys($3) AS k(k) ORDER BY k.k)",
      ],
    ] as const)("вхід бази: %s — 22023 p_expected_values", (_, condition) => {
      const s = shape()
      const at = ifAt(s, condition)
      expect(at).toBeGreaterThan(0)
      expect(guarded(s, at)).toBe(true)
      expect(strings(s[at + 1]!.expressions)).toEqual(refusal)
    })

    it("вхід бази: кожна відмова розбору називає аргумент, не колонку", () => {
      const s = shape()
      const first = s.findIndex(
        (x) =>
          x.type === "if" &&
          same(
            x.expressions[0]?.tree,
            tree("SELECT jsonb_typeof($3) IS DISTINCT FROM 'object'")
          )
      )
      const parsed = s.findIndex(
        (x) => x.type === "assign" && x.target?.variable === "v_exp"
      )
      const raises = s
        .slice(first, parsed)
        .filter((x) => x.type === "raise")
        .map((x) => strings(x.expressions))
      expect(raises.length).toBeGreaterThanOrEqual(3)
      expect(new Set(raises.map((r) => JSON.stringify(r)))).toEqual(
        new Set([JSON.stringify(refusal)])
      )
    })

    it("вхід бази перевіряється до гілок створення й зміни", () => {
      const s = shape()
      const branch = ifAt(s, "$2 IS NULL")
      const exp = s.findIndex(
        (x) => x.type === "assign" && x.target?.variable === "v_exp"
      )
      expect(exp).toBeGreaterThan(0)
      // Перший `IF p_expected_version IS NULL` верхнього рівня — гілки ядра.
      const top = s.findIndex(
        (x, i) =>
          i > exp &&
          x.type === "if" &&
          x.depth === s[branch]!.depth &&
          same(x.expressions[0]?.tree, tree("SELECT $2 IS NULL"))
      )
      expect(top).toBeGreaterThan(exp)
    })

    // Форму відповіді вирішує лише `p_expected_values`: власний `IF` верхнього
    // рівня, а не тіло звірки полів — T3 розгортає обгортку за тією ж ознакою.
    it("результат за полями: рядок і версія «до» під замком; решта — голий рядок; без рядка — NULL", () => {
      const s = shape()
      const returns = s.flatMap((x, i) => (x.type === "return" ? [i] : []))
      expect(returns.map((i) => s[i]!.expressions[0]?.tree)).toEqual([
        // `INSERT`, який спинив обробник, рядка не має.
        tree("SELECT NULL"),
        tree(
          "SELECT jsonb_build_object('row', v_result, 'previousVersion', v_old.version::text)::text"
        ),
        tree("SELECT v_result::text"),
      ])
      const [absent, wrapped, bare] = returns as [number, number, number]
      expect(ifAt(s, "v_row.id IS NULL", absent - 1)).toBe(absent - 1)
      // Оператори тіла — на рівень глибше за його блок.
      const top = Math.min(...s.map((x) => x.depth)) + 1
      expect(ifAt(s, "$3 IS NOT NULL", wrapped - 1)).toBe(wrapped - 1)
      expect(s[wrapped - 1]!.depth).toBe(top)
      expect(s[bare]!.depth).toBe(top)
    })

    // Позначка — теж, але лише в довідника, що буває ціллю поширення: `ticket`
    // ієрархічний (форма — `catalog-command-mark.test.ts`).
    it("обгортка є лише в save і позначці цілі: решта функцій ядра віддає свій результат", () => {
      const wrapped = (u: { sql: string }) => u.sql.includes("previousVersion")
      const core = domain.sqlUnits.filter(
        (u) => u.generator === "catalogCommand" && u.class === "function"
      )
      const isSave = (u: { identity: string }) =>
        u.identity.endsWith("_save(jsonb,int8,jsonb)")
      const isWrapped = (u: { identity: string }) =>
        isSave(u) ||
        u.identity === "function:public.ticket_mark_deletion(uuid,int8,bool)"
      expect(core.filter((u) => !isWrapped(u)).length).toBeGreaterThan(0)
      expect(core.filter(wrapped).map((u) => u.identity)).toEqual(
        core.filter(isWrapped).map((u) => u.identity)
      )
    })

    it("підпис: три аргументи, двоаргументного save немає", () => {
      const saves = domain.sqlUnits
        .filter((u) => u.class === "function" && /_save\(/.test(u.identity))
        .map((u) => u.identity)
      expect(saves.length).toBeGreaterThan(0)
      for (const identity of saves) {
        expect(identity).toMatch(/_save\(jsonb,int8,jsonb\)$/)
      }
    })
  })

  it("ключі поза createKeys/updateKeys відхиляє перевірка входу", () => {
    const contract = contractOf(domain, "ticket")
    expect(inputKeys(saveSql(domain, "ticket"))).toEqual([
      [...contract.createKeys, "tabular"],
      [contract.key, ...contract.updateKeys, "tabular"],
    ])
  })

  // Відмови форми входу: кожна умова — `IF`, за яким одразу `RAISE`
  // `command.invalid` з ключем у `DETAIL`. Умова `v_key IS NOT NULL`
  // повторюється, тож рядок проходить, коли хоч одне її входження веде до
  // свого `DETAIL`.
  const items = `$1 -> 'tabular' -> '${TICKET_CHECKLIST_TABLE}'`
  it.each([
    [
      "p_item не об'єкт",
      "ticket",
      "jsonb_typeof($1) IS DISTINCT FROM 'object'",
      ["p_item"],
    ],
    ["ключ NULL", "ticket", "v_in.id IS NULL", ["id"]],
    [
      "tabular не об'єкт",
      "ticket",
      "jsonb_typeof($1 -> 'tabular') IS DISTINCT FROM 'object'",
      ["tabular"],
    ],
    ["невідома ТЧ", "ticket", "v_key IS NOT NULL", ["tabular."]],
    ["tabular у довідника без ТЧ", "region", "$1 ? 'tabular'", ["tabular"]],
    [
      "значення ТЧ не масив",
      "ticket",
      `jsonb_typeof(${items}) IS DISTINCT FROM 'array'`,
      [`tabular.${TICKET_CHECKLIST_TABLE}`],
    ],
    [
      "елемент ТЧ не об'єкт",
      "ticket",
      `EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) AS x(e) WHERE jsonb_typeof(x.e) IS DISTINCT FROM 'object')`,
      [`tabular.${TICKET_CHECKLIST_TABLE}`],
    ],
    [
      "ключ елемента не uuid",
      "ticket",
      `EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) AS x(e) WHERE NOT coalesce(pg_input_is_valid(x.e ->> 'id', 'uuid'), false))`,
      [`tabular.${TICKET_CHECKLIST_TABLE}.id`],
    ],
  ] as const)("форма входу: %s", (_, table, condition, detail) => {
    const shape = bodyShape(saveSql(domain, table))
    const raises = shape.flatMap((s, i) =>
      same(s.expressions[0]?.tree, tree(`SELECT ${condition}`)) &&
      s.type === "if"
        ? [strings(shape[i + 1]!.expressions)]
        : []
    )
    expect(raises).toContainEqual(["22023", "command.invalid", ...detail])
  })

  it("значення, що не приводиться до типу колонки, — command.invalid з ключем", () => {
    // Вузький блок навколо поколонкового приведення (спека П4 §6.6): клас `22`
    // ловить лише він, а `DETAIL` — ключ, на якому впало приведення.
    const blocks = handlerBlocks(saveSql(domain, "ticket"), "data_exception")
    // Шапка, база CAS за полями і ТЧ — по блоку; тіло — лише цикл приведення.
    expect(blocks).toHaveLength(3)
    for (const block of blocks) {
      expect(block.body).toHaveLength(1)
      expect(nodes(block.body, "PLpgSQL_stmt_fors")).toHaveLength(1)
      expect(
        nodes(block.exceptions, "PLpgSQL_stmt_raise").map(
          (r) => nodes(r, "query") as string[]
        )
      ).toEqual([expect.arrayContaining(["'22023'", "'command.invalid'"])])
    }
    const shape = bodyShape(saveSql(domain, "ticket"))
    expect(
      at(
        shape,
        "perform",
        "SELECT jsonb_populate_record(NULL::public.ticket, jsonb_build_object(v_key, $1 -> v_key))"
      )
    ).toBeGreaterThan(0)
  })

  it("конфлікт: блок лише навколо INSERT; після 23505 — повторне читання", () => {
    const blocks = handlerBlocks(saveSql(domain, "ticket"), "unique_violation")
    const header = blocks.find((b) =>
      nodes(b.body, "query").some((q) =>
        String(q).startsWith("INSERT INTO public.ticket ")
      )
    )
    expect(header?.body).toHaveLength(1)
    const shape = bodyShape(saveSql(domain, "ticket"))
    const insert = shape.findIndex(
      (s) =>
        dmlKind(s) === "InsertStmt" &&
        nodes(s.expressions[0]!.tree, "relname").includes("ticket")
    )
    const exists = "SELECT 1 FROM public.ticket r WHERE r.id = v_in.id"
    // Обробник: обмеження ключа → повторне читання → exists, інакше no-right.
    expect(shape[insert + 1]).toMatchObject({ type: "getdiag" })
    expect(at(shape, "perform", exists, insert)).toBe(insert + 4)
    expect(strings(shape[insert + 6]!.expressions)).toEqual([
      "P0001",
      "command.conflict",
      "exists",
    ])
    expect(strings(shape[insert + 7]!.expressions)).toEqual([
      "42501",
      "command.forbidden",
      "no-right",
    ])
    expect(arrayLiterals(shape[insert + 2]!.expressions[0]!.tree)).toEqual([
      "ticket_pkey",
      "ticket_org_id_id_key",
    ])
  })

  it("гранти: EXECUTE лише command", () => {
    expect(
      domain.sqlUnits
        .filter(
          (u) =>
            u.class === "grant" &&
            u.generator === "catalogCommand" &&
            u.ownerObjectId === contractOf(domain, "ticket").objectId
        )
        .map((u) => u.tree)
        .map((t) => JSON.stringify(t))
        .sort()
    ).toEqual(
      [
        "public.ticket_save(jsonb, bigint, jsonb)",
        "public.ticket_mark_deletion(uuid, bigint, boolean)",
        "public.ticket_mark_targets(uuid, boolean, integer)",
        "public.ticket_admit(text, uuid, uuid)",
        "public.ticket_lock(text, uuid, bigint, jsonb, text[])",
      ]
        .flatMap((fn) => executeGrants(fn, ["command"]))
        .map((sql) => JSON.stringify(tree(sql)))
        .sort()
    )
  })

  it("SECURITY INVOKER, search_path = '', без EXECUTE у тілі", () => {
    const unit = domain.sqlUnits.find(
      (u) => u.identity === "function:public.ticket_save(jsonb,int8,jsonb)"
    )!
    const create = (
      unit.tree as {
        CreateFunctionStmt: {
          options: { DefElem: { defname: string; arg?: unknown } }[]
        }
      }
    ).CreateFunctionStmt
    expect(
      create.options.find((o) => o.DefElem.defname === "security")?.DefElem.arg
    ).toEqual({ Boolean: { boolval: false } })
    expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
    // Кожне налаштування `PINNED_SESSION_SETTINGS` — в опціях оболонки (спека П4 §6.6).
    expect(pinnedSettingProblem(unit, [])).toBeUndefined()
    expect(bodyShape(unit.sql).filter((s) => s.type === "dynexecute")).toEqual(
      []
    )
  })

  it("ієрархічна таблиця: advisory-замок перед замком рядка лише в гілці з parent_id", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const guarded = ifAt(shape, "$1 ? 'parent_id'")
    const locked = at(shape, "perform", lock("ticket"), guarded)
    const forUpdate = shape.findIndex(
      (s) => s.type === "execsql" && s.target?.variable === "v_old"
    )
    expect(guarded).toBeGreaterThan(0)
    expect(locked).toBe(guarded + 1)
    expect(locked).toBeLessThan(forUpdate)
    // Створення: замок перед `INSERT`, лише з батьком.
    const created = ifAt(shape, "v_new.parent_id IS NOT NULL")
    expect(at(shape, "perform", lock("ticket"), created)).toBe(created + 1)
    expect(created).toBeLessThan(
      shape.findIndex((s) => dmlKind(s) === "InsertStmt")
    )
    // Неієрархічна таблиця замка ієрархії не бере.
    expect(
      bodyShape(saveSql(domain, "region")).filter((s) =>
        nodes(
          s.expressions.map((e) => e.tree),
          "sval"
        ).some((v) => (v as { sval: string }).sval === "public.region")
      )
    ).toEqual([])
  })

  describe("обробник beforeWrite присвоює parent_id — замок без умови ключа", () => {
    it.each([
      ["присвоює", "NEW.parent_id := NULL;", true],
      ["не присвоює", "NEW.description := 'x';", false],
    ])("обробник %s parent_id", async (_, body, always) => {
      const handler = ticketParentHandler(body)
      const model = await compiled(
        compiledPolicyDomain(handler.sql, [commandCoreLayer(), handler.layer])
      )
      const shape = bodyShape(saveSql(model, "ticket"))
      const locks = shape
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => same(s.expressions[0]?.tree, tree(lock("ticket"))))
      expect(locks).toHaveLength(2)
      // Без обробника замок — під `IF` (ключ `parent_id` чи батько нового
      // рядка); з обробником — без умови в обох гілках.
      for (const { i } of locks) {
        expect(
          shape[i - 1]!.type === "if" && shape[i]!.depth > shape[i - 1]!.depth
        ).toBe(!always)
      }
    })
  })

  describe("форми посилань", () => {
    const MEMO_FILE = "catalogs/Memo/Memo.meta.json"
    const memo: Layer = {
      [MEMO_FILE]: catalog(uuid(6960), "Memo", "memo", {
        attributes: [
          {
            id: uuid(6961),
            name: "peers",
            physicalName: "peers",
            type: "Ref",
            ref: { kind: "Catalog", name: "OrgMember" },
            array: true,
            crossScope: true,
          },
          {
            id: uuid(6963),
            name: "readers",
            physicalName: "readers",
            type: "Ref",
            ref: { kind: "Catalog", name: "Users" },
            array: true,
          },
          {
            id: uuid(6964),
            name: "author",
            physicalName: "author_id",
            type: "Ref",
            ref: { kind: "Catalog", name: "Users" },
          },
        ],
      }),
      ["roles/MemoWriter/MemoWriter.meta.json"]: role(
        uuid(6962),
        "MemoWriter",
        { scopeKind: "org" },
        {
          grants: [
            grant(
              objects(["Catalog", "Memo"]),
              ["read", "create", "update"],
              "any"
            ),
          ],
        }
      ),
    }
    let model: CompiledModel
    beforeAll(async () => {
      model = await compiled(
        compileRights(policyDomain(writeRoles(), commandCoreLayer(), memo))
      )
    })

    it.each([
      [
        "pair — мітка з дозволених",
        "ticket",
        "v_new.subject_type IS NOT NULL AND v_new.subject_type <> ALL (ARRAY['project', 'region']::text[])",
      ],
      [
        "pair — видимість цілі з умовою скоупу",
        "ticket",
        "v_new.subject_type IS NOT NULL AND NOT (CASE v_new.subject_type WHEN 'project' THEN EXISTS (SELECT 1 FROM public.project g WHERE g.id = v_new.subject_id AND g.org_id = v_new.org_id) WHEN 'region' THEN EXISTS (SELECT 1 FROM public.region g WHERE g.id = v_new.subject_id AND g.org_id = v_new.org_id) ELSE true END)",
      ],
      [
        "масив single — кожен елемент з умовою скоупу",
        "ticket",
        "EXISTS (SELECT 1 FROM unnest(v_new.watchers) AS a(v) WHERE a.v IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.org_member g WHERE g.id = a.v AND g.org_id = v_new.org_id))",
      ],
      [
        "одиничний single — без умови скоупу (складений FK)",
        "ticket",
        "v_new.assignee_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.org_member g WHERE g.id = v_new.assignee_id)",
      ],
      [
        "crossScope — без умови скоупу",
        "memo",
        "EXISTS (SELECT 1 FROM unnest(v_new.peers) AS a(v) WHERE a.v IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.org_member g WHERE g.id = a.v))",
      ],
      // «Користувачі» нескоуплені: умови скоупу немає, а посилання на себе
      // видиме без права на них (спека П4 §6.6)
      [
        "масив на «Користувачів» — свій id видимий",
        "memo",
        "EXISTS (SELECT 1 FROM unnest(v_new.readers) AS a(v) WHERE a.v IS NOT NULL AND NOT ((a.v = (SELECT simetra.current_user_id())) IS TRUE OR EXISTS (SELECT 1 FROM public.users g WHERE g.id = a.v)))",
      ],
      [
        "одиничний на «Користувачів» — свій id видимий",
        "memo",
        "v_new.author_id IS NOT NULL AND NOT ((v_new.author_id = (SELECT simetra.current_user_id())) IS TRUE OR EXISTS (SELECT 1 FROM public.users g WHERE g.id = v_new.author_id))",
      ],
    ])("%s", (_, table, condition) => {
      // Гілка створення — кожне значення; гілку зміни тримає «лише змінене».
      expect(ifAt(bodyShape(saveSql(model, table)), condition)).toBeGreaterThan(
        0
      )
    })
    // Ціль — корінь того самого виду скоупу без `crossScope` — помилка
    // `scope.root-self-reference`, тож форма «ключ цілі = скоуп рядка» в
    // моделі без помилок недосяжна.

    it("зміна перевіряє лише змінене значення", () => {
      const shape = bodyShape(saveSql(model, "ticket"))
      expect(
        ifAt(
          shape,
          "v_new.assignee_id IS NOT NULL AND v_new.assignee_id IS DISTINCT FROM v_old.assignee_id AND NOT EXISTS (SELECT 1 FROM public.org_member g WHERE g.id = v_new.assignee_id)"
        )
      ).toBeGreaterThan(0)
      expect(
        ifAt(
          shape,
          "EXISTS (SELECT 1 FROM unnest(v_new.watchers) AS a(v) WHERE a.v IS NOT NULL AND (a.v = ANY (coalesce(v_old.watchers, '{}'))) IS NOT TRUE AND NOT EXISTS (SELECT 1 FROM public.org_member g WHERE g.id = a.v AND g.org_id = v_new.org_id))"
        )
      ).toBeGreaterThan(0)
    })
  })

  it("жоден тригер платформи на таблиці довідника не має UPDATE OF", () => {
    for (const table of ["ticket", "task_comment"]) {
      const triggers = domain.sqlUnits
        .filter((u) => u.class === "trigger" && u.file === undefined)
        .map(
          (u) =>
            (u.tree as { CreateTrigStmt: Record<string, unknown> })
              .CreateTrigStmt
        )
        .filter((t) => (t.relation as { relname: string }).relname === table)
      // Серед них є тригери на `UPDATE`: без них перевірка нічого не доводить.
      expect(triggers.length, table).toBeGreaterThan(0)
      expect(triggers.map((t) => t.columns ?? []).flat(), table).toEqual([])
    }
  })

  // Видимість рядка автору гарантує замикання прав (спека П4 §6.6), тож рядок дає
  // сам DML, а повторного читання після нього немає.
  it("рядок — з RETURNING у v_row: UPDATE → GET DIAGNOSTICS → v_count = 0", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const into = shape.filter(
      (s) => s.type === "execsql" && s.target?.variable === "v_row"
    )
    expect(into.map(dmlKind)).toEqual([
      "InsertStmt",
      "UpdateStmt",
      "UpdateStmt",
    ])
    for (const s of into) {
      expect(nodes(s.expressions[0]!.tree, "returningList")).toHaveLength(1)
    }
    // Кожна форма `UPDATE` — з `GET DIAGNOSTICS` одразу за нею;
    // відмова на нулі — одна, після обох.
    const updates = into.slice(1).map((s) => shape.indexOf(s))
    for (const update of updates) {
      expect(shape[update + 1]).toMatchObject({
        type: "getdiag",
        target: { variable: "v_count" },
      })
    }
    const last = updates.at(-1)!
    expect(ifAt(shape, "v_count = 0", last + 2)).toBe(last + 2)
    expect(
      shape.filter((s) =>
        same(s.expressions[0]?.tree, tree("SELECT v_count = 0"))
      )
    ).toHaveLength(1)
    // Відмову `UPDATE` судить кількість, а не `NOT FOUND`: перший після нього
    // — уже повторного замка шапки
    const notFound = ifAt(shape, "NOT FOUND", updates[0])
    expect(shape[notFound - 1]!.type).toBe("perform")
  })

  it("кожна перевірка — NULL-безпечна", () => {
    const shape = bodyShape(saveSql(domain, "ticket"))
    const conditions = shape
      .filter((s) => s.type === "if")
      .map((s) => s.expressions[0]!.tree)
    const contexts = conditions.filter((c) =>
      nodes(c, "funcname").some((f) =>
        JSON.stringify(f).includes("command_action")
      )
    )
    expect(contexts).toHaveLength(2)
    for (const c of contexts) {
      expect(
        nodes(c, "A_Expr").map((e) => (e as { kind: string }).kind)
      ).toEqual(["AEXPR_DISTINCT", "AEXPR_DISTINCT"])
    }
    const rights = conditions.filter((c) =>
      nodes(c, "funcname").some((f) => JSON.stringify(f).includes("rights_"))
    )
    expect(rights).toHaveLength(3)
    for (const c of rights) {
      expect(
        (nodes(c, "targetList") as { ResTarget: { val: unknown } }[][])[0]![0]!
          .ResTarget.val
      ).toMatchObject({ BooleanTest: { booltesttype: "IS_NOT_TRUE" } })
    }
  })

  it("широка таблиця: результат без межі аргументів, `Numeric` — текстом", async () => {
    const attributes = Array.from({ length: 60 }, (_, i) =>
      i % 2 === 0
        ? {
            id: uuid(7000 + i),
            name: `amount${i}`,
            physicalName: `amount${i}`,
            type: "Numeric",
            precision: 10,
            scale: 2,
          }
        : {
            id: uuid(7000 + i),
            name: `note${i}`,
            physicalName: `note${i}`,
            type: "String",
            length: 20,
          }
    )
    const wide: Layer = {
      "catalogs/Wide/Wide.meta.json": catalog(uuid(6970), "Wide", "wide", {
        attributes,
      }),
      ["roles/WideWriter/WideWriter.meta.json"]: role(
        uuid(6971),
        "WideWriter",
        { scopeKind: "org" },
        {
          grants: [
            grant(
              objects(["Catalog", "Wide"]),
              ["read", "create", "update"],
              "any"
            ),
          ],
        }
      ),
    }
    const model = await compiled(compileRights(policyDomain(wide)))
    const shape = bodyShape(saveSql(model, "wide"))
    const result = shape.find(
      (s) => s.type === "assign" && s.target?.variable === "v_result"
    )!
    const built = nodes(result.expressions[0]!.tree, "FuncCall").filter((f) =>
      JSON.stringify((f as { funcname: unknown }).funcname).includes(
        "jsonb_build_object"
      )
    ) as { args: unknown[] }[]
    expect(built).toHaveLength(2)
    for (const { args } of built) expect(args.length).toBeLessThanOrEqual(100)
    const texts = built.flatMap(({ args }) =>
      args.flatMap((key, i) =>
        i % 2 === 0 && nodes(args[i + 1], "TypeCast").length > 0
          ? nodes(key, "sval")
              .slice(0, 1)
              .map((s) => (s as { sval: string }).sval)
          : []
      )
    )
    expect(texts).toEqual([
      "version",
      ...attributes
        .filter((a) => a.type === "Numeric")
        .map((a) => a.physicalName),
    ])
  })
})

// Ключі `p_item` — фізичні імена гранту за `origin`, тож однакові в обох
// стилях проєкту.
describe("обидва стилі: ключі p_item у дереві", () => {
  const files = () => policyDomain(writeRoles(), commandCoreLayer())
  it.each([
    ["camelCase", () => files()],
    ["snake_case", () => snakeCaseTwin(files())],
  ] as const)("%s", async (attributeCase, f) => {
    const model = await compiled(compileRights(f()))
    expect(model.project.naming.attributeCase).toBe(attributeCase)
    const sql = saveSql(model, "ticket")
    expect(inputKeys(sql)).toEqual([
      [
        "id",
        "org_id",
        "code",
        "description",
        "parent_id",
        "is_folder",
        "assignee_id",
        "region_id",
        "project_id",
        "subject_type",
        "subject_id",
        "watchers",
        "external_key",
        "tabular",
      ],
      [
        "id",
        "code",
        "description",
        "parent_id",
        "assignee_id",
        "region_id",
        "project_id",
        "subject_type",
        "subject_id",
        "watchers",
        "external_key",
        "tabular",
      ],
    ])
    expect(ifAt(bodyShape(sql), "$1 ? 'parent_id'")).toBeGreaterThan(0)
  })
})

describe("<membership>_simetra_member_check", () => {
  let tenants: CompiledModel
  beforeAll(async () => {
    tenants = await compiled(compileRights(rootCreationDomain()))
  })
  const checkSql = (table: string) => {
    const unit = tenants.sqlUnits.find(
      (u) =>
        u.identity ===
        `function:public.${table}_simetra_member_check(jsonb,uuid)`
    )
    expect(unit, table).toBeDefined()
    return unit!.sql
  }
  const memberSave = () => bodyShape(saveSql(tenants, "org_member"))
  /** Вираз відмови одразу за `IF` з деревом `condition`, у кожному входженні. */
  const failures = (shape: Shape, condition: string) =>
    shape.flatMap((s, i) =>
      s.type === "if" &&
      same(s.expressions[0]?.tree, tree(`SELECT ${condition}`))
        ? [shape[i + 1]!]
        : []
    )

  it("exists on every membership catalog, SECURITY INVOKER, EXECUTE only command", () => {
    for (const table of ["org_member", "branch_member"]) {
      const unit = tenants.sqlUnits.find(
        (u) =>
          u.identity ===
          `function:public.${table}_simetra_member_check(jsonb,uuid)`
      )!
      expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
      // Кожне налаштування `PINNED_SESSION_SETTINGS` — в опціях оболонки (спека П4 §6.6).
      expect(pinnedSettingProblem(unit, [])).toBeUndefined()
      expect(
        (
          unit.tree as {
            CreateFunctionStmt: {
              options: { DefElem: { defname: string; arg?: unknown } }[]
            }
          }
        ).CreateFunctionStmt.options.find(
          (o) => o.DefElem.defname === "security"
        )?.DefElem.arg
      ).toEqual({ Boolean: { boolval: false } })
      expect(
        tenants.sqlUnits
          .filter(
            (u) =>
              u.class === "grant" &&
              u.identity.includes(`public.${table}_simetra_member_check(`)
          )
          .map((u) => JSON.stringify(u.tree))
          .sort()
      ).toEqual(
        executeGrants(`public.${table}_simetra_member_check(jsonb, uuid)`, [
          "command",
        ])
          .map((sql) => JSON.stringify(tree(sql)))
          .sort()
      )
    }
  })

  it("checks references with the very conditions of the save create branch", () => {
    const member = contractOf(tenants, "org_member")
    const save = memberSave()
    const check = bodyShape(checkSql("org_member"))
    const row = {
      value: (c: string) => `v_new.${c}`,
      scope: "v_new.org_id",
      scopeKindId: tenants.scopeKinds.find((k) => k.name === "org")!.id,
    }
    const violations = member.references.flatMap((r) =>
      referenceViolations(r, row)
    )
    const columns = violations.map((v) => v.column)
    // Пара, масив і одиничний `Ref`: усі форми, крім примушеного користувача.
    expect(columns).toEqual([
      "user_id",
      "contact_type",
      "contact_id",
      "countries",
    ])
    for (const { column, condition } of violations) {
      expect(
        failures(save, condition).map((s) => strings(s.expressions)),
        column
      ).toContainEqual(["22023", "command.invalid", column])
      expect(
        failures(check, condition).map((s) => [s.type, s.expressions[0]?.tree]),
        column
      ).toEqual(
        column === "user_id" ? [] : [["return", tree(`SELECT '${column}'`)]]
      )
    }
  })

  it("runs shape → keys → casts → after-state with p_scope → references → NULL", () => {
    const member = contractOf(tenants, "org_member")
    const shape = bodyShape(checkSql("org_member"))
    const keys = member.createKeys.filter(
      (c) => !["id", "org_id", "user_id"].includes(c)
    )
    const formAt = ifAt(shape, "jsonb_typeof($1) IS DISTINCT FROM 'object'")
    const keysAt = shape.findIndex(
      (s) => s.type === "execsql" && s.target?.variable === "v_key"
    )
    const castAt = at(
      shape,
      "perform",
      "SELECT jsonb_populate_record(NULL::public.org_member, jsonb_build_object(v_key, $1 -> v_key))"
    )
    const afterAt = at(
      shape,
      "assign",
      "SELECT jsonb_populate_record(NULL::public.org_member, '{}')"
    )
    const scopeAt = at(shape, "assign", "SELECT $2")
    const referenceAt = ifAt(
      shape,
      "v_new.contact_type IS NOT NULL AND v_new.contact_type <> ALL (ARRAY['users', 'country']::text[])"
    )
    // Пропущений ключ дає типове значення колонки (`''` для найменування).
    const defaultOf = (c: string) => (c === "description" ? "''" : "NULL")
    const order = [formAt, keysAt, castAt, afterAt, scopeAt, referenceAt]
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(shape[formAt + 1]!.expressions[0]!.tree).toEqual(
      tree("SELECT 'p_member'")
    )
    expect(arrayLiterals(shape[keysAt]!.expressions[0]!.tree)).toEqual(keys)
    expect(shape[scopeAt]!.target).toEqual({ variable: "v_new.org_id" })
    // Рядок «після» — як `v_new` гілки створення: значення за замовчуванням з
    // накладеним входом, лише для дозволених ключів.
    expect(
      shape
        .slice(afterAt + 1, scopeAt)
        .map((s) => [s.target?.variable, s.expressions[0]!.tree])
    ).toEqual(
      keys.map((c) => [
        `v_new.${c}`,
        tree(
          `SELECT CASE WHEN $1 ? '${c}' THEN v_in.${c} ELSE ${defaultOf(c)} END`
        ),
      ])
    )
    const returns = shape.filter(
      (s) => s.type === "return" && s.expressions.length > 0
    )
    expect(returns.at(-1)!.expressions[0]!.tree).toEqual(tree("SELECT NULL"))
    expect(
      handlerBlocks(checkSql("org_member"), "data_exception").map((b) =>
        nodes(b.exceptions, "PLpgSQL_stmt_return")
      )
    ).toHaveLength(1)
  })
})

/** Переліки дозволених ключів `p_item` гілок створення й зміни. */
function inputKeys(sql: string): string[][] {
  return bodyShape(sql)
    .filter(
      (s) =>
        s.type === "execsql" &&
        s.target?.variable === "v_key" &&
        nodes(s.expressions[0]!.tree, "FuncCall").some((f) =>
          same((f as { args?: unknown[] }).args, [{ ParamRef: { number: 1 } }])
        )
    )
    .map((s) => arrayLiterals(s.expressions[0]!.tree))
    .filter((keys) => keys.length > 0)
}
