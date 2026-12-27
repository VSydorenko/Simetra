import { beforeAll, describe, expect, it } from "vitest"
import type { Node } from "libpg-query"
import { compile, type CompiledModel } from "simetra/compiler"
import { TOUCHED_KEYS_SETTING, type PhysicalTable } from "simetra/model"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import type { SqlUnit } from "../sql/units"
import {
  KEY_CODE_BUILTINS,
  KEY_CODE_TEXT_CASTS,
  derivedParts,
  rootMissingPredicate,
} from "../totals-units"
import {
  CASH_ID,
  LEDGER_ID,
  SALES_ID,
  STOCK_ID,
  WALLET_ID,
  registersK4,
  unscopedRegistersK4,
} from "./fixtures/registers-k4"
import {
  attribute,
  diagnosticBrief,
  expectClean,
  unqualified,
  uuid,
} from "./helpers"

let scoped: CompiledModel
let unscoped: CompiledModel
/** Той самий проєкт, але вид `org` — типовий `restrict`. */
let restrict: CompiledModel
let parse: SqlParser

async function compiled(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!
}

beforeAll(async () => {
  parse = await loadSqlParser()
  scoped = await compiled(registersK4())
  unscoped = await compiled(unscopedRegistersK4())
  const files = registersK4()
  const project = JSON.parse(files.get("project.meta.json")!) as {
    scopeKinds: { onRootDelete?: string }[]
  }
  delete project.scopeKinds[0]!.onRootDelete
  files.set("project.meta.json", JSON.stringify(project))
  restrict = await compiled(files)
})

const totalsUnits = (model: CompiledModel, owner: string): SqlUnit[] =>
  model.sqlUnits.filter(
    (u) => u.generator === "totals" && u.ownerObjectId === owner
  )

const unitSql = (model: CompiledModel, identity: string): string => {
  const unit = model.sqlUnits.find((u) => u.identity === identity)
  expect(unit, identity).toBeDefined()
  return unit!.sql
}

const tableOf = (model: CompiledModel, name: string): PhysicalTable => {
  const table = model.physical.tables.find((t) => t.name === name)
  expect(table, name).toBeDefined()
  return table!
}

const triggers = (table: string) =>
  ["insert", "update", "delete"].map(
    (op) => `trigger:public.${table}.${table}_simetra_totals_${op}`
  )

