import { expect, it } from "vitest"
import type { CatalogColumn, CatalogModel } from "simetra/model"
import {
  groupSummary,
  type GroupMove,
  type GroupRule,
  type GroupSummaryInput,
  type RuleFindings,
  type TablePart,
} from "simetra/schema"
import type { ObjectRights } from "../fingerprint"
import { ownSequences } from "../group-summary"

/**
 * Підсумок групи (спека промоції §8.1): рахується лише те, чого після переходу
 * справді немає. Поруч із кожним знятим — таке саме, що лишилось.
 */

const deferred = (from: string, use: "taken" | "unused") => ({
  from,
  to: `simetra_old_${from}`,
  type: "text",
  use,
  releases: {},
})
const MOVE: GroupMove = {
  tables: [
    {
      id: "o1",
      schema: "app",
      from: "goods",
      to: "good",
      primaryKey: { from: "goods_pkey", to: "good_pkey" },
      key: ["id"],
      kept: [
        { from: "id", to: "id" },
        { from: "title", to: "name" },
      ],
      deferred: [deferred("code", "taken"), deferred("legacy", "unused")],
      computed: [
        { column: "sku", type: "text", expression: "code" },
        { column: "day", type: "date", expression: "now()" },
      ],
      joins: [],
    },
    {
      id: "o2",
      schema: "app",
      from: "quiet",
      to: "silent",
      primaryKey: { from: "quiet_pkey", to: "silent_pkey" },
      key: ["id"],
      kept: [{ from: "id", to: "id" }],
      deferred: [],
      computed: [],
      joins: [],
    },
  ],
}
const NONE: RuleFindings = {
  lost: [],
  replaced: [],
  unclaimed: [],
  inactive: [],
  outsideKeys: [],
  silent: [],
  widened: [],
  judged: { notNull: [], identity: [], foreignKeys: [] },
}
const part = (
  table: string,
  kind: TablePart["kind"],
  column: string | null,
  name: string | null = null,
  value: string | null = null,
  sequence: TablePart["sequence"] = null
): TablePart => ({ schema: "app", table, kind, column, name, value, sequence })
const sequence = (column: string, shared = false, identity = false) =>
  part("goods", "sequence", column, null, null, {
    schema: "app",
    name: `${column}_seq`,
    shared,
    identity,
  })
const rule = (
  table: string,
  kind: "policy" | "replicaIdentity" | "index",
  name: string,
  unique?: boolean
) =>
  ({
    schema: "app",
    table,
    kind,
    name,
    toSchema: null,
    toTable: null,
    onPrimaryKey: null,
    facts: unique === undefined ? null : { unique },
  }) as GroupRule

/** `<вид> <назва>` → `<роль> <право>`. */
const rights = (of: Record<string, string[]>): ObjectRights => {
  const objects = Object.keys(of).map((key) => {
    const [kind, ident] = key.split(" ") as ["relation" | "column", string]
    const [schema, name] = ident.split(".")
    return {
      kind,
      ident,
      schema: schema!,
      name: name!,
      relation: kind === "column" ? `${schema}.${name}` : null,
    }
  })
  return {
    objects,
    rights: objects.flatMap(({ kind, ident }) =>
      of[`${kind} ${ident}`]!.map((r) => {
        const [grantee, privilege] = r.split(" ")
        return {
          kind,
          ident,
          grantee: grantee!,
          privilege: privilege!,
          grantable: false,
        }
      })
    ),
  }
}
const summary = (
  live: Partial<GroupSummaryInput["live"]>,
  desired: Partial<GroupSummaryInput["desired"]> = {},
  findings: Partial<RuleFindings> = {}
) => {
  const side = { rules: [], parts: [], rights: rights({}) }
  return groupSummary({
    move: MOVE,
    findings: { ...NONE, ...findings },
    live: { ...side, tables: [], sequences: [], ...live },
    desired: { ...side, tables: [], ...desired },
  })
}

