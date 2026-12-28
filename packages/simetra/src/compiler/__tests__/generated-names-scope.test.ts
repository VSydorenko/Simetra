import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { principalsLayer } from "../../../test/db/rights-seed"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { markPropagationLayer } from "./fixtures/mark-propagation"
import {
  bareNames,
  codeNames,
  functionNames,
  withFieldsNamed,
  type NameRules,
} from "./fixtures/name-scope"
import { postingK3Layer } from "./fixtures/posting-k3"
import { registersK4WithRoles } from "./fixtures/registers-k4"
import {
  INVITATIONS,
  adminRoles,
  commandCoreLayer,
  periodicRegister,
  policyDomain,
  rootCreationDomain,
  singletonRegisters,
  writableRegister,
  writeRoles,
} from "./fixtures/rights"

/**
 * Поле застосунку може мати будь-яке ім'я, тож згенерована функція не ставить
 * голих імен там, де видно його колонки (правило — `LOCALS` у
 * `plpgsql-text.ts`): параметр — `$n` чи `<функція>.<параметр>`, змінна — з
 * міткою блоку, рядок цілком — `<псевдонім>.*`. Правило судить форму кожної
 * функції, а не перелік місць.
 */

let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
})

/** Перехідні таблиці тригера несуть колонки таблиці застосунку. */
const TRANSITION = new Set(["old_rows", "new_rows"])

describe("bareNames", () => {
  const rules: NameRules = {
    variables: new Set(["v_x"]),
    isApplicationTable: (schema) => schema === "app",
  }
  it.each([
    ["SELECT to_jsonb(l) FROM app.item l", ["l"]],
    ["SELECT (SELECT to_jsonb(l)) FROM app.item l", ["l"]],
    ["SELECT to_jsonb(n) FROM (SELECT 1 AS a) n", ["n"]],
    ["SELECT to_jsonb(l.*), l.id FROM app.item l", []],
    ["SELECT e FROM jsonb_array_elements('[]') e", []],
    ["SELECT 1 FROM app.item l WHERE l.id = v_x", ["v_x"]],
    ["SELECT 1 FROM app.item l WHERE l.id = shell.v_x", []],
    ["SELECT 1 FROM simetra.journal j WHERE j.id = v_x", []],
    ["SELECT (SELECT v_x) FROM app.item l", ["v_x"]],
    ["SELECT v_x FROM jsonb_populate_record(NULL::app.item, '{}') n", ["v_x"]],
    ["UPDATE app.item r SET a = v_x", ["v_x"]],
    ["DELETE FROM app.item r WHERE r.id = v_x", ["v_x"]],
    ["INSERT INTO app.item (a) VALUES (v_x)", []],
    ["INSERT INTO app.item (a) VALUES (1) RETURNING v_x", ["v_x"]],
    [
      "INSERT INTO app.item (a) VALUES (1) ON CONFLICT (v_x) DO NOTHING",
      ["v_x"],
    ],
  ])("%s", (sql, found) => {
    const parsed = parse(sql)
    if (!parsed.ok) throw new Error(sql)
    expect(
      bareNames(
        parsed.statements.map((s) => s.stmt),
        rules
      ).map((b) => b.name)
    ).toEqual(found)
  })
})

// У SQL-функції однойменна колонка перемагає параметр мовчки, без `42702`.
it("reads the parameters of a LANGUAGE sql function", () => {
  const { statements, variables } = functionNames(
    "CREATE FUNCTION app.f(p_x int) RETURNS int LANGUAGE sql AS $$ SELECT i.id FROM app.item i WHERE i.id = p_x AND i.id = f.p_x AND i.id = $1 $$;",
    parse,
    plpgsql
  )
  expect(
    bareNames(statements, { variables, isApplicationTable: () => true })
  ).toEqual([{ name: "p_x", use: "variable" }])
})

describe("generated functions do not depend on field names", () => {
  const projects: [string, () => Map<string, string>][] = [
    ["kitchen sink", kitchenSink],
    ["registers", registersK4WithRoles],
    ["root creation", rootCreationDomain],
    [
      "command kernels, posting and invitations",
      () =>
        policyDomain(
          writeRoles(),
          adminRoles(),
          commandCoreLayer(),
          postingK3Layer(),
          INVITATIONS
        ),
    ],
    [
      "mark propagation",
      () =>
        policyDomain(
          writeRoles(),
          adminRoles(),
          commandCoreLayer(),
          markPropagationLayer()
        ),
    ],
    [
      "principals",
      () => policyDomain(writeRoles(), adminRoles(), principalsLayer()),
    ],
    [
      "record set kernels",
      () =>
        policyDomain(
          writeRoles(),
          writableRegister(),
          periodicRegister(),
          singletonRegisters()
        ),
    ],
  ]
  const seen = new Set<string>()

  const functionsOf = (model: CompiledModel) =>
    model.sqlUnits
      .filter((unit) => unit.class === "function")
      .map((unit) => ({
        identity: unit.identity,
        ...functionNames(unit.sql, parse, plpgsql),
      }))

  const violations = (model: CompiledModel) => {
    const tables = new Set(
      model.physical.tables
        .filter((t) => t.schema !== "simetra")
        .map((t) => `${t.schema}.${t.name}`)
    )
    return functionsOf(model).flatMap(({ identity, statements, variables }) => {
      seen.add(identity.replace(/\(.*$/, ""))
      return bareNames(statements, {
        variables,
        isApplicationTable: (schema, name) =>
          schema === undefined
            ? TRANSITION.has(name)
            : tables.has(`${schema}.${name}`),
      }).map((b) => `${identity}: ${b.use} ${b.name}`)
    })
  }

  it.each(projects)(
    "%s",
    async (_, files) => {
      const base = (await compile(files())).model!
      expect([...new Set(violations(base))]).toEqual([])
      // Колонку застосунку, поставлену голою, видно лише тоді, коли її ім'я
      // повторює ім'я змінної.
      const named = await compile(
        withFieldsNamed(files(), codeNames(base, parse, plpgsql))
      )
      expect(named.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      expect([...new Set(violations(named.model!))]).toEqual([])
    },
    60_000
  )

  // Звужений перелік одиниць зробив би правило сліпим.
  it("covers every family of functions", () => {
    expect([...seen]).toEqual(
      expect.arrayContaining(
        [
          "simetra.rights_tx_check",
          "simetra.current_user_id",
          "simetra.provision_user",
          "simetra.storage_rows_exist",
          "simetra.invitation_put",
          "simetra.invitation_accept",
          "simetra.principal_provision",
          "simetra.principal_key_put",
          "simetra.principal_enroll",
          "simetra.org_id_root_creator",
          "public.ticket_save",
          "public.ticket_mark_targets",
          "public.ticket_admit",
          "public.ticket_lock",
          "public.subject_price_write",
          "public.task_report_post_movements",
          "public.task_hours_simetra_totals",
        ].map((name) => `function:${name}`)
      )
    )
  })
})
