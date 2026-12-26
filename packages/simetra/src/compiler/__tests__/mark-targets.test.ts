import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  type CompiledModel,
} from "simetra/compiler"
import { catalogCommandContracts } from "../catalog-command/contracts"
import { buildMarkTargetsUnits } from "../catalog-command/mark-targets"
import { loadSqlParser } from "../sql/parse"
import { loadPlpgsqlParser } from "../sql/plpgsql"
import type { SqlUnit } from "../sql/units"
import { ownerGraphOf } from "../stages/owner-closure"
import { expectClean, uuid } from "./helpers"
import {
  AREA_ID,
  DEAL_ID as DEAL,
  LINE_ID as LINE,
  PARTY_ID as PARTY,
  PLOT_ID,
  POSTER_ID,
  VENDOR_ID as VENDOR,
  markPropagationLayer,
  ownedBy,
} from "./fixtures/mark-propagation"
import {
  ORG_ASSIGNMENTS_ID,
  USERS_FILE,
  adminRoles,
  catalog,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import {
  bodyShape,
  loadShapeParsers,
  lockStrengths,
  nodes,
  tree,
} from "./fixtures/sql-shape"

const NOTE = uuid(8805)

/**
 * Поверх шару поширення: довідник прав «Призначення ролей» → `Note`, а
 * «Користувачі» ієрархічні — підлеглі є, а операції позначки немає.
 */
const layer = (): Layer => ({
  ...markPropagationLayer(),
  [USERS_FILE]: { hierarchyType: "ItemsOnly" },
  "catalogs/Note/Note.meta.json": catalog(
    NOTE,
    "Note",
    "note",
    ownedBy("OrgRoleAssignments")
  ),
})

let model: CompiledModel
let units: SqlUnit[]

type Input = Parameters<typeof buildMarkTargetsUnits>[0]

/** Генератор тими самими входами, що їх має конвеєр. */
async function build(patch: (input: Input) => Input = (i) => i) {
  const parsers = {
    parse: await loadSqlParser(),
    plpgsql: await loadPlpgsqlParser(),
  }
  const attributeCase = model.project.naming.attributeCase
  return buildMarkTargetsUnits(
    patch({
      catalogCommands: catalogCommandContracts({
        access: model.contracts.access,
        rights: model.contracts.rights,
        physical: model.physical,
        objects: model.objects,
        folders: model.folders,
        attributeCase,
        owners: ownerGraphOf(model.objects, model.project.defaultSchema),
        scopeRootIds: new Set(
          model.scopeKinds.flatMap((k) =>
            "objectId" in k.root ? [k.root.objectId] : []
          )
        ),
        subscriptions: model.contracts.eventSubscriptions,
        units: model.sqlUnits,
        ...parsers,
      }),
      owners: ownerGraphOf(model.objects, "public"),
      contracts: model.contracts,
      physical: model.physical,
      attributeCase,
      module: model.project.name,
      units: model.sqlUnits,
      ...parsers,
    })
  )
}

beforeAll(async () => {
  await loadShapeParsers()
  const result = await compileRights(
    policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), layer())
  )
  expectClean(result)
  model = result.model!
  units = model.sqlUnits.filter((u) => u.sql.includes("_mark_targets("))
})

const functionOf = (table: string) =>
  units.find(
    (u) =>
      u.identity === `function:public.${table}_mark_targets(uuid,bool,int4)`
  )!

type Step = ReturnType<typeof bodyShape>[number]
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Кроки функції й пошук кроку за цілим деревом, від індексу `from`. */
function stepsOf(table: string) {
  const shape = bodyShape(functionOf(table).sql)
  const at = (type: string, sql: string, from = 0) =>
    shape.findIndex(
      (s, i) =>
        i >= from && s.type === type && same(s.expressions[0]?.tree, tree(sql))
    )
  return {
    shape,
    at,
    ifAt: (condition: string, from = 0) =>
      at("if", `SELECT ${condition}`, from),
    /** Рядкові опції відмови одразу за умовою. */
    refusal: (index: number) => refusalOf(shape[index + 1]!),
  }
}
const refusalOf = (step: Step) => {
  expect(step.type).toBe("raise")
  return step.expressions.flatMap((e) =>
    nodes(e.tree, "sval").map((v) => (v as { sval: string }).sval)
  )
}

// Очікуваний SQL — літерали: виклик будівника умови тут був би тавтологією.
const TENANT =
  "r.org_id = ANY (ARRAY(SELECT public.org_member_member_scopes()))"
const right = (action: string, label: string) =>
  `r.org_id = ANY (ARRAY(SELECT simetra.rights_any('${action}', '${label}')))`
