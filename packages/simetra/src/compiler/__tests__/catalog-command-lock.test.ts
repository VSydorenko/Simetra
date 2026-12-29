import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, type CompiledModel } from "simetra/compiler"
import type { LockAction } from "simetra/model"
import { hasEmptySearchPath } from "../sql/closed-forms"
import { pinnedSettingsClause } from "../sql/head-settings"
import { executeGrants } from "../sql/execute-grants"
import { sha256HexSync } from "../sha256"
import { publicReadPublishedLayer } from "../../../test/db/public-read-published.support"
import {
  personalVariants,
  VARIANTS,
  VARIANTS_FILE,
} from "./fixtures/personal-variants"
import { postingK3Layer } from "./fixtures/posting-k3"
import { uuid } from "./helpers"
import {
  EVERYONE_ID,
  ROLE_FILE,
  TICKET_FILE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  grant,
  policyDomain,
  role,
  ticketParentHandler,
  ticketTree,
  withSql,
  writeRoles,
} from "./fixtures/rights"
import { bodyShape, loadShapeParsers, nodes } from "./fixtures/sql-shape"

/**
 * `<t>_lock` (ADR-0204): порядок кроків кожної гілки й спільне з `save` правило
 * полів — з тексту функції. Чого з тексту не видно (RLS, замки, відмови), судить
 * `command-lock.db.test.ts`.
 */

const ARGS = "(text,uuid,int8,jsonb,text[])"
let model: CompiledModel
/** Умовно публічні довідники: `publish` і `unpublish`. */
let published: CompiledModel
/** Обробник таблиці присвоює батька `Ticket`: замок ієрархії — завжди. */
let assigned: CompiledModel

beforeAll(async () => {
  await loadShapeParsers()
  const compiled = async (files: Parameters<typeof compileRights>[0]) => {
    const result = await compileRights(files)
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return result.model!
  }
  model = await compiled(
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      ticketTree(),
      postingK3Layer(),
      {
        [VARIANTS_FILE]: personalVariants(),
        [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
          grants: [
            grant(
              [VARIANTS],
              ["read", "create", "update", "markDeletion"],
              "own"
            ),
          ],
        }),
      }
    )
  )
  published = await compiled(
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      publicReadPublishedLayer()
    )
  )
  const handler = ticketParentHandler()
  assigned = await compiled(
    withSql(
      policyDomain(writeRoles(), commandCoreLayer(), handler.layer, {
        [TICKET_FILE]: {
          publicRead: { role: "authenticated", published: true },
        },
        [ROLE_FILE("TicketPublisher")]: role(
          uuid(6990),
          "TicketPublisher",
          { scopeKind: "org" },
          {
            grants: [
              grant(
                [{ kind: "Catalog", name: "Ticket" }],
                ["read", "publish", "unpublish"],
                "any"
              ),
            ],
          }
        ),
      }),
      handler
    )
  )
}, 60_000)

const unitOf = (from: CompiledModel, fn: string) => {
  const found = from.sqlUnits.find(
    (u) => u.identity === `function:public.${fn}`
  )
  expect(found, fn).toBeDefined()
  return found!
}
const lockSql = (table: string, from = model) =>
  unitOf(from, `${table}_lock${ARGS}`).sql
const functionsOf = (from = model) =>
  from.sqlUnits.filter(
    (u) => u.class === "function" && u.identity.endsWith(ARGS)
  )

/** Гілки функції за назвою операції; `else` — решта. */
function branchesOf(sql: string): Map<string, string> {
  const parts = sql.split(/^ {2}(?:IF|ELSIF) \$1 = '(\w+)' THEN$/m)
  const branches = new Map<string, string>([["before", parts[0]!]])
  for (let i = 1; i < parts.length; i += 2)
    branches.set(parts[i]!, parts[i + 1]!)
  const last = [...branches.keys()].at(-1)!
  const [branch, rest] = branches.get(last)!.split(/^ {2}ELSE$/m)
  return branches.set(last, branch!).set("else", rest!)
}

/** Кроки в порядку тексту: відмови за причиною, замки, рядок. */
const stepsOf = (text: string) =>
  [
    ...text.matchAll(
      /DETAIL = '([^']+)'|pg_advisory_xact_lock\(\d+, 'public\.(\w+)'|FOR (NO KEY UPDATE|UPDATE)/g
    ),
  ].map(([, detail, hierarchy, strength]) =>
    detail !== undefined
      ? detail
      : hierarchy !== undefined
        ? `advisory ${hierarchy}`
        : `row ${strength}`
  )
const branch = (table: string, operation: string, from = model) =>
  stepsOf(branchesOf(lockSql(table, from)).get(operation)!)

const FIELDS_INPUT = Array.from({ length: 5 }, () => "p_expected_values")
const UPDATE_INPUT = ["p_expected_version", "p_keys", ...FIELDS_INPUT]
const TRANSITION_INPUT = ["p_expected_version", "p_expected_values"]
const RIGHT_AND_VERSION = ["no-right", "version", "no-right"]
const JUDGED = ["row NO KEY UPDATE", ...RIGHT_AND_VERSION]