it("counts the parts that the desired state does not have in the same place", () => {
  const { removed } = summary(
    {
      parts: [
        part("goods", "default", "title", null, "'x'::text"),
        part("goods", "default", "code", null, "'c'::text"),
        part("goods", "comment", null, null, "the table"),
        part("goods", "comment", "legacy", null, "stays with the column"),
        part("goods", "comment", "title", null, "stays"),
        part("goods", "comment", "code", null, "goes"),
        part("goods", "comment", null, "goods_pkey", "the key"),
        part("goods", "publication", null, "kept_pub"),
        part("goods", "publication", null, "old_pub"),
        sequence("code"),
        // Поза переліком власних: згоди просить її крок
        sequence("legacy"),
        part("other", "sequence", "id"),
      ],
      sequences: [{ schema: "app", name: "code_seq" }],
      rules: [
        rule("goods", "index", "i1", false),
        rule("goods", "index", "i2", false),
        // Унікальний індекс має свій присуд
        rule("goods", "index", "i3", true),
        rule("goods", "replicaIdentity", "f"),
        rule("quiet", "replicaIdentity", "f"),
      ],
    },
    {
      parts: [
        part("good", "default", "name", null, "'x'::text"),
        part(
          "good",
          "comment",
          "simetra_old_legacy",
          null,
          "stays with the column"
        ),
        part("good", "comment", "name", null, "stays"),
        part("good", "publication", null, "kept_pub"),
        // Та сама частина іншої таблиці
        part("silent", "publication", null, "old_pub"),
      ],
      rules: [rule("silent", "replicaIdentity", "f")],
    }
  )
  expect(removed).toEqual({
    indexes: 2,
    defaults: 1,
    comments: 3,
    publications: 1,
    replicaIdentities: 1,
    sequences: 1,
  })
})

it("does not count a default from a sequence that a rule already names", () => {
  const ref = (column: string) => ({
    kind: "sequenceDefault" as const,
    schema: "app",
    table: "goods",
    name: column,
    column,
  })
  const { removed } = summary(
    {
      parts: ["title", "code", "legacy", "id"].map((column) =>
        part("goods", "default", column, null, "nextval('s'::regclass)")
      ),
    },
    {},
    {
      lost: [{ ...ref("title"), definition: "", consequence: "notComputed" }],
      replaced: [ref("code")],
      unclaimed: [ref("legacy")],
    }
  )
  expect(removed.defaults).toBe(1)
})

it("names the deferred columns and the dates that only a default fills", () => {
  const column = (
    name: string,
    type: string,
    rest: Partial<CatalogColumn> = {}
  ): CatalogColumn => ({ name, type, notNull: false, ...rest })
  const table = {
    schema: "app",
    name: "good",
    columns: [
      column("created_at", "timestamp with time zone", { default: "now()" }),
      // Значення дає опис
      column("day", "date", { default: "now()" }),
      column("posted_at", "timestamp with time zone"),
      column("state", "text", { default: "'draft'::text" }),
    ],
  } as CatalogModel["tables"][number]
  const { deferred: aside, filled } = summary({}, { tables: [table] })
  expect(aside).toEqual([
    {
      schema: "app",
      table: "goods",
      column: "code",
      to: "simetra_old_code",
      use: "taken",
    },
    {
      schema: "app",
      table: "goods",
      column: "legacy",
      to: "simetra_old_legacy",
      use: "unused",
    },
  ])
  expect(filled).toEqual([
    { schema: "app", table: "goods", column: "created_at", default: "now()" },
  ])
})

it("counts the policies and grants that go", () => {
  const live = {
    rules: [rule("goods", "policy", "p1"), rule("goods", "policy", "p2")],
    rights: rights({
      "relation app.goods": ["=owner INSERT", "r SELECT", "r INSERT"],
      "column app.goods.title": ["r UPDATE", "viewer SELECT"],
      "column app.goods.code": ["viewer SELECT"],
      "relation app.other": ["r DELETE"],
    }),
  }
  const desired = rights({
    "relation app.good": ["r SELECT"],
    "column app.good.name": ["viewer SELECT"],
    "column app.good.simetra_old_code": [],
  })
  // INSERT таблиці, UPDATE `title` і SELECT `code`
  expect(summary(live, { rights: desired }).rights).toEqual([
    expect.objectContaining({
      schema: "app",
      table: "goods",
      policies: 2,
      grants: 3,
    }),
  ])
  expect(summary({}).rights).toEqual([])
})