const MY_MEMBERS =
  "r.assignee_id = ANY (ARRAY(SELECT simetra.rights_my_members('00000000-0000-4000-8000-000000006001'::uuid)))"
/** Право дії над рядком: у `Deal` ще й власні угоди за `assignee`. */
const allowed = (action: string, table: string) =>
  table === "deal"
    ? `(${right(action, table)} OR (${MY_MEMBERS} AND r.org_id = ANY (ARRAY(SELECT simetra.rights_own('${action}', '${table}')))))`
    : right(action, table)
const denied = (table: string, targets: string) =>
  `EXISTS (SELECT 1 FROM public.${table} r WHERE r.id = ANY (${targets}) AND (${TENANT} AND ${allowed("read", table)} AND ${TENANT} AND ${allowed("markDeletion", table)}) IS NOT TRUE)`
const lockOf = (table: string, targets: string) =>
  `SELECT ARRAY(SELECT k.id FROM (SELECT r.id AS id FROM public.${table} r WHERE r.id = ANY (${targets}) ORDER BY r.id FOR NO KEY UPDATE) k)`
const isolation = "current_setting('transaction_isolation') <> 'read committed'"
const context = (action: string, label: string) =>
  `(SELECT simetra.command_action()) IS DISTINCT FROM '${action}' OR (SELECT simetra.command_root('${label}')) IS DISTINCT FROM $1`
const noRight = (action: string, table: string) =>
  `NOT EXISTS (SELECT 1 FROM public.${table} r WHERE r.id = $1 AND ${TENANT} AND ${right(action, table)})`
const limit =
  "(cardinality(shell.v_targets_1) + cardinality(shell.v_targets_2) + cardinality(shell.v_targets_3) > $3) IS NOT FALSE"

const partyWalk = (locked: boolean) => {
  const both = (n: number) =>
    locked ? `AND w.id = ANY (shell.v_targets_${n})` : ""
  return `
  WITH RECURSIVE walk(object, id, marked) AS (
    SELECT '${PARTY}'::uuid, r.id, r.deletion_mark FROM public.party r WHERE r.id = $1
    UNION
    SELECT n.object, n.id, n.marked FROM walk w CROSS JOIN LATERAL (
      SELECT '${PARTY}'::uuid, r.id, r.deletion_mark FROM public.party r WHERE w.object = '${PARTY}'::uuid AND r.parent_id = w.id
      UNION ALL
      SELECT '${DEAL}'::uuid, r.id, r.deletion_mark FROM public.deal r WHERE w.object = '${DEAL}'::uuid AND r.parent_id = w.id
      UNION ALL
      SELECT '${DEAL}'::uuid, r.id, r.deletion_mark FROM public.deal r WHERE w.object = '${PARTY}'::uuid AND r.owner_type = 'party' AND r.owner_id = w.id
      UNION ALL
      SELECT '${LINE}'::uuid, r.id, r.deletion_mark FROM public.aline r WHERE w.object = '${DEAL}'::uuid AND r.owner_id = w.id
    ) n(object, id, marked)
  )
  SELECT
    ARRAY(SELECT w.id FROM walk w WHERE w.object = '${PARTY}'::uuid AND w.marked IS DISTINCT FROM $2 AND w.id <> $1 ${both(1)} ORDER BY w.id),
    ARRAY(SELECT w.id FROM walk w WHERE w.object = '${DEAL}'::uuid AND w.marked IS DISTINCT FROM $2 ${both(2)} ORDER BY w.id),
    ARRAY(SELECT w.id FROM walk w WHERE w.object = '${LINE}'::uuid AND w.marked IS DISTINCT FROM $2 ${both(3)} ORDER BY w.id)`
}

/** Довідники замикання `Party` у порядку проєкту: власник раніше за підлеглий. */
const CLOSURE = [
  ["party", "shell.v_targets_1", PARTY],
  ["deal", "shell.v_targets_2", DEAL],
  ["aline", "shell.v_targets_3", LINE],
] as const

/** Усі знайдені й строго зростають. */
function expectOrder(order: number[]) {
  expect(Math.min(...order), JSON.stringify(order)).toBeGreaterThanOrEqual(0)
  expect(order).toEqual([...new Set(order)].sort((a, b) => a - b))
}