describe("totals generator: units", () => {
  it.each([
    [
      "balance",
      () => scoped,
      STOCK_ID,
      "stock",
      [
        `function:public.stock_simetra_key_code(uuid,"varchar",timestamptz,bytea,"numeric",text[])`,
      ],
    ],
    ["turnover", () => scoped, SALES_ID, "sales", []],
    [
      "balance with the other key types",
      () => scoped,
      LEDGER_ID,
      "ledger",
      [
        "function:public.ledger_simetra_key_code(uuid,uuid,text,uuid,bool,uuid,int4,text[],bytea[])",
      ],
    ],
    [
      "balance without dimensions",
      () => scoped,
      CASH_ID,
      "cash",
      ["function:public.cash_simetra_key_code(uuid)"],
    ],
    [
      "balance over an external root",
      () => scoped,
      WALLET_ID,
      "wallet",
      [`function:public.wallet_simetra_key_code(uuid,"varchar")`],
    ],
    [
      "unscoped balance without dimensions",
      () => unscoped,
      CASH_ID,
      "cash",
      ["function:public.cash_simetra_key_code()"],
    ],
  ])(
    "%s: a trigger function, three statement triggers, maintenance functions, key code only with totals",
    (_, model, owner, table, keyCode) => {
      const identities = totalsUnits(model(), owner)
        .filter((u) => u.class !== "grant")
        .map((u) => u.identity)
        .sort()
      expect(identities).toEqual(
        [
          `function:public.${table}_simetra_totals()`,
          `function:public.${table}_totals_recalculate()`,
          `function:public.${table}_totals_verify()`,
          ...keyCode,
          ...triggers(table),
        ].sort()
      )
    }
  )

  it("statement triggers name their transition tables", () => {
    expect(
      triggers("stock").map((identity) => unitSql(scoped, identity))
    ).toEqual([
      "CREATE TRIGGER stock_simetra_totals_insert AFTER INSERT ON public.stock REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.stock_simetra_totals();",
      "CREATE TRIGGER stock_simetra_totals_update AFTER UPDATE ON public.stock REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.stock_simetra_totals();",
      "CREATE TRIGGER stock_simetra_totals_delete AFTER DELETE ON public.stock REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.stock_simetra_totals();",
    ])
  })

  it("the trigger function is a definer without row security and no grants", () => {
    const sql = unitSql(scoped, "function:public.stock_simetra_totals()")
    expect(sql.split("\n").slice(0, 5)).toEqual([
      "CREATE OR REPLACE FUNCTION public.stock_simetra_totals()",
      "RETURNS trigger",
      "LANGUAGE plpgsql SECURITY DEFINER",
      "SET search_path = ''",
      "SET row_security = off",
    ])
    expect(
      totalsUnits(scoped, STOCK_ID)
        .filter(
          (u) => u.class === "grant" && u.sql.includes("stock_simetra_totals()")
        )
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.stock_simetra_totals() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.stock_simetra_totals() FROM simetra_user;",
        "REVOKE EXECUTE ON FUNCTION public.stock_simetra_totals() FROM simetra_anon;",
      ].sort()
    )
  })

  // Крок 0 — за ціллю FK носія і лише для виду скоупу з `onRootDelete:
  // cascade`: за `restrict` (і зовнішнього кореня, що завжди `restrict`) та без
  // скоупу його немає. Множину пише лише регістр залишків.
  it.each([
    [
      "balance over an object root",
      () => scoped,
      "stock",
      "public.organization",
      true,
    ],
    ["balance over an external root", () => scoped, "wallet", undefined, true],
    [
      "balance over a restrict object root",
      () => restrict,
      "stock",
      undefined,
      true,
    ],
    ["turnover", () => scoped, "sales", "public.organization", false],
    ["unscoped balance", () => unscoped, "stock", undefined, true],
  ])("%s: root check and touched keys", (_, model, table, root, writesSet) => {
    const sql = unitSql(model(), `function:public.${table}_simetra_totals()`)
    const roots = [...sql.matchAll(/FROM (\S+(?: "\w+")?) simetra_root/g)].map(
      (m) => m[1]
    )
    expect(new Set(roots)).toEqual(new Set(root === undefined ? [] : [root]))
    // Запис множини — лише з транзакційним прапорцем (`true`).
    expect(sql.includes(`'${TOUCHED_KEYS_SETTING}', v_set::text, true)`)).toBe(
      writesSet
    )
  })

  // Будівник предиката — одне правило для тригера й оболонки проведення: лише каскадний корінь.
  it.each([
    [
      "cascade object root",
      () => scoped,
      "stock",
      "NOT EXISTS (SELECT FROM public.organization simetra_root WHERE simetra_root.id = t.k1)",
    ],
    ["restrict object root", () => restrict, "stock", undefined],
    ["external root", () => scoped, "wallet", undefined],
    ["no scope", () => unscoped, "stock", undefined],
  ])("rootMissingPredicate: %s", (_, model, table, expected) => {
    expect(rootMissingPredicate(tableOf(model(), table), "t.k1")).toBe(expected)
  })

  it("the key code is granted to the roles that hold grants on the register tables", () => {
    expect(
      totalsUnits(scoped, STOCK_ID)
        .filter((u) => u.class === "grant" && u.sql.includes("key_code"))
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.stock_simetra_key_code(uuid, character varying, timestamp with time zone, bytea, numeric, text[]) FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.stock_simetra_key_code(uuid, character varying, timestamp with time zone, bytea, numeric, text[]) FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION public.stock_simetra_key_code(uuid, character varying, timestamp with time zone, bytea, numeric, text[]) TO simetra_user;",
        "GRANT EXECUTE ON FUNCTION public.stock_simetra_key_code(uuid, character varying, timestamp with time zone, bytea, numeric, text[]) TO simetra_command;",
      ].sort()
    )
  })

  // Повний текст двох найменших форм: одинак без скоупу (арбітр — PK,
  // агрегат без групування, код без аргументів) й оборотний регістр (нетто,
  // крок 0 кореня-об'єкта, без множини).
  it("the trigger function of an unscoped balance register without dimensions", () => {
    expect(unitSql(unscoped, "function:public.cash_simetra_totals()"))
      .toMatchInlineSnapshot(`
      "CREATE OR REPLACE FUNCTION public.cash_simetra_totals()
      RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      <<shell>>
      DECLARE
        v_turnovers tid[];
        v_totals tid[];
        v_set jsonb;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NOT EXISTS (SELECT FROM new_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.cash_turnovers_month AS x (month, qty_receipt, qty_expense) SELECT t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0), coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t GROUP BY t.mo ORDER BY t.mo ON CONFLICT ON CONSTRAINT cash_turnovers_month_month_key DO UPDATE SET qty_receipt = x.qty_receipt + excluded.qty_receipt, qty_expense = x.qty_expense + excluded.qty_expense RETURNING x.ctid AS id, x.qty_receipt = 0 AND x.qty_expense = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          WITH up AS (INSERT INTO public.cash_totals AS x (qty) SELECT coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0) - coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t ON CONFLICT ON CONSTRAINT cash_totals_pkey DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_totals FROM up;
          DELETE FROM public.cash_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
          DELETE FROM public.cash_totals WHERE ctid = ANY (shell.v_totals);
          SELECT jsonb_object_agg(g.k, g.codes) INTO v_set FROM (SELECT u.k, jsonb_agg(u.code ORDER BY u.code COLLATE "C") AS codes FROM (SELECT s.key COLLATE "C" AS k, c.code FROM jsonb_each(coalesce(nullif(current_setting('simetra.touched_keys', true), ''), '{}')::jsonb) s, jsonb_array_elements_text(s.value) c(code) UNION SELECT ('00000000-0000-4000-8000-000000007803:' || t.rt || ':' || t.ri::text) COLLATE "C", public.cash_simetra_key_code() FROM (SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t) u GROUP BY u.k) g;
          IF v_set IS NOT NULL THEN PERFORM set_config('simetra.touched_keys', v_set::text, true); END IF;
        ELSIF TG_OP = 'UPDATE' THEN
          IF NOT EXISTS (SELECT FROM new_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.cash_turnovers_month AS x (month, qty_receipt, qty_expense) SELECT t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0), coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o UNION ALL SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t GROUP BY t.mo ORDER BY t.mo ON CONFLICT ON CONSTRAINT cash_turnovers_month_month_key DO UPDATE SET qty_receipt = x.qty_receipt + excluded.qty_receipt, qty_expense = x.qty_expense + excluded.qty_expense RETURNING x.ctid AS id, x.qty_receipt = 0 AND x.qty_expense = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          WITH up AS (INSERT INTO public.cash_totals AS x (qty) SELECT coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0) - coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o UNION ALL SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t ON CONFLICT ON CONSTRAINT cash_totals_pkey DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_totals FROM up;
          DELETE FROM public.cash_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
          DELETE FROM public.cash_totals WHERE ctid = ANY (shell.v_totals);
          SELECT jsonb_object_agg(g.k, g.codes) INTO v_set FROM (SELECT u.k, jsonb_agg(u.code ORDER BY u.code COLLATE "C") AS codes FROM (SELECT s.key COLLATE "C" AS k, c.code FROM jsonb_each(coalesce(nullif(current_setting('simetra.touched_keys', true), ''), '{}')::jsonb) s, jsonb_array_elements_text(s.value) c(code) UNION SELECT ('00000000-0000-4000-8000-000000007803:' || t.rt || ':' || t.ri::text) COLLATE "C", public.cash_simetra_key_code() FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o UNION ALL SELECT 1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.movement_type AS m, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t) u GROUP BY u.k) g;
          IF v_set IS NOT NULL THEN PERFORM set_config('simetra.touched_keys', v_set::text, true); END IF;
        ELSIF TG_OP = 'DELETE' THEN
          IF NOT EXISTS (SELECT FROM old_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.cash_turnovers_month AS x (month, qty_receipt, qty_expense) SELECT t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0), coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o) t GROUP BY t.mo ORDER BY t.mo ON CONFLICT ON CONSTRAINT cash_turnovers_month_month_key DO UPDATE SET qty_receipt = x.qty_receipt + excluded.qty_receipt, qty_expense = x.qty_expense + excluded.qty_expense RETURNING x.ctid AS id, x.qty_receipt = 0 AND x.qty_expense = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          WITH up AS (INSERT INTO public.cash_totals AS x (qty) SELECT coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Receipt'), 0) - coalesce(sum(t.s * t.r1) FILTER (WHERE t.a AND t.m = 'Expense'), 0) FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o) t ON CONFLICT ON CONSTRAINT cash_totals_pkey DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_totals FROM up;
          DELETE FROM public.cash_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
          DELETE FROM public.cash_totals WHERE ctid = ANY (shell.v_totals);
          SELECT jsonb_object_agg(g.k, g.codes) INTO v_set FROM (SELECT u.k, jsonb_agg(u.code ORDER BY u.code COLLATE "C") AS codes FROM (SELECT s.key COLLATE "C" AS k, c.code FROM jsonb_each(coalesce(nullif(current_setting('simetra.touched_keys', true), ''), '{}')::jsonb) s, jsonb_array_elements_text(s.value) c(code) UNION SELECT ('00000000-0000-4000-8000-000000007803:' || t.rt || ':' || t.ri::text) COLLATE "C", public.cash_simetra_key_code() FROM (SELECT -1 AS s, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.movement_type AS m, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o) t) u GROUP BY u.k) g;
          IF v_set IS NOT NULL THEN PERFORM set_config('simetra.touched_keys', v_set::text, true); END IF;
        END IF;
        RETURN NULL;
      END
      $simetra$;"
    `)
  })

  it("the trigger function of a scoped turnover register", () => {
    expect(unitSql(scoped, "function:public.sales_simetra_totals()"))
      .toMatchInlineSnapshot(`
      "CREATE OR REPLACE FUNCTION public.sales_simetra_totals()
      RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      <<shell>>
      DECLARE
        v_turnovers tid[];
        v_totals tid[];
        v_set jsonb;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NOT EXISTS (SELECT FROM new_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.sales_turnovers_month AS x (org_id, label, month, qty) SELECT t.k1, t.k2, t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a), 0) FROM (SELECT 1 AS s, n.org_id AS k1, n.label AS k2, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t WHERE NOT (NOT EXISTS (SELECT FROM public.organization simetra_root WHERE simetra_root.id = t.k1)) GROUP BY t.k1, t.k2, t.mo ORDER BY t.k1, t.k2, t.mo ON CONFLICT ON CONSTRAINT sales_turnovers_month_org_id_label_month_key DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          DELETE FROM public.sales_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
        ELSIF TG_OP = 'UPDATE' THEN
          IF NOT EXISTS (SELECT FROM new_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.sales_turnovers_month AS x (org_id, label, month, qty) SELECT t.k1, t.k2, t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a), 0) FROM (SELECT -1 AS s, o.org_id AS k1, o.label AS k2, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o UNION ALL SELECT 1 AS s, n.org_id AS k1, n.label AS k2, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, n.active AS a, n.recorder_type AS rt, n.recorder_id AS ri, n.qty AS r1 FROM new_rows n) t WHERE NOT (NOT EXISTS (SELECT FROM public.organization simetra_root WHERE simetra_root.id = t.k1)) GROUP BY t.k1, t.k2, t.mo ORDER BY t.k1, t.k2, t.mo ON CONFLICT ON CONSTRAINT sales_turnovers_month_org_id_label_month_key DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          DELETE FROM public.sales_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
        ELSIF TG_OP = 'DELETE' THEN
          IF NOT EXISTS (SELECT FROM old_rows) THEN RETURN NULL; END IF;
          WITH up AS (INSERT INTO public.sales_turnovers_month AS x (org_id, label, month, qty) SELECT t.k1, t.k2, t.mo, coalesce(sum(t.s * t.r1) FILTER (WHERE t.a), 0) FROM (SELECT -1 AS s, o.org_id AS k1, o.label AS k2, date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date AS mo, o.active AS a, o.recorder_type AS rt, o.recorder_id AS ri, o.qty AS r1 FROM old_rows o) t WHERE NOT (NOT EXISTS (SELECT FROM public.organization simetra_root WHERE simetra_root.id = t.k1)) GROUP BY t.k1, t.k2, t.mo ORDER BY t.k1, t.k2, t.mo ON CONFLICT ON CONSTRAINT sales_turnovers_month_org_id_label_month_key DO UPDATE SET qty = x.qty + excluded.qty RETURNING x.ctid AS id, x.qty = 0 AS zero) SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO v_turnovers FROM up;
          DELETE FROM public.sales_turnovers_month WHERE ctid = ANY (shell.v_turnovers);
        END IF;
        RETURN NULL;
      END
      $simetra$;"
    `)
  })

  it("the key code without key columns is a constant", () => {
    expect(unitSql(unscoped, "function:public.cash_simetra_key_code()")).toBe(
      [
        "CREATE OR REPLACE FUNCTION public.cash_simetra_key_code()",
        "RETURNS text",
        "LANGUAGE sql IMMUTABLE",
        "SET search_path = ''",
        "AS $simetra$",
        "SELECT ''",
        "$simetra$;",
      ].join("\n")
    )
  })
})