/** Поруч завжди `kept`: її доступ лишився, тож її не названо. */
it.each<{
  name: string
  was: string[]
  column?: string[]
  now?: string[]
  nowColumn?: string[]
  access: unknown[]
}>([
  {
    name: "a role that only read",
    was: ["reader SELECT"],
    access: [{ role: "reader", read: true, write: [] }],
  },
  {
    name: "a role that read some columns",
    was: [],
    column: ["reader SELECT"],
    access: [{ role: "reader", read: true, write: [] }],
  },
  {
    name: "the actions a role loses, not those it keeps",
    was: ["w SELECT", "w INSERT", "w UPDATE", "w DELETE", "w TRUNCATE"],
    now: ["w INSERT"],
    nowColumn: ["w SELECT"],
    access: [
      { role: "w", read: false, write: ["UPDATE", "DELETE", "TRUNCATE"] },
    ],
  },
  {
    name: "PUBLIC by its name",
    was: ["public SELECT"],
    access: [{ role: "PUBLIC", read: true, write: [] }],
  },
  {
    name: "nobody when everyone has the right now",
    was: ["reader SELECT"],
    now: ["public SELECT"],
    access: [],
  },
  {
    name: "neither the owner nor the roles the kind describes",
    was: [
      "=owner INSERT",
      "simetra_user SELECT",
      "simetra_anon SELECT",
      "simetra_command INSERT",
      "simetra_files SELECT",
      "simetra_signal_consumer SELECT",
    ],
    access: [],
  },
])("names $name", ({ was, column, now, nowColumn, access }) => {
  const [table] = summary(
    {
      rules: [rule("goods", "policy", "p")],
      rights: rights({
        "relation app.goods": [...was, "kept SELECT", "kept UPDATE"],
        "column app.goods.title": column ?? [],
      }),
    },
    {
      rights: rights({
        "relation app.good": [...(now ?? []), "kept UPDATE"],
        "column app.good.name": [...(nowColumn ?? []), "kept SELECT"],
      }),
    }
  ).rights
  expect(table?.access).toEqual(access)
})

it("names the tables whose policies no longer hold for the owner", () => {
  const table = (name: string, rowLevelSecurity: string) =>
    ({
      schema: "app",
      name,
      rowLevelSecurity,
      columns: [],
    }) as unknown as CatalogModel["tables"][number]
  const unforced = (was: string, now: string) =>
    summary(
      { tables: [table("goods", was), table("quiet", "enabled")] },
      { tables: [table("good", now), table("silent", "enabled")] }
    ).unforced
  expect(unforced("forced", "enabled")).toEqual([
    { schema: "app", table: "goods", to: "good" },
  ])
  expect(unforced("enabled", "enabled")).toEqual([])
  expect(unforced("forced", "forced")).toEqual([])
})

it("owns a sequence that the platform applied and nobody else uses", () => {
  const unit = (name: string) => ({
    class: "sequence" as const,
    identity: `sequence:app.${name}`,
    schema: "app",
    name,
    sql: "",
  })
  const applied: CatalogModel = {
    tables: [],
    enumTypes: [],
    units: [unit("code_seq"), unit("shared_seq")],
  }
  expect(
    ownSequences(
      [
        sequence("code"),
        sequence("shared", true),
        // Створена руками після застосування
        sequence("alien"),
        // Послідовність identity — частина колонки, а її звірив дрейф таблиці
        sequence("no", false, true),
        part("goods", "default", "code"),
      ],
      applied
    )
  ).toEqual([
    { schema: "app", name: "code_seq" },
    { schema: "app", name: "no_seq" },
  ])
})