describe("<t>_mark_targets: order of steps", () => {
  /** Перший крок, що читає дані: до нього — лише контекст. */
  const firstWalk = (s: ReturnType<typeof stepsOf>) =>
    s.at("execsql", partyWalk(false))
  const lastLock = (s: ReturnType<typeof stepsOf>) =>
    s.at("execsql", lockOf("aline", "shell.v_targets_3"))

  it("refuses outside READ COMMITTED before anything else", () => {
    const s = stepsOf("party")
    const index = s.ifAt(isolation)
    expect(index).toBe(s.shape.findIndex((x) => x.expressions.length > 0))
    expect(s.refusal(index)).toEqual(
      expect.arrayContaining(["0A000", "mark-targets.isolation"])
    )
  })

  it("checks the phase context right after the isolation, before any row", () => {
    const s = stepsOf("party")
    const index = s.ifAt(context("markDeletion", "party"))
    expect(index).toBe(s.ifAt(isolation) + 2)
    expect(s.refusal(index)).toEqual(
      expect.arrayContaining(["42501", "command.context", "phase"])
    )
  })

  it("judges the root within the tenant boundary before the walk", () => {
    const s = stepsOf("party")
    const index = s.ifAt(noRight("markDeletion", "party"))
    expect(index).toBe(s.ifAt(context("markDeletion", "party")) + 2)
    expect(s.refusal(index)).toEqual(
      expect.arrayContaining(["42501", "command.forbidden", "no-right"])
    )
    expect(firstWalk(s)).toBe(index + 2)
  })

  // Рядок без права функція не замикає: інакше відмова чекала б на чужий запис
  // і блокувала його.
  it("judges every target of the first walk before the first lock", () => {
    const s = stepsOf("party")
    const judged = CLOSURE.map(([table, targets]) =>
      s.ifAt(denied(table, targets))
    )
    expectOrder([
      firstWalk(s),
      ...judged,
      s.at("execsql", lockOf("party", "shell.v_targets_1")),
    ])
    for (const index of judged) {
      expect(s.refusal(index)).toEqual(
        expect.arrayContaining(["42501", "command.forbidden", "subordinate"])
      )
    }
  })

  // Про межу дізнається лише той, хто має право на всі цілі.
  it("applies the limit after the rights and before the locks; a NULL limit refuses", () => {
    const s = stepsOf("party")
    const index = s.ifAt(limit)
    expectOrder([
      s.ifAt(denied("aline", "shell.v_targets_3")),
      index,
      s.at("execsql", lockOf("party", "shell.v_targets_1")),
    ])
    expect(s.refusal(index)).toEqual(
      expect.arrayContaining([
        "22023",
        "command.invalid",
        "subordinates-too-many",
      ])
    )
  })

  it("locks only the targets: catalogs in project order, rows by key", () => {
    const s = stepsOf("party")
    expectOrder(
      CLOSURE.map(([table, targets]) => s.at("execsql", lockOf(table, targets)))
    )
    // Інших замків немає: рядок кореня й advisory-замки бере `_mark_deletion`.
    expect(
      s.shape.flatMap((x) => lockStrengths(x.expressions.map((e) => e.tree)))
    ).toEqual(CLOSURE.map(() => "LCS_FORNOKEYUPDATE"))
    expect(functionOf("party").sql).not.toContain("pg_advisory")
  })

  // Рядок, який перенесли, поки функція чекала замка, випадає; рядок, якого
  // перший обхід не бачив, не замкнено, тож його не повертають.
  it("walks again after the locks and keeps the targets of both walks", () => {
    const s = stepsOf("party")
    const index = s.at("execsql", partyWalk(true))
    expect(index).toBe(lastLock(s) + 1)
    // Між обходами набір кожного довідника заміняють ключі самого замка.
    expect(functionOf("party").sql.match(/INTO [^;]+/g)).toEqual([
      "INTO shell.v_targets_1, shell.v_targets_2, shell.v_targets_3",
      "INTO shell.v_targets_1",
      "INTO shell.v_targets_2",
      "INTO shell.v_targets_3",
      "INTO shell.v_targets_1, shell.v_targets_2, shell.v_targets_3",
    ])
  })

  it("judges every target again after the locks, before returning any", () => {
    const s = stepsOf("party")
    const from = lastLock(s) + 1
    const judged = CLOSURE.map(([table, targets]) =>
      s.ifAt(denied(table, targets), from)
    )
    expectOrder([
      s.at("execsql", partyWalk(true)),
      ...judged,
      s.shape.findIndex((x) => x.type === "return_query"),
    ])
    for (const index of judged) {
      expect(s.refusal(index)).toContain("subordinate")
    }
  })

  it("returns the object and the key of each target in the lock order", () => {
    const s = stepsOf("party")
    const returned = s.shape.filter((x) => x.type === "return_query")
    expect(returned.map((x) => x.expressions[0]!.tree)).toEqual(
      CLOSURE.map(([, targets, id]) =>
        tree(
          `SELECT '${id}'::uuid, t.key FROM unnest(${targets}) AS t(key) ORDER BY t.key`
        )
      )
    )
  })
})