// --- Перерахунок і перевірка (`docs/architecture/registers.md`, регістри
// «Перерахунок і перевірка») -------------------------------

describe("totals generator: recalculate and verify", () => {
  it.each([
    ["balance", () => scoped, STOCK_ID, "stock"],
    ["turnover", () => scoped, SALES_ID, "sales"],
    ["unscoped balance without dimensions", () => unscoped, CASH_ID, "cash"],
  ])(
    "%s: owner-only definers; recalculate locks the movements first, verify is one statement",
    (_, model, owner, table) => {
      const recalculate = unitSql(
        model(),
        `function:public.${table}_totals_recalculate()`
      )
      const verify = unitSql(
        model(),
        `function:public.${table}_totals_verify()`
      )
      expect(recalculate.split("\n").slice(0, 8)).toEqual([
        `CREATE OR REPLACE FUNCTION public.${table}_totals_recalculate()`,
        "RETURNS void",
        "LANGUAGE plpgsql SECURITY DEFINER",
        "SET search_path = ''",
        "SET row_security = off",
        "AS $simetra$",
        "BEGIN",
        `  LOCK TABLE public.${table} IN SHARE ROW EXCLUSIVE MODE;`,
      ])
      expect(verify.split("\n").slice(0, 6)).toEqual([
        `CREATE OR REPLACE FUNCTION public.${table}_totals_verify()`,
        "RETURNS TABLE(part text, key jsonb, expected jsonb, actual jsonb)",
        "LANGUAGE sql STABLE SECURITY DEFINER",
        "SET search_path = ''",
        "SET row_security = off",
        "AS $simetra$",
      ])
      const body = verify.split("\n").slice(6, -1).join("\n")
      const parsed = parse(body)
      expect(parsed.ok && parsed.statements.length).toBe(1)
      expect(
        totalsUnits(model(), owner)
          .filter((u) => u.class === "grant" && u.sql.includes("_totals_"))
          .map((u) => u.sql)
          .sort()
      ).toEqual(
        ["recalculate", "verify"]
          .flatMap((fn) =>
            ["PUBLIC", "simetra_user", "simetra_anon"].map(
              (role) =>
                `REVOKE EXECUTE ON FUNCTION public.${table}_totals_${fn}() FROM ${role};`
            )
          )
          .sort()
      )
    }
  )

  // Повний текст найменшої форми: одинак без скоупу — без групування,
  // ключ — `{}` для підсумків і лише місяць для обертів.
  it("the maintenance functions of an unscoped balance register without dimensions", () => {
    expect([
      unitSql(unscoped, "function:public.cash_totals_recalculate()"),
      unitSql(unscoped, "function:public.cash_totals_verify()"),
    ]).toMatchInlineSnapshot(`
      [
        "CREATE OR REPLACE FUNCTION public.cash_totals_recalculate()
      RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      BEGIN
        LOCK TABLE public.cash IN SHARE ROW EXCLUSIVE MODE;
        DELETE FROM public.cash_turnovers_month;
        DELETE FROM public.cash_totals;
        INSERT INTO public.cash_turnovers_month (month, qty_receipt, qty_expense) SELECT t.k1, coalesce(sum(t.r1), 0), coalesce(sum(t.r2), 0) FROM (SELECT pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k1, CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END AS r1, CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END AS r2 FROM public.cash mv WHERE mv.active) t GROUP BY t.k1 HAVING NOT (coalesce(sum(t.r1), 0) = 0 AND coalesce(sum(t.r2), 0) = 0);
        INSERT INTO public.cash_totals (qty) SELECT coalesce(sum(t.r1), 0) FROM (SELECT CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::numeric(15,3) END AS r1 FROM public.cash mv WHERE mv.active) t HAVING NOT (coalesce(sum(t.r1), 0) = 0);
      END
      $simetra$;",
        "CREATE OR REPLACE FUNCTION public.cash_totals_verify()
      RETURNS TABLE(part text, key jsonb, expected jsonb, actual jsonb)
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      SELECT 'turnovers_month'::text, jsonb_build_object('month', to_jsonb(d.k1)), CASE WHEN d.e1 = 0 AND d.e2 = 0 THEN NULL ELSE jsonb_build_object('qty_receipt', d.e1, 'qty_expense', d.e2) END, CASE WHEN d.n = 0 THEN NULL ELSE jsonb_build_object('qty_receipt', d.a1, 'qty_expense', d.a2) END FROM (SELECT u.k1, coalesce(sum(u.e1), 0) AS e1, coalesce(sum(u.e2), 0) AS e2, coalesce(sum(u.a1), 0) AS a1, coalesce(sum(u.a2), 0) AS a2, count(u.n) AS n FROM (SELECT pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k1, CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END AS e1, CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END AS e2, NULL AS a1, NULL AS a2, NULL AS n FROM public.cash mv WHERE mv.active UNION ALL SELECT x.month, NULL, NULL, x.qty_receipt, x.qty_expense, 1 FROM public.cash_turnovers_month x) u GROUP BY u.k1) d WHERE d.e1 <> d.a1 OR d.e2 <> d.a2 UNION ALL SELECT 'totals'::text, jsonb_build_object(), CASE WHEN d.e1 = 0 THEN NULL ELSE jsonb_build_object('qty', d.e1) END, CASE WHEN d.n = 0 THEN NULL ELSE jsonb_build_object('qty', d.a1) END FROM (SELECT coalesce(sum(u.e1), 0) AS e1, coalesce(sum(u.a1), 0) AS a1, count(u.n) AS n FROM (SELECT CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::numeric(15,3) END AS e1, NULL AS a1, NULL AS n FROM public.cash mv WHERE mv.active UNION ALL SELECT NULL, x.qty, 1 FROM public.cash_totals x) u) d WHERE d.e1 <> d.a1 ORDER BY 1, 2
      $simetra$;",
      ]
    `)
  })

  it("the maintenance functions of a scoped turnover register", () => {
    expect([
      unitSql(scoped, "function:public.sales_totals_recalculate()"),
      unitSql(scoped, "function:public.sales_totals_verify()"),
    ]).toMatchInlineSnapshot(`
      [
        "CREATE OR REPLACE FUNCTION public.sales_totals_recalculate()
      RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      BEGIN
        LOCK TABLE public.sales IN SHARE ROW EXCLUSIVE MODE;
        DELETE FROM public.sales_turnovers_month;
        INSERT INTO public.sales_turnovers_month (org_id, label, month, qty) SELECT t.k1, t.k2, t.k3, coalesce(sum(t.r1), 0) FROM (SELECT mv.org_id AS k1, mv.label AS k2, pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k3, mv.qty AS r1 FROM public.sales mv WHERE mv.active) t GROUP BY t.k1, t.k2, t.k3 HAVING NOT (coalesce(sum(t.r1), 0) = 0);
      END
      $simetra$;",
        "CREATE OR REPLACE FUNCTION public.sales_totals_verify()
      RETURNS TABLE(part text, key jsonb, expected jsonb, actual jsonb)
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = ''
      SET row_security = off
      AS $simetra$
      SELECT 'turnovers_month'::text, jsonb_build_object('org_id', to_jsonb(d.k1), 'label', to_jsonb(d.k2), 'month', to_jsonb(d.k3)), CASE WHEN d.e1 = 0 THEN NULL ELSE jsonb_build_object('qty', d.e1) END, CASE WHEN d.n = 0 THEN NULL ELSE jsonb_build_object('qty', d.a1) END FROM (SELECT u.k1, u.k2, u.k3, coalesce(sum(u.e1), 0) AS e1, coalesce(sum(u.a1), 0) AS a1, count(u.n) AS n FROM (SELECT mv.org_id AS k1, mv.label AS k2, pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k3, mv.qty AS e1, NULL AS a1, NULL AS n FROM public.sales mv WHERE mv.active UNION ALL SELECT x.org_id, x.label, x.month, NULL, x.qty, 1 FROM public.sales_turnovers_month x) u GROUP BY u.k1, u.k2, u.k3) d WHERE d.e1 <> d.a1 ORDER BY 1, 2
      $simetra$;",
      ]
    `)
  })
})