describe("<t>_lock: the shell", () => {
  it("one function for every object with a command kernel, and no other lock", () => {
    const names = functionsOf().map((u) => u.name)
    expect(names.sort()).toEqual(
      model.catalogCommands.map((c) => `${c.table.name}_lock`).sort()
    )
    expect(
      model.sqlUnits.filter(
        (u) => u.class === "function" && /_lock$/.test(u.name)
      )
    ).toHaveLength(names.length)
  })

  it("runs as the caller under the pinned settings; only the command role executes it", () => {
    const grants = model.sqlUnits
      .filter((u) => u.class === "grant")
      .map((u) => u.sql.trim())
    for (const unit of functionsOf()) {
      expect(unit.sql, unit.name).toContain("SECURITY INVOKER")
      expect(hasEmptySearchPath(unit.tree as never), unit.name).toBe(true)
      expect(unit.sql, unit.name).toContain(pinnedSettingsClause())
      const own = grants.filter((g) => g.includes(`.${unit.name}(`))
      expect(own.sort(), unit.name).toEqual(
        executeGrants(
          `public.${unit.name}(text, uuid, bigint, jsonb, text[])`,
          ["command"]
        )
          .map((g) => g.trim())
          .sort()
      )
    }
  })

  it("writes nothing and builds no SQL at run time", () => {
    for (const unit of functionsOf()) {
      const shape = bodyShape(unit.sql)
      expect(shape.length).toBeGreaterThan(0)
      expect(shape.some((s) => s.type === "dynexecute")).toBe(false)
      const trees = shape.flatMap((s) => s.expressions.map((e) => e.tree))
      for (const dml of ["InsertStmt", "UpdateStmt", "DeleteStmt"])
        expect(nodes(trees, dml), unit.name).toEqual([])
    }
  })

  it("has a branch for exactly the operations of the object, each with its own literal action", () => {
    const seen = new Set<string>()
    const catalogs = new Map(
      [model, published].map((from) => [from, buildRuntimeCatalog(from)])
    )
    const contracts = [model, published].flatMap((from) =>
      from.catalogCommands.map((contract) => ({ from, ...contract }))
    )
    for (const { from, table, actions, posting, kindLabel } of contracts) {
      const branches = branchesOf(lockSql(table.name, from))
      const rights: Partial<Record<LockAction, string>> = {
        update: actions.update,
        markDeletion: actions.markDeletion,
        publish: actions.publish,
        unpublish: actions.unpublish,
        // Ядро `post` має лише документ із рухами.
        post: posting === undefined ? undefined : "post",
      }
      const operations = (Object.keys(rights) as LockAction[]).filter(
        (o) => rights[o] !== undefined
      )
      expect(
        catalogs.get(from)!.objects.find((o) => o.table.name === table.name)!
          .lockActions,
        table.name
      ).toEqual(operations)
      expect([...branches.keys()], table.name).toEqual([
        "before",
        ...operations,
        "else",
      ])
      for (const operation of operations) {
        seen.add(operation)
        const text = branches.get(operation)!
        expect(
          [
            ...text.matchAll(/command_action\(\)\) IS DISTINCT FROM '(\w+)'/g),
          ].map((m) => m[1])
        ).toEqual([rights[operation]])
        expect(text).toContain(
          `command_root('${kindLabel}')) IS DISTINCT FROM $2`
        )
      }
      expect(stepsOf(branches.get("else")!)).toEqual(["p_action"])
    }
    expect([...seen].sort()).toEqual([
      "markDeletion",
      "post",
      "publish",
      "unpublish",
      "update",
    ])
  })
})