describe("<t>_mark_targets: closure and rights", () => {
  // `Vendor` без ієрархії: власних цілей немає, а пара звіряє його мітку.
  it("compares a polymorphic owner by the pair of label and id", () => {
    const sql = functionOf("vendor").sql
    expect(sql).toContain(
      `w.object = '${VENDOR}'::uuid AND r.owner_type = 'vendor' AND r.owner_id = w.id`
    )
    expect(sql).not.toContain("'party'")
    expect(sql).not.toContain("shell.v_targets_1")
  })

  // Право цілі — дія її довідника; кореня довідника прав — `administerRights`.
  it("a rights catalog as the root is judged by administerRights, its targets by markDeletion", () => {
    const s = stepsOf("org_role_assignments")
    const root = "org_role_assignments"
    expectOrder([
      s.ifAt(context("administerRights", root)),
      s.ifAt(noRight("administerRights", root)),
      s.ifAt(denied("note", "shell.v_targets_2")),
      s.at("execsql", lockOf("note", "shell.v_targets_2")),
    ])
    expect(functionOf(root).sql).toContain(
      `w.object = '${ORG_ASSIGNMENTS_ID}'::uuid AND r.owner_id = w.id`
    )
    expect(functionOf(root).sql).toContain(`SELECT '${NOTE}'::uuid, t.key`)
  })

  // Носії власності, виміру й контейнера: умова цілі — уся диз'юнкція предикатів
  // за читанням і за позначкою, а рядок з носієм `NULL` — відмова.
  it("judges a target with carriers by every predicate, NULL-safe", () => {
    const regions =
      "r.region_id = ANY (ARRAY(SELECT simetra.rights_dimension_values('00000000-0000-4000-8000-000000006060'::uuid)))"
    const scoped = (call: string) =>
      `r.org_id = ANY (ARRAY(SELECT simetra.${call}))`
    const contained = (call: string) =>
      `r.project_id = ANY (ARRAY(SELECT simetra.rights_container(${call})))`
    const every = (action: string) =>
      `(${[
        `(${scoped(`rights_any('${action}', 'ticket')`)})`,
        `(${MY_MEMBERS} AND ${scoped(`rights_own('${action}', 'ticket')`)})`,
        `(${regions} AND ${scoped(`rights_dim('${action}', 'ticket', '00000000-0000-4000-8000-000000006060'::uuid)`)})`,
        `(${contained(`'${action}', 'ticket', 'any', NULL`)})`,
        `(${MY_MEMBERS} AND ${contained(`'${action}', 'ticket', 'own', NULL`)})`,
        `(${regions} AND ${contained(`'${action}', 'ticket', 'dimension', '00000000-0000-4000-8000-000000006060'::uuid`)})`,
      ].join(" OR ")})`
    const s = stepsOf("ticket")
    const condition = `EXISTS (SELECT 1 FROM public.ticket r WHERE r.id = ANY (shell.v_targets_1) AND (${TENANT} AND ${every("read")} AND ${TENANT} AND ${every("markDeletion")}) IS NOT TRUE)`
    const first = s.ifAt(condition)
    expectOrder([first, s.ifAt(condition, first + 1)])
  })

  // Глобальний корінь межі не має, а скоуплена ціль має — і тоді, коли її
  // читання відкриває `publicRead`: межу дає дія позначки.
  it("a global root keeps the tenant boundary of its scoped targets", () => {
    const s = stepsOf("area")
    expectOrder([
      s.ifAt(
        "NOT EXISTS (SELECT 1 FROM public.area r WHERE r.id = $1 AND (SELECT simetra.has_right('markDeletion', 'area', 'any', NULL)))"
      ),
      s.ifAt(
        `EXISTS (SELECT 1 FROM public.plot r WHERE r.id = ANY (shell.v_targets_2) AND (${[
          TENANT,
          "((r.org_id = ANY (ARRAY(SELECT simetra.rights_any('read', 'plot')))) OR (r.site_id = ANY (ARRAY(SELECT simetra.rights_container('read', 'plot', 'any', NULL)))))",
          TENANT,
          "((r.org_id = ANY (ARRAY(SELECT simetra.rights_any('markDeletion', 'plot')))) OR (r.site_id = ANY (ARRAY(SELECT simetra.rights_container('markDeletion', 'plot', 'any', NULL)))))",
        ].join(" AND ")}) IS NOT TRUE)`
      ),
      s.ifAt(
        `EXISTS (SELECT 1 FROM public.poster r WHERE r.id = ANY (shell.v_targets_3) AND ((SELECT simetra.current_user_id()) IS NOT NULL AND ${TENANT} AND ${right("markDeletion", "poster")}) IS NOT TRUE)`
      ),
    ])
    for (const id of [AREA_ID, PLOT_ID, POSTER_ID]) {
      expect(functionOf("area").sql).toContain(`SELECT '${id}'::uuid, t.key`)
    }
  })
})