// --- Тіло функції коду проти дозвільного переліку (інваріант 5) -------------

const CATALOG_TYPES: Record<string, string> = {
  varchar: "character varying",
  timestamptz: "timestamp with time zone",
  timestamp: "timestamp without time zone",
  int2: "smallint",
  int4: "integer",
  int8: "bigint",
  bool: "boolean",
}

type N = Record<string, unknown>
const names = (list: unknown) =>
  (list as { String: { sval: string } }[]).map((n) => n.String.sval)

function typeName(node: N): string {
  const base = names(node.names).at(-1)!
  const type = CATALOG_TYPES[base] ?? base
  return node.arrayBounds === undefined ? type : `${type}[]`
}

/**
 * Тип виразу тіла функції коду; кожен виклик — сигнатура з
 * `KEY_CODE_BUILTINS`, кожне `::text` — з типу `KEY_CODE_TEXT_CASTS`. Вузол
 * поза відомою формою — помилка: тіло мусить лишатися перевірним.
 */
function typeOf(
  node: Node,
  params: string[],
  columns: Map<string, string>
): string {
  const [kind, raw] = Object.entries(node)[0]! as [string, N]
  const of = (n: unknown) => typeOf(n as Node, params, columns)
  switch (kind) {
    case "ParamRef":
      return params[(raw.number as number) - 1]!
    case "ColumnRef":
      return columns.get(names(raw.fields).join("."))!
    case "A_Const":
      return "unknown"
    case "TypeCast": {
      const source = of(raw.arg)
      const target = typeName(raw.typeName as N)
      if (target !== "text" || !KEY_CODE_TEXT_CASTS.includes(source))
        throw new Error(`cast ${source} -> ${target}`)
      return "text"
    }
    case "A_Expr": {
      const sides = [of(raw.lexpr), of(raw.rexpr)]
      if (
        names(raw.name).join() !== "||" ||
        sides.some((t) => t !== "text" && t !== "unknown")
      )
        throw new Error(
          `operator ${names(raw.name).join()} on ${sides.join(", ")}`
        )
      return "text"
    }
    case "FuncCall": {
      const args = ((raw.args ?? []) as Node[]).map((a) => {
        const t = of(a)
        return t === "unknown" ? "text" : t.endsWith("[]") ? "anyarray" : t
      })
      for (const sort of (raw.agg_order ?? []) as { SortBy: { node: Node } }[])
        of(sort.SortBy.node)
      const signature = `${names(raw.funcname).at(-1)}(${args.join(", ")})`
      const found = KEY_CODE_BUILTINS.find((b) => b.signature === signature)
      if (found === undefined) throw new Error(`function ${signature}`)
      return found.returns
    }
    case "CaseExpr": {
      for (const when of raw.args as {
        CaseWhen: { expr: { NullTest: { arg: Node } }; result: Node }
      }[]) {
        of(when.CaseWhen.expr.NullTest.arg)
        of(when.CaseWhen.result)
      }
      return of(raw.defresult)
    }
    case "CoalesceExpr":
      return (
        (raw.args as Node[]).map(of).find((t) => t !== "unknown") ?? "unknown"
      )
    case "SubLink":
      return selectType(raw.subselect as Node, params, columns)
    default:
      throw new Error(`node ${kind}`)
  }
}