describe("<t>_lock: the order of a branch", () => {
  // Порядок: вхід → контекст → замки ієрархій → рядок → версія → право → поля.
  it.each<[string, string, string, string[], (() => CompiledModel)?]>([
    [
      "an update of a tree",
      "ticket",
      "update",
      [...UPDATE_INPUT, "phase", "advisory ticket", ...JUDGED, "fields"],
    ],
    [
      "an update of a flat catalog",
      "region",
      "update",
      [...UPDATE_INPUT, "phase", ...JUDGED, "fields"],
    ],
    // Рядок може бути ціллю поширення: версії не вимагають.
    [
      "a mark that can be a target",
      "ticket",
      "markDeletion",
      ["p_expected_values", "phase", "advisory ticket", ...JUDGED],
    ],
    [
      "a mark of a flat catalog",
      "region",
      "markDeletion",
      [...TRANSITION_INPUT, "phase", ...JUDGED],
    ],
    [
      "a mark of a document",
      "task_report",
      "markDeletion",
      [...TRANSITION_INPUT, "phase", ...JUDGED],
    ],
    [
      "publish",
      "notice",
      "publish",
      [...TRANSITION_INPUT, "phase", ...JUDGED],
      () => published,
    ],
    [
      "unpublish",
      "notice",
      "unpublish",
      [...TRANSITION_INPUT, "phase", ...JUDGED],
      () => published,
    ],
    // Одразу сила ядра `post`; стан рядка судить воно, а не замок.
    [
      "a post",
      "task_report",
      "post",
      [...TRANSITION_INPUT, "phase", "row UPDATE", ...RIGHT_AND_VERSION],
    ],
  ])("%s", (_, table, operation, steps, from = () => model) => {
    expect(branch(table, operation, from())).toEqual(steps)
  })

  it("the hierarchy lock of an update waits for a parent in the input, unless a handler assigns it", () => {
    const named = "IF 'parent_id' = ANY ($5) THEN\n"
    const update = (from: CompiledModel) =>
      branchesOf(lockSql("ticket", from)).get("update")!
    expect(update(model)).toContain(named)
    expect(update(assigned)).not.toContain(named)
    expect(branch("ticket", "update", assigned)).toEqual(
      branch("ticket", "update")
    )
    // Перехід входу не має, тож замок бере лише через обробник.
    for (const transition of ["publish", "unpublish"])
      expect(branch("ticket", transition, assigned)).toEqual([
        ...TRANSITION_INPUT,
        "phase",
        "advisory ticket",
        ...JUDGED,
      ])
  })

  it("an object closed to agents refuses first, before the input", () => {
    const closed = model.catalogCommands.flatMap(({ table }) => {
      const before = stepsOf(branchesOf(lockSql(table.name)).get("before")!)
      if (before.length === 0) return []
      expect(before, table.name).toEqual(["no-right"])
      return [table.name]
    })
    expect(closed).toEqual(["personal_variants"])
  })
})

describe("the post branch and the post kernel", () => {
  const kernel = () => unitOf(model, "task_report_post(uuid,int8)").sql

  // Літерал не залежить від гілки: проведення без замка наперед лишилось тим
  // самим, байт у байт. Його змінює лише нова форма самого ядра проведення.
  it("the kernel is the text it was before the branch", () => {
    expect(sha256HexSync(kernel())).toBe(
      "672c688524987a95c1e01058eb0116dc1681b338f0b2edd89c794b3af0e30c40"
    )
  })

  it("every step of the branch is a step of the kernel, in its order", () => {
    const lines = (sql: string) => sql.split("\n").map((l) => l.trim())
    const branchLines = lines(
      branchesOf(lockSql("task_report"))
        .get("post")!
        // Поля бази приймає лише замок: у ядра такого параметра немає.
        .replace(/ {4}IF \$4 IS NOT NULL THEN\n.*\n {4}END IF;\n/, "")
        .replaceAll("$2", "$1")
        .replaceAll("$3", "$2")
    ).filter((l) => l !== "")
    expect(branchLines.length).toBeGreaterThan(10)
    let from = 0
    const own = lines(kernel())
    for (const line of branchLines) {
      const at = own.indexOf(line, from)
      expect(at, line).toBeGreaterThanOrEqual(from)
      from = at + 1
    }
    expect(branchLines.join("\n")).not.toMatch(/document\./)
  })
})

describe("the fields rule", () => {
  /** Блоки `IF <база> IS NOT NULL THEN … END IF;` з однаковим відступом. */
  const blocks = (sql: string, values: string) => {
    const lines = sql.split("\n")
    return lines.flatMap((line, start) => {
      if (line.trim() !== `IF ${values} IS NOT NULL THEN`) return []
      const indent = line.slice(0, line.indexOf("IF"))
      const end = lines.indexOf(`${indent}END IF;`, start)
      return [
        lines
          .slice(start, end + 1)
          .map((l) => l.slice(indent.length))
          .join("\n"),
      ]
    })
  }

  // Два ядра судять ті самі поля: `save` без коду застосунку, замок — з ним.
  it("is the same fragment in the save and in the lock", () => {
    for (const { table, key } of model.catalogCommands) {
      const save = blocks(
        unitOf(model, `${table.name}_save(jsonb,int8,jsonb)`).sql,
        "$3"
      )
      const [input, check] = blocks(
        branchesOf(lockSql(table.name)).get("update")!,
        "$4"
      )
      // Третій блок `save` — відповідь із версією «до».
      expect(save, table.name).toHaveLength(3)
      expect(
        input!
          .replace("$3 IS NOT NULL OR", "$2 IS NULL OR")
          .replace("'tabular' = ANY ($5)", "$1 ? 'tabular'")
          .replace(
            `ARRAY(SELECT DISTINCT k.k FROM unnest($5) AS k(k) WHERE k.k IS DISTINCT FROM '${key}'`,
            `ARRAY(SELECT k.k FROM jsonb_object_keys($1) AS k(k) WHERE k.k <> '${key}'`
          )
          .replaceAll("$4", "$3"),
        table.name
      ).toBe(save[0])
      expect(check!.replaceAll("$4", "$3"), table.name).toBe(save[1])
    }
  })
})