describe("<t>_mark_targets: unit", () => {
  it("exists only for a catalog with subordinates and the mark operation", () => {
    expect(
      units
        .filter((u) => u.class === "function")
        .map((u) => u.name)
        .sort()
    ).toEqual([
      "area_mark_targets",
      "deal_mark_targets",
      "org_role_assignments_mark_targets",
      "party_mark_targets",
      "ticket_mark_targets",
      "vendor_mark_targets",
    ])
    // Каталог рантайму називає функцію рівно там, де вона є: поле без функції
    // зламало б кожну позначку, а функція без поля її не поширила б.
    expect(
      buildRuntimeCatalog(model)
        .objects.flatMap((o) => o.operations?.markDeletion?.targets ?? [])
        .map((fn) => `${fn.schema}.${fn.name}`)
        .sort()
    ).toEqual(
      units
        .filter((u) => u.class === "function")
        .map((u) => `${u.schema}.${u.name}`)
        .sort()
    )
    // Клієнт знає лише, що підлеглі бувають; звичайний довідник і документ — ні.
    const runtime = buildRuntimeCatalog(model)
    const told = buildClientCatalog(runtime, model).objects.flatMap((o) =>
      o.operationFacts?.markDeletion === undefined
        ? []
        : [[o.name, o.operationFacts.markDeletion.subordinates === true]]
    )
    expect(told.filter(([, has]) => has).map(([name]) => name)).toEqual(
      runtime.objects
        .filter((o) => o.operations?.markDeletion?.targets !== undefined)
        .map((o) => o.name)
    )
    expect(told.some(([, has]) => !has)).toBe(true)
    // «Користувачі» фікстури ієрархічні, але позначки не мають.
    expect(
      ownerGraphOf(model.objects, "public").hasSubordinates(
        model.contracts.users!.objectId
      )
    ).toBe(true)
  })

  it("is not generated without rights functions", async () => {
    expect(
      await build((input) => ({
        ...input,
        contracts: { ...input.contracts, roles: [] },
      }))
    ).toEqual([])
  })

  // Мовчазний пропуск лишив би рядки довідника без позначки.
  it("fails loudly when a subordinate has no command core", async () => {
    await expect(
      build((input) => ({
        ...input,
        catalogCommands: input.catalogCommands.filter(
          (c) => c.objectId !== LINE
        ),
      }))
    ).rejects.toThrow("internal: missing core of Line")
  })

  it("is a VOLATILE definer past RLS with an empty search_path", () => {
    expect(functionOf("party").sql.split("\nAS ")[0]).toBe(
      "CREATE OR REPLACE FUNCTION public.party_mark_targets(p_id uuid, p_mark boolean, p_limit integer)\nRETURNS TABLE(object uuid, key uuid)\nLANGUAGE plpgsql VOLATILE SECURITY DEFINER\nSET search_path = ''\nSET row_security = off"
    )
  })

  it("grants EXECUTE to the command role only", () => {
    const signature = "public.party_mark_targets(uuid, boolean, integer)"
    expect(
      units
        .filter((u) => u.class === "grant" && u.sql.includes(signature))
        .map((u) => u.sql)
        .sort()
    ).toEqual([
      `GRANT EXECUTE ON FUNCTION ${signature} TO simetra_command;`,
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC;`,
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM simetra_anon;`,
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM simetra_user;`,
    ])
  })

  it("requires the rights functions and every table of the closure", () => {
    const required = (functionOf("party").requires ?? []).map((node) =>
      node.type === "unit" ? node.identity : `${node.schema}.${node.name}`
    )
    expect(required).toEqual([
      "function:public.org_member_member_scopes()",
      "function:simetra.command_action()",
      "function:simetra.command_root(text)",
      "function:simetra.rights_any(text,text)",
      "function:simetra.rights_my_members(uuid)",
      "function:simetra.rights_own(text,text)",
      "public.aline",
      "public.deal",
      "public.party",
    ])
  })
})