function selectType(
  node: Node,
  params: string[],
  outer: Map<string, string>
): string {
  const select = (node as { SelectStmt: N }).SelectStmt
  const columns = new Map(outer)
  for (const from of (select.fromClause ?? []) as { RangeFunction: N }[]) {
    // `unnest($k) WITH ORDINALITY AS e(v, n)`: елемент і порядковий номер.
    const call = (
      (from.RangeFunction.functions as { List: { items: Node[] } }[])[0]!.List
        .items[0] as { FuncCall: N }
    ).FuncCall
    if (names(call.funcname).join() !== "unnest") throw new Error("from")
    const array = typeOf((call.args as Node[])[0]!, params, columns)
    const alias = from.RangeFunction.alias as {
      aliasname: string
      colnames: unknown
    }
    const [value, ordinal] = names(alias.colnames)
    columns.set(`${alias.aliasname}.${value}`, array.slice(0, -2))
    columns.set(`${alias.aliasname}.${ordinal}`, "bigint")
  }
  const targets = select.targetList as { ResTarget: { val: Node } }[]
  if (targets.length !== 1) throw new Error("targets")
  return typeOf(targets[0]!.ResTarget.val, params, columns)
}

/** Перевірка тіла функції коду: результат — `text`, інакше виняток. */
function checkKeyCode(sql: string): string {
  const parsed = parse(sql)
  if (!parsed.ok) throw new Error(parsed.message)
  const fn = (parsed.statements[0]!.stmt as { CreateFunctionStmt: N })
    .CreateFunctionStmt
  const params = (
    (fn.parameters ?? []) as { FunctionParameter: { argType: N } }[]
  ).map((p) => typeName(p.FunctionParameter.argType))
  const options = fn.options as { DefElem: { defname: string; arg: N } }[]
  const body = names(
    (options.find((o) => o.DefElem.defname === "as")!.DefElem.arg.List as N)
      .items
  )[0]!
  const statement = parse(body)
  if (!statement.ok) throw new Error(statement.message)
  return selectType(statement.statements[0]!.stmt, params, new Map())
}

describe("key code body: only immutable, session-independent builtins", () => {
  const stockKeyCode = () =>
    unitSql(
      scoped,
      `function:public.stock_simetra_key_code(uuid,"varchar",timestamptz,bytea,"numeric",text[])`
    )

  it("the generated body passes the allowlist", () => {
    expect(checkKeyCode(stockKeyCode())).toBe("text")
    // Решта типів вимірів: посилання, поліморфне, логічний, UUID, ціле,
    // масиви переліку й байтів.
    expect(
      checkKeyCode(
        unitSql(
          scoped,
          "function:public.ledger_simetra_key_code(uuid,uuid,text,uuid,bool,uuid,int4,text[],bytea[])"
        )
      )
    ).toBe("text")
    expect(
      checkKeyCode(unitSql(unscoped, "function:public.cash_simetra_key_code()"))
    ).toBe("unknown")
  })

  // Сам перевіряч ловить заборонені форми: інакше зелений тест вище нічого не доводить.
  it.each([
    [
      "array_to_string",
      (sql: string) =>
        sql.replace(
          /CASE WHEN \$6 IS NULL.*END/,
          "quote_nullable(array_to_string($6, ','))"
        ),
    ],
    [
      "quote_nullable(anyelement)",
      (sql: string) =>
        sql.replace("quote_nullable(($1)::text)", "quote_nullable($1)"),
    ],
    [
      "timestamptz::text",
      (sql: string) =>
        sql.replace(
          "(extract(epoch FROM timezone('UTC', $3)))::text",
          "($3)::text"
        ),
    ],
    [
      "bytea::text",
      (sql: string) => sql.replace("(encode($4, 'hex'))::text", "($4)::text"),
    ],
  ])("refuses %s", (_, mutate) => {
    const mutated = mutate(stockKeyCode())
    expect(mutated).not.toBe(stockKeyCode())
    expect(() => checkKeyCode(mutated)).toThrow()
  })
})

// --- Спільна проєкція рухів (регістри «Віртуальні таблиці») ------------------------------

describe("shared movement projection: fully qualified over bare columns", () => {
  it.each([
    ["balance", () => scoped, STOCK_ID],
    ["turnover", () => scoped, SALES_ID],
    ["unscoped balance without dimensions", () => unscoped, CASH_ID],
  ])("%s", (_, model, id) => {
    const register = model().contracts.registers.find(
      (r) => r.registerId === id
    )!
    const projection = derivedParts(
      register,
      model().physical,
      model().project.naming.attributeCase
    )!
    const { alias } = projection
    const expressions = [
      projection.active,
      ...projection.key.map((k) => k.value),
      projection.period,
      projection.recorderType,
      projection.recorderId,
      projection.month,
      ...projection.resources.flatMap((r) => [
        ...Object.values(r.turnover),
        ...(r.balance === undefined ? [] : [r.balance]),
      ]),
    ]
    const parsed = parse(
      `SELECT ${expressions.join(", ")} FROM ${projection.movements.schema}.${projection.movements.name} ${alias}`
    )
    expect(parsed.ok).toBe(true)
    expect(unqualified(parsed.ok && parsed.statements)).toEqual([])
    // Ключ — голі колонки рухів: звуження за кодом ключа (регістри «Віртуальні таблиці»).
    expect(projection.key.map((k) => k.value)).toEqual(
      projection.key.map((k) => `${alias}.${k.column}`)
    )
    // Місяць руху — той самий вираз, що ключ обертів тригера.
    expect(
      projection.month.replaceAll("pg_catalog.", "").replace(`${alias}.`, "")
    ).toBe(register.turnoversMonth!.monthExpression)
    // Внесок у залишок — рівно в регістра з `totals`.
    expect(projection.resources.map((r) => r.balance !== undefined)).toEqual(
      projection.resources.map(() => register.totals !== undefined)
    )
  })
})

describe("stage 3: key code indexes and array dimension shape", () => {
  const keys = (table: PhysicalTable) =>
    table.indexes
      .filter((i) => i.keys.some((k) => "expression" in k))
      .map((i) => i.keys.map((k) => ("column" in k ? k.column : k.expression)))

  const CODE =
    "public.stock_simetra_key_code(org_id, (label)::character varying, at, blob, amount, tags)"

  it("a balance register indexes the code on movements, totals and turnovers", () => {
    expect([
      keys(tableOf(scoped, "stock")),
      keys(tableOf(scoped, "stock_totals")),
      keys(tableOf(scoped, "stock_turnovers_month")),
    ]).toEqual([
      [[CODE, "period", "recorder_type", "recorder_id"]],
      [[CODE]],
      [[CODE, "month"]],
    ])
  })

  it("a turnover register has no code index; an unscoped one codes by dimensions", () => {
    expect(
      ["sales", "sales_turnovers_month"].flatMap((t) =>
        keys(tableOf(scoped, t))
      )
    ).toEqual([])
    expect(keys(tableOf(unscoped, "stock_totals"))).toEqual([
      ["public.stock_simetra_key_code((label)::character varying, day)"],
    ])
    expect(keys(tableOf(unscoped, "cash_totals"))).toEqual([
      ["public.cash_simetra_key_code()"],
    ])
  })

  it("an array dimension is one-dimensional from 1 on all three tables", () => {
    expect(
      ["stock", "stock_totals", "stock_turnovers_month"].map((name) =>
        tableOf(scoped, name).checks.filter((c) => c.name.endsWith("_shape"))
      )
    ).toEqual(
      ["stock", "stock_totals", "stock_turnovers_month"].map((name) => [
        {
          name: `${name}_tags_shape`,
          expression: "array_ndims(tags) <= 1 AND array_lower(tags, 1) = 1",
        },
      ])
    )
  })
})

describe("stage 2: register dimension types", () => {
  it.each([
    ["Json", { type: "Json" }],
    ["Json array", { type: "Json", array: true }],
  ])(
    "a %s dimension of an accumulation register is an error",
    async (_, type) => {
      const files = registersK4()
      const file = "accumulation-registers/Sales/Sales.meta.json"
      const sales = JSON.parse(files.get(file)!) as { dimensions: unknown[] }
      sales.dimensions.push(attribute("payload", type))
      files.set(file, JSON.stringify(sales))
      const result = await compile(files)
      expect(
        diagnosticBrief(result.diagnostics, ["register.dimension-json"])
      ).toEqual([
        { code: "register.dimension-json", file, params: { name: "payload" } },
      ])
      expect(
        result.diagnostics.find((d) => d.code === "register.dimension-json")
          ?.pointer
      ).toBe("/dimensions/1/type")
    }
  )
})

describe("stage 2: an accumulation register has resources", () => {
  it.each([
    ["an empty list", (data: Record<string, unknown>) => (data.resources = [])],
    ["no field", (data: Record<string, unknown>) => delete data.resources],
  ])("%s of resources is an error", async (_, strip) => {
    const files = registersK4()
    const file = "accumulation-registers/Sales/Sales.meta.json"
    const sales = JSON.parse(files.get(file)!) as Record<string, unknown>
    strip(sales)
    files.set(file, JSON.stringify(sales))
    const result = await compile(files)
    expect(
      diagnosticBrief(result.diagnostics, ["register.no-resources"])
    ).toEqual([
      { code: "register.no-resources", file, params: { name: "Sales" } },
    ])
    expect(
      result.diagnostics.find((d) => d.code === "register.no-resources")
        ?.pointer
    ).toBe("/resources")
  })
})

// регістри «Каталог рантайму»: похідне ім'я міри `balanceAndTurnovers` не затінює інше поле.
describe("stage 2: a measure name does not clash with another field", () => {
  const FILE = "accumulation-registers/Stock/Stock.meta.json"
  const clash = async (change: (stock: Record<string, unknown>) => void) => {
    const files = registersK4()
    const stock = JSON.parse(files.get(FILE)!) as Record<string, unknown>
    change(stock)
    files.set(FILE, JSON.stringify(stock))
    return compile(files)
  }
  const named = (name: string) => ({
    id: uuid(7899),
    name,
    physicalName: name.toLowerCase(),
    type: "String",
    length: 10,
  })

  it.each([
    ["a dimension", "dimensions"],
    ["an attribute", "attributes"],
  ])(
    "%s named <resource><Measure> is an error at the resource",
    async (_, field) => {
      const result = await clash((stock) => {
        stock[field] = [
          ...((stock[field] as unknown[] | undefined) ?? []),
          named("qtyOpening"),
        ]
      })
      expect(
        result.diagnostics
          .filter((d) => d.code === "register.measure-name-clash")
          .map((d) => [d.file, d.pointer, d.params])
      ).toEqual([
        [FILE, "/resources/0/name", { name: "qty", measure: "qtyOpening" }],
      ])
    }
  )

  it("a turnover register has no balanceAndTurnovers: the same name is fine", async () => {
    const files = registersK4()
    const file = "accumulation-registers/Sales/Sales.meta.json"
    const sales = JSON.parse(files.get(file)!) as Record<string, unknown>
    sales.attributes = [named("qtyOpening")]
    files.set(file, JSON.stringify(sales))
    const result = await compile(files)
    expect(
      result.diagnostics.filter((d) => d.code === "register.measure-name-clash")
    ).toEqual([])
  })

  const LOGICAL = ["name", "recorderMoment"] as const
  // Момент реєстратора має кожен регістр накопичення; фізичне ім'я дало б
  // функції дві однакові колонки, хоч логічні й різні.
  it.each([
    ["Stock", "dimensions", named("recorderMoment"), ...LOGICAL],
    ["Sales", "dimensions", named("recorderMoment"), ...LOGICAL],
    [
      "Sales",
      "dimensions",
      { ...named("shiftStart"), physicalName: "recorder_moment" },
      "physicalName",
      "recorder_moment",
    ],
    [
      "Sales",
      "resources",
      { ...named("recorderMoment"), type: "Integer", length: undefined },
      ...LOGICAL,
    ],
  ])(
    "%s: a field of %s with the name of the recorder moment is an error: %o",
    async (register, field, element, key, measure) => {
      const file = `accumulation-registers/${register}/${register}.meta.json`
      const files = registersK4()
      const data = JSON.parse(files.get(file)!) as Record<string, unknown[]>
      const index = data[field]!.push(element) - 1
      files.set(file, JSON.stringify(data))
      const result = await compile(files)
      expect(
        result.diagnostics
          .filter((d) => d.code === "register.measure-name-clash")
          .map((d) => [d.file, d.pointer, d.params])
      ).toEqual([
        [file, `/${field}/${index}/${key}`, { name: element.name, measure }],
      ])
    }
  )

  it("a name that differs in the measure only is fine", async () => {
    const result = await clash((stock) => {
      stock.attributes = [named("qtyOpeningBalance")]
    })
    expect(
      result.diagnostics.filter((d) => d.code === "register.measure-name-clash")
    ).toEqual([])
  })
})

describe("derived functions: totals names are reserved", () => {
  it("a verbatim function named like the trigger or the key code collides", async () => {
    const files = registersK4()
    files.set(
      "sql/public/clash.sql",
      [
        "CREATE FUNCTION public.stock_simetra_totals() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;",
        "CREATE FUNCTION public.stock_simetra_key_code() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;",
      ].join("\n")
    )
    const result = await compile(files)
    expect(
      result.diagnostics
        .filter((d) => d.code === "physical.function-duplicate")
        .map((d) => d.params?.name)
        .sort()
    ).toEqual(["stock_simetra_key_code", "stock_simetra_totals"])
  })
})
