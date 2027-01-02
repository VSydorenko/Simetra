import { describe, expect, it } from "vitest"
import type { PromotionRecord } from "simetra/compiler"
import { PLATFORM_VERSION } from "simetra/model"
import {
  FINGERPRINT_SECTIONS,
  FINGERPRINT_VERSION,
  PLAN_FORMAT,
  parsePlan,
  planArtifactSchema,
  planFileName,
  serializePlan,
  stampPlan,
  verifyPlanHash,
  type CatalogFingerprint,
  type FingerprintSection,
  type PlanArtifact,
  type PlanDraft,
  type PlanStep,
} from "simetra/schema"

const fingerprint = (digit: string): CatalogFingerprint => ({
  version: FINGERPRINT_VERSION,
  sections: Object.fromEntries(
    FINGERPRINT_SECTIONS.map((s) => [s, digit.repeat(64)])
  ) as Record<FingerprintSection, string>,
})

/** Факти сервера, які план прочитав з цілі. */
const SERVER = {
  major: 17,
  encoding: "UTF8",
  collate: "C.UTF-8",
  ctype: "C.UTF-8",
  localeProvider: "c",
  locale: null,
  collationVersion: null,
}

const draft = (): PlanDraft => ({
  format: PLAN_FORMAT,
  platformVersion: PLATFORM_VERSION,
  engine: { name: "pg-delta", version: "1.0.0-alpha.60" },
  fingerprintVersion: FINGERPRINT_VERSION,
  fromHash: null,
  toHash: "f".repeat(64),
  scope: { schemas: ["app", "simetra"] },
  targetFingerprint: fingerprint("a"),
  desiredFingerprint: fingerprint("b"),
  steps: [
    {
      id: "s1",
      origin: "engine",
      sql: "ALTER TABLE app.t DROP COLUMN c",
      verb: "alter",
      class: "destructive",
      lockClass: "accessExclusive",
      transactionality: "transactional",
      newSegmentBefore: false,
      lockedTables: [{ schema: "app", name: "t" }],
      produces: [],
      consumes: ["table:app.t"],
      destroys: ["column:app.t.c"],
      produced: [],
      destroyed: [{ kind: "column", schema: "app", table: "t", name: "c" }],
      consumed: [{ kind: "table", schema: "app", name: "t" }],
      dataLoss: true,
      rewriteRisk: false,
      guards: [],
    },
  ],
  requiredPermissions: ["s1"],
  permissionItems: [],
  drift: null,
  role: "simetra_owner",
  server: SERVER,
  ledgerHead: null,
  locks: [{ schema: "app", name: "t", mode: "accessExclusive" }],
  implicitLocks: [
    {
      schema: "storage",
      name: "objects",
      mode: "shareRowExclusive",
      step: "s1",
    },
  ],
  foreignKeys: { subjects: [], live: [] },
  preamble: [{ name: "search_path", value: "pg_catalog" }],
  revalidationSearchPath: '"$user", public',
  plpgsqlCheck: "transient",
  platformFunctions: [],
  desiredInvalid: [],
  promotion: null,
  group: null,
  groupRows: null,
  groupRules: null,
  hostCompatibility: { status: "not-judged", reason: "fresh" },
  resultCatalog: { tables: [], enumTypes: [], units: [] },
})

const RECORD: PromotionRecord = {
  format: 2,
  base: "0".repeat(64),
  result: "1".repeat(64),
  objectId: "00000000-0000-4000-8000-000000000001",
  kind: "Catalog",
  tables: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      schema: "app",
      from: "parties",
      to: "party",
    },
  ],
  columns: [],
  typeChanges: [],
  dataSteps: [],
  retired: [],
  relaxed: [],
  tightened: [],
  rowLevelSecurity: [],
  deleteSemantics: [],
  conversions: [],
  movedUnits: [],
  rewrittenUnits: [],
  contractChanges: [],
}

const PROMOTION = (): NonNullable<PlanArtifact["promotion"]> => ({
  recordHash: "d".repeat(64),
  record: RECORD,
  preservation: [
    {
      before: { schema: "app", table: "parties" },
      after: { schema: "app", table: "party" },
      key: { before: "id", after: "id" },
      columns: [
        { before: "name", after: "description" },
        { before: "code", after: "code", typeChangeStep: "s4" },
      ],
    },
  ],
  columns: [
    {
      table: { schema: "app", name: "party" },
      from: "name",
      to: "description",
    },
  ],
  canonicalNames: [
    {
      kind: "constraint",
      table: { schema: "app", name: "party" },
      from: "parties_pkey",
      to: "party_pkey",
    },
  ],
  conversions: [{ step: "s1", class: "removed" }],
  data: [],
})

const withPromotion = (): PlanDraft => ({
  ...draft(),
  promotion: PROMOTION(),
  requiredPermissions: ["access:app.party", "s1"],
  permissionItems: [
    { token: "access:app.party", summary: ["simetra_anon: select"] },
  ],
})

const DRIFT = {
  reason: "drift",
  sections: ["owner"],
  paths: ["tables.app.t.columns.c"],
} as const satisfies PlanArtifact["drift"]

const withDrift = (): PlanDraft => ({
  ...draft(),
  drift: { ...DRIFT, sections: [...DRIFT.sections], paths: [...DRIFT.paths] },
  requiredPermissions: ["drift", "s1"],
})

const GROUP = (): NonNullable<PlanArtifact["group"]> => ({
  tables: [
    {
      id: "t1",
      schema: "app",
      from: "goods",
      to: "good",
      primaryKey: { from: "goods_pkey", to: null },
      key: ["id"],
      kept: [{ from: "id", to: "id" }],
      deferred: [
        {
          from: "n",
          to: "simetra_old_n",
          type: "integer",
          collation: { schema: "pg_catalog", name: "C" },
          use: "read",
          releases: {
            expression: "a + 1",
            identity: {
              generation: "always",
              sequence: "goods_n_seq",
              start: "1",
              increment: "1",
              min: "1",
              max: "9",
              cache: "1",
              cycle: false,
            },
            default: "1",
            domain: "app.d",
            notNull: true,
          },
        },
      ],
      computed: [
        {
          column: "a",
          type: "text",
          expression: "n::text",
          overRows: true,
          own: { type: "integer", compare: "value" },
        },
      ],
      joins: [
        {
          alias: "p",
          schema: "app",
          table: "parents",
          on: [{ column: "id", expression: "goods.id" }],
          readers: ["a"],
        },
      ],
      ownerScope: {
        column: "org_id",
        type: "uuid",
        parent: "parent_id",
        owner: { schema: "app", table: "o", key: "id", column: "org_id" },
      },
    },
  ],
})

/** Перелік і підсумок, де є кожне поле кожного варіанта. */
const RULE = { schema: "app", table: "goods", name: "k" } as const
const GROUP_RULES: NonNullable<PlanArtifact["groupRules"]> = {
  lost: [
    {
      ...RULE,
      kind: "domain",
      column: "code",
      domain: "app.word",
      definition: "CHECK (VALUE <> '')",
      consequence: "ruleGone",
    },
    {
      ...RULE,
      kind: "foreignKey",
      definition: "FOREIGN KEY (a) REFERENCES app.b(id) ON DELETE CASCADE",
      consequence: "actionChanged",
      link: { columns: ["a"], to: { schema: "app", table: "b" } },
      changes: [{ on: "delete", was: "c", now: "a" }],
    },
    {
      ...RULE,
      kind: "foreignKey",
      definition: "FOREIGN KEY (a) REFERENCES app.b(id)",
      consequence: "linkLost",
      link: { columns: ["a"], to: { schema: "app", table: "b" } },
    },
    {
      ...RULE,
      kind: "trigger",
      definition: "CREATE TRIGGER k",
      consequence: "reactionLost",
      reaction: "app.touch",
    },
    ...[
      {
        form: "unique",
        column: "code",
        ignoreCase: true,
        stricter: true,
      } as const,
      { form: "scope", column: "code" } as const,
      { form: "none" } as const,
      {
        form: "none" as const,
        over: ["code", "lot"],
        cause: { reason: "otherType" as const, column: "lot" },
      },
      {
        form: "none" as const,
        over: ["code", "lot"],
        cause: { reason: "nullsNotDistinct" as const },
      },
    ].map((exit) => ({
      ...RULE,
      kind: "unique" as const,
      definition: "UNIQUE (code)",
      consequence: "valuesMayRepeat" as const,
      exit,
    })),
  ],
  summary: {
    replaced: [
      { ...RULE, kind: "trigger", narrowed: ["a"] },
      { ...RULE, kind: "notNull", column: "k", by: "lineNumber" },
    ],
    unclaimed: [{ ...RULE, kind: "check" }],
    inactive: [{ ...RULE, kind: "unique" }],
    outsideKeys: [
      {
        ...RULE,
        kind: "foreignKey",
        toSchema: "app",
        toTable: "goods",
        onDelete: "c",
        onUpdate: "a",
      },
    ],
    widened: [
      { schema: "app", table: "goods", column: "a", was: "b", now: "c" },
    ],
    removed: {
      indexes: 1,
      defaults: 2,
      comments: 3,
      publications: 4,
      replicaIdentities: 5,
      sequences: 6,
    },
    deferred: [
      { schema: "app", table: "goods", column: "a", to: "b", use: "unused" },
    ],
    filled: [{ schema: "app", table: "goods", column: "a", default: "now()" }],
    rights: [
      {
        schema: "app",
        table: "goods",
        policies: 1,
        grants: 2,
        access: [{ role: "reader", read: true, write: ["INSERT"] }],
      },
    ],
    unforced: [{ schema: "app", table: "goods", to: "good" }],
  },
}

/**
 * Інше значення кожного поля артефакту, якого хеш змісту не бере. Повноту
 * тримає тип: нове поле без рядка тут не збереться.
 */
const GROUP_ROWS: NonNullable<PlanArtifact["groupRows"]> = {
  checks: [
    {
      kind: "violation",
      table: { schema: "app", name: "goods" },
      columns: ["period"],
      rule: "good_period_truncated",
      period: { periodicity: "Month", timezone: "UTC" },
      length: 9,
      data: "write",
      sql: "SELECT 1",
      rest: null,
    },
  ],
  info: [
    {
      kind: "renumbered",
      table: { schema: "app", name: "good_rows" },
      columns: ["line_number"],
      owner: "Document Good",
      sql: "SELECT 1",
      rest: "SELECT 1",
    },
  ],
  byRow: ["DO 'BEGIN END'"],
}

const OUTSIDE_CONTENT: Omit<PlanDraft, "group" | "steps"> = {
  format: 1 as unknown as PlanDraft["format"],
  platformVersion: "0.0.0-other",
  engine: { name: "pg-delta", version: "0.0.0-other" },
  fingerprintVersion: FINGERPRINT_VERSION + 1,
  fromHash: "1".repeat(64),
  toHash: "2".repeat(64),
  scope: { schemas: ["other"] },
  targetFingerprint: fingerprint("c"),
  desiredFingerprint: fingerprint("d"),
  requiredPermissions: [],
  permissionItems: [{ token: "access:app.t", summary: ["select"] }],
  drift: { ...DRIFT, sections: [...DRIFT.sections], paths: [...DRIFT.paths] },
  role: "other_owner",
  server: { ...SERVER, major: 18 },
  ledgerHead: "00000000-0000-4000-8000-000000000009",
  locks: [],
  implicitLocks: [],
  foreignKeys: { subjects: [{ schema: "app", name: "t" }], live: [] },
  preamble: [],
  revalidationSearchPath: "app",
  plpgsqlCheck: "installed",
  platformFunctions: ["simetra.f()"],
  desiredInvalid: ["index app.i"],
  promotion: PROMOTION(),
  groupRows: GROUP_ROWS,
  // Той самий перелік, інший підсумок: його кількості — факти середовища
  groupRules: {
    ...GROUP_RULES,
    summary: {
      ...GROUP_RULES.summary,
      removed: { ...GROUP_RULES.summary.removed, comments: 0 },
      rights: [],
    },
  },
  hostCompatibility: { status: "compatible" },
  resultCatalog: {
    tables: [],
    enumTypes: [{ schema: "app", name: "mood", values: ["ok"] }],
    units: [],
  },
}

/** Так само для полів кроку. */
const OUTSIDE_STEP: Required<Omit<PlanStep, "origin" | "sql">> = {
  id: "s9",
  verb: "create",
  class: "tableRewrite",
  lockClass: "share",
  transactionality: "nonTransactional",
  newSegmentBefore: true,
  lockedTables: [],
  produces: ["table:app.x"],
  consumes: [],
  destroys: [],
  produced: [{ kind: "table", schema: "app", name: "x" }],
  destroyed: [],
  consumed: [],
  dataLoss: false,
  rewriteRisk: true,
  guards: ["SELECT 1"],
  data: "write",
  triggers: [{ name: "live", enabled: "O" }],
  backfill: {
    table: { schema: "app", name: "t" },
    column: "c",
    rowsAtPlan: 7,
    permission: false,
    default: "0",
    triggers: [],
  },
  notNull: [],
  folders: [],
  registers: [],
}

describe("plan artifact", () => {
  it("hashes the same content to the same planHash", async () => {
    const a = await stampPlan(draft())
    const b = await stampPlan(draft())
    expect(a.planHash).toMatch(/^[0-9a-f]{64}$/)
    expect(b.planHash).toBe(a.planHash)
    expect(await verifyPlanHash(a)).toBe(true)
  })

  it("covers the steps with the hash", async () => {
    const stamped = await stampPlan(draft())
    const changed = draft()
    changed.steps[0]!.sql = "ALTER TABLE app.t DROP COLUMN d"
    expect((await stampPlan(changed)).planHash).not.toBe(stamped.planHash)
    const tampered: PlanArtifact = { ...stamped, steps: changed.steps }
    expect(await verifyPlanHash(tampered)).toBe(false)
  })

  it("covers lockedTables with the hash", async () => {
    const stamped = await stampPlan(draft())
    const changed = draft()
    changed.steps[0]!.lockedTables = []
    expect((await stampPlan(changed)).planHash).not.toBe(stamped.planHash)
  })

  it("covers the drift with the hash", async () => {
    const clean = await stampPlan(draft())
    const drifted = await stampPlan(withDrift())
    expect(drifted.planHash).not.toBe(clean.planHash)
    const other = withDrift()
    other.drift = { ...DRIFT, sections: ["relations"], paths: [] }
    expect((await stampPlan(other)).planHash).not.toBe(drifted.planHash)
    const swapped: PlanArtifact = { ...drifted, drift: null }
    expect(await verifyPlanHash(swapped)).toBe(false)
  })

  it("round-trips a plan with drift", async () => {
    const text = serializePlan(await stampPlan(withDrift()))
    const parsed = parsePlan(text)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact.drift).toEqual(DRIFT)
    expect(serializePlan(parsed.artifact)).toBe(text)
    expect(await verifyPlanHash(parsed.artifact)).toBe(true)
  })

  it("rejects a drift section of unknown shape", async () => {
    const artifact = await stampPlan(withDrift())
    const variants: unknown[] = [
      { ...DRIFT, note: "x" },
      { ...DRIFT, reason: "unknown" },
      { ...DRIFT, sections: ["nowhere"] },
      { reason: "drift", sections: [] },
    ]
    for (const drift of variants)
      expect(
        parsePlan(serializePlan({ ...artifact, drift } as PlanArtifact)).ok
      ).toBe(false)
    const missing: Record<string, unknown> = { ...artifact }
    delete missing.drift
    expect(parsePlan(JSON.stringify(missing)).ok).toBe(false)
  })

  it("covers the host compatibility report with the hash and parses each form", async () => {
    const fresh = await stampPlan(draft())
    const forms: PlanArtifact["hostCompatibility"][] = [
      { status: "compatible" },
      { status: "incompatible", section: "objects", id: "o1" },
      // Розділ без записів — без `id`: файл і хеш не мають ключа взагалі
      { status: "incompatible", section: "platformVersion" },
      { status: "not-judged", reason: "catalog-not-recorded" },
    ]
    for (const hostCompatibility of forms) {
      const stamped = await stampPlan({ ...draft(), hostCompatibility })
      expect(stamped.planHash).not.toBe(fresh.planHash)
      const parsed = parsePlan(serializePlan(stamped))
      if (!parsed.ok) throw new Error(parsed.message)
      expect(parsed.artifact.hostCompatibility).toEqual(hostCompatibility)
      expect(await verifyPlanHash(parsed.artifact)).toBe(true)
    }
    const swapped: PlanArtifact = {
      ...fresh,
      hostCompatibility: { status: "compatible" },
    }
    expect(await verifyPlanHash(swapped)).toBe(false)
  })

  it("rejects a host compatibility report of unknown shape", async () => {
    const artifact = await stampPlan(draft())
    const variants: unknown[] = [
      { status: "unknown" },
      { status: "compatible", section: "objects" },
      { status: "incompatible" },
      { status: "incompatible", section: "nowhere" },
      { status: "not-judged" },
      { status: "not-judged", reason: "other" },
    ]
    for (const hostCompatibility of variants)
      expect(
        parsePlan(JSON.stringify({ ...artifact, hostCompatibility })).ok
      ).toBe(false)
    const missing: Record<string, unknown> = { ...artifact }
    delete missing.hostCompatibility
    expect(parsePlan(JSON.stringify(missing)).ok).toBe(false)
  })

  it("round-trips the file byte for byte", async () => {
    const text = serializePlan(await stampPlan(draft()))
    expect(text.endsWith("}\n")).toBe(true)
    expect(text.split("\n")[1]).toMatch(/^ {2}"[a-zA-Z]+": /)
    const parsed = parsePlan(text)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(serializePlan(parsed.artifact)).toBe(text)
    expect(await verifyPlanHash(parsed.artifact)).toBe(true)
  })

  it("writes keys in canonical order", async () => {
    const text = serializePlan(await stampPlan(draft()))
    const top = [...text.matchAll(/^ {2}"([^"]+)":/gm)].map((m) => m[1])
    expect(top).toEqual([...top].sort())
  })

  it("rejects an unknown top-level key", async () => {
    const artifact = await stampPlan(draft())
    const parsed = parsePlan(
      serializePlan({ ...artifact, extra: 1 } as PlanArtifact)
    )
    expect(parsed.ok).toBe(false)
  })

  it("rejects an unknown key in a step", async () => {
    const artifact = await stampPlan(draft())
    const text = serializePlan(artifact).replace(
      '"class": "destructive"',
      '"class": "destructive",\n      "note": "x"'
    )
    // Відмова від схеми, а не від синтаксису
    expect(() => JSON.parse(text) as unknown).not.toThrow()
    expect(parsePlan(text).ok).toBe(false)
  })

  it("covers the role, the locks and the preamble with the hash", async () => {
    const stamped = await stampPlan(draft())
    const relocked = draft()
    relocked.locks[0]!.mode = "shareRowExclusive"
    expect((await stampPlan(relocked)).planHash).not.toBe(stamped.planHash)
    const implicit = draft()
    implicit.implicitLocks[0]!.step = "s2"
    expect((await stampPlan(implicit)).planHash).not.toBe(stamped.planHash)
    expect((await stampPlan({ ...draft(), role: "other" })).planHash).not.toBe(
      stamped.planHash
    )
    const bare = draft()
    bare.preamble = []
    expect((await stampPlan(bare)).planHash).not.toBe(stamped.planHash)
  })

  it("is strict about the role, the locks and the preamble", async () => {
    const artifact = await stampPlan(draft())
    const variants: unknown[] = [
      { ...artifact, locks: [{ schema: "app", name: "t" }] },
      {
        ...artifact,
        locks: [{ schema: "app", name: "t", mode: "rowExclusive" }],
      },
      {
        ...artifact,
        locks: [
          { schema: "app", name: "t", mode: "accessExclusive", note: "x" },
        ],
      },
      {
        ...artifact,
        preamble: [{ name: "search_path", value: "pg_catalog", note: "x" }],
      },
      // Неявний замок без кроку
      {
        ...artifact,
        implicitLocks: [
          { schema: "storage", name: "objects", mode: "shareRowExclusive" },
        ],
      },
      { ...artifact, role: 1 },
    ]
    for (const variant of variants)
      expect(parsePlan(JSON.stringify(variant)).ok).toBe(false)
    for (const field of ["role", "locks", "implicitLocks", "preamble"]) {
      const missing: Record<string, unknown> = { ...artifact }
      delete missing[field]
      expect(parsePlan(JSON.stringify(missing)).ok).toBe(false)
    }
  })

  it.each([
    { name: "role", value: "simetra_owner" },
    { name: "search_path", value: "app, public" },
    { name: "check_function_bodies", value: "on" },
    { name: "toString", value: "x" },
  ])(
    "rejects a preamble setting off the allowed list ($name = $value)",
    async (setting) => {
      const artifact = await stampPlan({ ...draft(), preamble: [setting] })
      expect(parsePlan(serializePlan(artifact)).ok).toBe(false)
    }
  )

  it("accepts every allowed preamble setting", async () => {
    const artifact = await stampPlan({
      ...draft(),
      preamble: [
        { name: "search_path", value: "pg_catalog" },
        { name: "check_function_bodies", value: "off" },
      ],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error("plan must parse")
    expect(parsed.artifact).toEqual(artifact)
  })

  it("reports a plan of another format as unsupported, not as malformed", async () => {
    const artifact = await stampPlan(draft())
    // Форма першого формату: без нових полів і з іншим `format`
    const old: Record<string, unknown> = { ...artifact, format: 1 }
    delete old.locks
    delete old.preamble
    const parsed = parsePlan(JSON.stringify(old))
    expect(parsed).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        severity: "error",
        params: { found: 1, supported: PLAN_FORMAT },
      },
    })
    if (parsed.ok || parsed.reason !== "format") throw new Error("format")
    expect(parsed.diagnostic.message).toMatch(
      /plan format 1 is not supported.*rebuild the plan/i
    )
    expect(PLAN_FORMAT).toBe(19)
  })

  it("asks to rebuild a plan of the second format", async () => {
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 2 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: { params: { found: 2, supported: PLAN_FORMAT } },
    })
  })

  it("asks to rebuild a plan of the third format", async () => {
    const artifact = await stampPlan(draft())
    // Форма третього формату: без фактів сервера й голови ledger
    const old: Record<string, unknown> = { ...artifact, format: 3 }
    delete old.server
    delete old.ledgerHead
    const parsed = parsePlan(JSON.stringify(old))
    expect(parsed).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 3, supported: PLAN_FORMAT },
      },
    })
    if (parsed.ok || parsed.reason !== "format") throw new Error("format")
    expect(parsed.diagnostic.message).toMatch(
      /plan format 3 is not supported.*rebuild the plan/i
    )
  })

  it("asks to rebuild a plan of the fourth format", async () => {
    const artifact = await stampPlan(draft())
    // Форма четвертого формату: без сигнатур функцій платформи
    const old: Record<string, unknown> = { ...artifact, format: 4 }
    delete old.platformFunctions
    const parsed = parsePlan(JSON.stringify(old))
    expect(parsed).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 4, supported: PLAN_FORMAT },
      },
    })
    if (parsed.ok || parsed.reason !== "format") throw new Error("format")
    expect(parsed.diagnostic.message).toMatch(
      /plan format 4 is not supported.*rebuild the plan/i
    )
  })

  it("asks to rebuild a plan of the fifth format", async () => {
    // П'ятий формат не знав кроків копій носіїв: читач без їхнього
    // походження не виконав би блок `carriers`
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 5 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 5, supported: PLAN_FORMAT },
      },
    })
  })

  it("asks to rebuild a plan of the sixth format", async () => {
    // Шостий формат не знав блоку `versions`: його читач не виконав би
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 6 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 6, supported: PLAN_FORMAT },
      },
    })
  })

  it("asks to rebuild a plan of the seventh format", async () => {
    // Сьомий формат не знав кроків заповнення: його раннер їх не виконав би
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 7 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 7, supported: PLAN_FORMAT },
      },
    })
  })

  it("asks to rebuild a plan of the eighth format", async () => {
    // Восьмий формат не знав, що рахує сторож `notNull` (`count`): його
    // раннер рахував би лише `NULL` і пропустив би `ADD COLUMN … NOT NULL`
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 8 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 8, supported: PLAN_FORMAT },
      },
    })
  })

  it("asks to rebuild a plan of the tenth format", async () => {
    // Десятий формат не знав кроків нумерації (`origin: "numbering"`):
    // його раннер не виконав би їхнього блоку
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 10 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 10, supported: PLAN_FORMAT },
      },
    })
  })

  it("asks to rebuild a plan of the ninth format", async () => {
    // Дев'ятий формат не знав кроків засіву (`origin: "seeds"`, Р-B2-7): його
    // раннер не виконав би їхнього блоку
    const artifact = await stampPlan(draft())
    const old: Record<string, unknown> = { ...artifact, format: 9 }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: {
        code: "apply.plan-format",
        params: { found: 9, supported: PLAN_FORMAT },
      },
    })
  })

  it("round-trips a backfill step and covers its facts with the hash", async () => {
    const base = draft()
    const setNotNull = {
      ...base.steps[0]!,
      id: "s3",
      sql: 'ALTER TABLE "app"."t" ALTER COLUMN "d" SET NOT NULL',
      notNull: [
        {
          table: { schema: "app", name: "t" },
          column: "d",
          count: "nulls" as const,
        },
      ],
    }
    const backfill = {
      ...base.steps[0]!,
      id: "s2",
      origin: "backfill" as const,
      sql: 'UPDATE "app"."t" SET "c" = DEFAULT WHERE "c" IS NULL',
      class: "dataStep" as const,
      destroys: [],
      destroyed: [],
      consumes: [],
      consumed: [],
      dataLoss: false,
      backfill: {
        table: { schema: "app", name: "t" },
        column: "c",
        rowsAtPlan: 3,
        permission: true,
        default: "''::text",
        triggers: [{ name: "audit", enabled: "A" as const }],
      },
    }
    const artifact = await stampPlan({
      ...base,
      steps: [...base.steps, backfill, setNotNull],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    const hashWith = async (step: typeof backfill, next = setNotNull) =>
      (await stampPlan({ ...base, steps: [...base.steps, step, next] }))
        .planHash
    expect(
      await hashWith({
        ...backfill,
        backfill: { ...backfill.backfill, rowsAtPlan: 4 },
      })
    ).not.toBe(artifact.planHash)
    // Показаний перелік тригерів і колонки перевірки — теж під `planHash`
    expect(
      await hashWith({
        ...backfill,
        backfill: { ...backfill.backfill, triggers: [] },
      })
    ).not.toBe(artifact.planHash)
    expect(await hashWith(backfill, { ...setNotNull, notNull: [] })).not.toBe(
      artifact.planHash
    )
  })

  it("round-trips a versions step", async () => {
    const base = draft()
    const artifact = await stampPlan({
      ...base,
      steps: [
        ...base.steps,
        {
          ...base.steps[0]!,
          id: "s2",
          origin: "versions",
          sql: "INSERT INTO simetra.version_epoch DEFAULT VALUES ON CONFLICT (singleton) DO UPDATE SET epoch = gen_random_uuid()",
          class: "catalogOnly",
          lockClass: "none",
          lockedTables: [],
        },
      ],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    expect(parsed.artifact.steps.at(-1)!.origin).toBe("versions")
  })

  it("round-trips a numbering step and covers its origin with the hash", async () => {
    const base = draft()
    const step = {
      ...base.steps[0]!,
      id: "s2",
      origin: "numbering" as const,
      sql: "DELETE FROM simetra.numbers AS n WHERE n.object = '00000000-0000-4000-8000-000000000001'::uuid",
      class: "dataStep" as const,
      lockClass: "shareRowExclusive",
      lockedTables: [
        { schema: "simetra", name: "numbers" },
        { schema: "simetra", name: "number_counters" },
      ],
      consumes: [],
      destroys: [],
      destroyed: [],
      consumed: [],
      dataLoss: false,
    }
    const artifact = await stampPlan({
      ...base,
      steps: [...base.steps, step],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    expect(parsed.artifact.steps.at(-1)!.origin).toBe("numbering")
    expect(
      (
        await stampPlan({
          ...base,
          steps: [...base.steps, { ...step, origin: "carriers" as const }],
        })
      ).planHash
    ).not.toBe(artifact.planHash)
  })

  it("round-trips a carrier copy data step", async () => {
    const base = draft()
    const artifact = await stampPlan({
      ...base,
      steps: [
        ...base.steps,
        {
          ...base.steps[0]!,
          id: "s2",
          origin: "carriers",
          sql: 'UPDATE "app"."c" AS d SET ("x") = (SELECT s."x" FROM "app"."t" AS s WHERE s."id" OPERATOR(pg_catalog.=) d."t_id") WHERE d."x" IS DISTINCT FROM (SELECT s."x" FROM "app"."t" AS s WHERE s."id" OPERATOR(pg_catalog.=) d."t_id")',
          class: "dataStep",
          lockClass: "shareRowExclusive",
          lockedTables: [
            { schema: "app", name: "c" },
            { schema: "app", name: "t" },
          ],
          consumes: [],
          destroys: [],
          destroyed: [],
          consumed: [],
          dataLoss: false,
        },
      ],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
  })

  it("keeps the group section and its steps through the file, under the hash", async () => {
    const base = draft()
    const artifact = await stampPlan({
      ...base,
      group: GROUP(),
      groupRules: GROUP_RULES,
      steps: [
        { ...base.steps[0]!, origin: "group", data: "compute" },
        ...base.steps.slice(1),
      ],
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    expect(artifact.planHash).not.toBe((await stampPlan(base)).planHash)
  })

  // Невідомий наслідок чи зайве поле — не перелік, який людина погодила
  it("is strict about the old rules of the group", async () => {
    const artifact = await stampPlan({
      ...draft(),
      group: GROUP(),
      groupRules: GROUP_RULES,
    })
    const [first, ...rest] = GROUP_RULES.lost
    const { summary } = GROUP_RULES
    const invalid: unknown[] = [
      undefined,
      { summary },
      { lost: [] },
      { ...GROUP_RULES, note: "x" },
      { ...GROUP_RULES, lost: [{ ...first, note: "x" }, ...rest] },
      { ...GROUP_RULES, lost: [{ ...first, consequence: "fine" }, ...rest] },
      // `actionChanged` без змін і `reactionLost` без реакції
      { ...GROUP_RULES, lost: [{ ...first, consequence: "actionChanged" }] },
      { ...GROUP_RULES, lost: [{ ...first, consequence: "reactionLost" }] },
      // Ключ каже, що й куди він вів
      { ...GROUP_RULES, lost: [{ ...first, consequence: "linkLost" }] },
      // Вихід унікальності — лише відомі форми
      ...[undefined, { form: "index" }, { form: "none", column: "code" }].map(
        (exit) => ({
          ...GROUP_RULES,
          lost: [{ ...first, consequence: "valuesMayRepeat", exit }],
        })
      ),
      { ...GROUP_RULES, summary: { ...summary, silent: [] } },
      {
        ...GROUP_RULES,
        summary: { ...summary, removed: { ...summary.removed, indexes: -1 } },
      },
    ]
    for (const groupRules of invalid)
      expect(
        parsePlan(JSON.stringify({ ...artifact, groupRules })),
        JSON.stringify(groupRules)
      ).toMatchObject({ ok: false, reason: "invalid" })
  })

  it("asks to rebuild a plan of the fifteenth format, which had no group", async () => {
    const { group, ...old } = await stampPlan(draft())
    expect(group).toBeNull()
    expect(parsePlan(JSON.stringify({ ...old, format: 15 }))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: { params: { found: 15, supported: PLAN_FORMAT } },
    })
  })

  it("asks to rebuild a plan of the twelfth format, which carried environment steps", async () => {
    // Раннер більше не виконує їхнього блоку: права об'єктів плану від
    // типових привілеїв ролі не залежать (спека промоції §7.2)
    const artifact = await stampPlan(draft())
    const old = {
      ...artifact,
      format: 12,
      environment: { defaultPrivileges: [] },
    }
    expect(parsePlan(JSON.stringify(old))).toMatchObject({
      ok: false,
      reason: "format",
      diagnostic: { params: { found: 12, supported: PLAN_FORMAT } },
    })
  })

  it("covers the revalidation search path with the hash and requires it", async () => {
    const artifact = await stampPlan(draft())
    expect(
      (await stampPlan({ ...draft(), revalidationSearchPath: "app" })).planHash
    ).not.toBe(artifact.planHash)
    const without: Record<string, unknown> = { ...artifact }
    delete without.revalidationSearchPath
    expect(parsePlan(JSON.stringify(without))).toMatchObject({
      ok: false,
      reason: "invalid",
    })
    expect(
      parsePlan(JSON.stringify({ ...artifact, revalidationSearchPath: null }))
    ).toMatchObject({ ok: false, reason: "invalid" })
  })

  it("covers the plpgsql_check mode with the hash and requires a known one", async () => {
    const artifact = await stampPlan(draft())
    expect(
      (await stampPlan({ ...draft(), plpgsqlCheck: "installed" })).planHash
    ).not.toBe(artifact.planHash)
    const without: Record<string, unknown> = { ...artifact }
    delete without.plpgsqlCheck
    expect(parsePlan(JSON.stringify(without))).toMatchObject({
      ok: false,
      reason: "invalid",
    })
    expect(
      parsePlan(JSON.stringify({ ...artifact, plpgsqlCheck: "maybe" }))
    ).toMatchObject({ ok: false, reason: "invalid" })
  })

  it("covers the foreign keys of the footprint with the hash and requires them", async () => {
    const artifact = await stampPlan(draft())
    const watched = {
      subjects: [{ schema: "app", name: "t" }],
      live: [
        {
          schema: "other",
          table: "r",
          columns: ["t"],
          references: { schema: "app", table: "t", columns: ["id"] },
        },
      ],
    }
    const stamped = await stampPlan({ ...draft(), foreignKeys: watched })
    expect(stamped.planHash).not.toBe(artifact.planHash)
    expect(parsePlan(serializePlan(stamped))).toEqual({
      ok: true,
      artifact: stamped,
    })
    const without: Record<string, unknown> = { ...artifact }
    delete without.foreignKeys
    expect(parsePlan(JSON.stringify(without))).toMatchObject({
      ok: false,
      reason: "invalid",
    })
    expect(
      parsePlan(
        JSON.stringify({
          ...artifact,
          foreignKeys: { subjects: [], live: [{ schema: "x" }] },
        })
      )
    ).toMatchObject({ ok: false, reason: "invalid" })
  })

  it("covers the server facts and the ledger head with the hash and requires them", async () => {
    const artifact = await stampPlan(draft())
    const other = await stampPlan({
      ...draft(),
      server: { ...SERVER, collate: "C", collationVersion: "1" },
      ledgerHead: "00000000-0000-4000-8000-0000000000aa",
    })
    expect(other.planHash).not.toBe(artifact.planHash)
    expect(
      (await stampPlan({ ...draft(), ledgerHead: other.ledgerHead })).planHash
    ).not.toBe(artifact.planHash)
    expect(parsePlan(serializePlan(other))).toEqual({
      ok: true,
      artifact: other,
    })
    for (const field of ["server", "ledgerHead"]) {
      const without: Record<string, unknown> = { ...artifact }
      delete without[field]
      expect(parsePlan(JSON.stringify(without))).toMatchObject({
        ok: false,
        reason: "invalid",
      })
    }
    for (const server of [
      { ...SERVER, major: "17" },
      { ...SERVER, extra: true },
      { ...SERVER, locale: undefined },
    ])
      expect(parsePlan(JSON.stringify({ ...artifact, server }))).toMatchObject({
        ok: false,
        reason: "invalid",
      })
  })

  it("covers the desired invalid objects with the hash and requires them", async () => {
    const artifact = await stampPlan(draft())
    expect(
      (await stampPlan({ ...draft(), desiredInvalid: ["index app.i"] }))
        .planHash
    ).not.toBe(artifact.planHash)
    const without: Record<string, unknown> = { ...artifact }
    delete without.desiredInvalid
    expect(parsePlan(JSON.stringify(without))).toMatchObject({
      ok: false,
      reason: "invalid",
    })
  })

  it("covers the permission items with the hash and requires them well-formed", async () => {
    // Раннер рахує дозволи звідси: підмінений пункт мусить ламати хеш
    const items: PlanArtifact["permissionItems"] = [
      { token: "access:app.t", summary: ["x"] },
    ]
    const stamped = await stampPlan({ ...draft(), permissionItems: items })
    expect(stamped.planHash).not.toBe((await stampPlan(draft())).planHash)
    expect(parsePlan(serializePlan(stamped)).ok).toBe(true)
    const without: Record<string, unknown> = { ...stamped }
    delete without.permissionItems
    for (const value of [
      without,
      {
        ...stamped,
        permissionItems: [{ token: "access:app.t", summary: "x" }],
      },
      // Вид поза спільним переліком: `apply` його не прийняв би
      {
        ...stamped,
        permissionItems: [{ token: "grant:app.t", summary: ["x"] }],
      },
    ])
      expect(parsePlan(JSON.stringify(value))).toMatchObject({
        ok: false,
        reason: "invalid",
      })
  })

  it("holds the current format in the schema itself, not only in parsePlan", async () => {
    const artifact = await stampPlan(draft())
    expect(planArtifactSchema.safeParse(artifact).success).toBe(true)
    expect(
      planArtifactSchema.safeParse({ ...artifact, format: 1 }).success
    ).toBe(false)
  })

  it("round-trips a plan with a promotion section", async () => {
    const artifact = await stampPlan(withPromotion())
    const text = serializePlan(artifact)
    const parsed = parsePlan(text)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    expect(serializePlan(parsed.artifact)).toBe(text)
    expect(await verifyPlanHash(parsed.artifact)).toBe(true)
  })

  it("covers the promotion section with the hash", async () => {
    const stamped = await stampPlan(withPromotion())
    expect(stamped.planHash).not.toBe((await stampPlan(draft())).planHash)
    const changed = withPromotion()
    changed.promotion!.columns[0]!.to = "title"
    expect((await stampPlan(changed)).planHash).not.toBe(stamped.planHash)
    const swapped: PlanArtifact = { ...stamped, promotion: null }
    expect(await verifyPlanHash(swapped)).toBe(false)
  })

  it("rejects a promotion section of unknown shape", async () => {
    const artifact = await stampPlan(withPromotion())
    const section = PROMOTION()
    const variants: unknown[] = [
      { ...section, note: "x" },
      { ...section, recordHash: "not-a-hash" },
      { ...section, record: { ...RECORD, note: "x" } },
      { ...section, conversions: [{ step: "s1", class: "lost" }] },
      {
        ...section,
        canonicalNames: [
          {
            kind: "trigger",
            table: { schema: "app", name: "party" },
            from: "a",
            to: "b",
          },
        ],
      },
      {
        ...section,
        columns: [{ table: { schema: "app", name: "party" }, from: "a" }],
      },
      // Таблиця — структурний ключ нового імені: голе ім'я неоднозначне
      { ...section, columns: [{ table: "party", from: "a", to: "b" }] },
      {
        ...section,
        columns: [
          {
            table: { schema: "app", name: "party", note: "x" },
            from: "a",
            to: "b",
          },
        ],
      },
      {
        ...section,
        canonicalNames: [
          { kind: "index", table: "app.party", from: "a", to: "b" },
        ],
      },
      // Пункти дозволу — поле артефакту, а не секції: у секції воно чуже
      {
        ...section,
        permissionItems: [{ token: "access:app.party", summary: ["x"] }],
      },
      {
        ...section,
        preservation: [{ ...section.preservation[0]!, note: "x" }],
      },
      // Неявні замки — поле артефакту, а не секції (спека промоції §7.2): у секції воно чуже
      { ...section, implicitLocks: [] },
    ]
    for (const promotion of variants)
      expect(parsePlan(JSON.stringify({ ...artifact, promotion })).ok).toBe(
        false
      )
    const missing: Record<string, unknown> = { ...artifact }
    delete missing.promotion
    expect(parsePlan(JSON.stringify(missing)).ok).toBe(false)
  })

  it("rejects text that is not JSON", () => {
    expect(parsePlan("{").ok).toBe(false)
  })

  it("names the file after both snapshot hashes", () => {
    expect(planFileName(null, "abcdef0123456789")).toBe(
      "initial-abcdef012345.plan.json"
    )
    expect(planFileName("0123456789abcdef", "fedcba9876543210")).toBe(
      "0123456789ab-fedcba987654.plan.json"
    )
  })

  // План лише з дрейфом (платформна спека §6.2) не змінює знімок: from = to. Ім'я
  // лишається звичайним і не збігається ні з першим застосуванням, ні з
  // планом, що веде до того самого знімка з іншого
  it("names a drift-only plan with the same hash on both sides", () => {
    const h = "0123456789abcdef"
    expect(planFileName(h, h)).toBe("0123456789ab-0123456789ab.plan.json")
    expect(
      new Set([
        planFileName(h, h),
        planFileName(null, h),
        planFileName("fedcba9876543210", h),
      ]).size
    ).toBe(3)
  })

  it("round-trips a drift-only plan with an empty step list", async () => {
    const h = "c".repeat(64)
    const artifact = await stampPlan({
      ...draft(),
      fromHash: h,
      toHash: h,
      steps: [],
      requiredPermissions: ["drift"],
      drift: { reason: "drift", sections: ["owner"], paths: [] },
    })
    const parsed = parsePlan(serializePlan(artifact))
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.artifact).toEqual(artifact)
    expect(await verifyPlanHash(parsed.artifact)).toBe(true)
  })
})

describe("content hash", () => {
  const withGroup = (): PlanDraft => {
    const base = draft()
    return {
      ...base,
      group: GROUP(),
      groupRules: GROUP_RULES,
      steps: [{ ...base.steps[0]!, origin: "group", data: "compute" }],
    }
  }

  it.each(Object.keys(OUTSIDE_CONTENT) as (keyof typeof OUTSIDE_CONTENT)[])(
    "leaves %s out: it differs between a copy and its target",
    async (field) => {
      const base = await stampPlan(withGroup())
      const other = await stampPlan({
        ...withGroup(),
        [field]: OUTSIDE_CONTENT[field],
      })
      expect(other.planHash).not.toBe(base.planHash)
      expect(base.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(other.contentHash).toBe(base.contentHash)
    }
  )

  it.each(Object.keys(OUTSIDE_STEP) as (keyof typeof OUTSIDE_STEP)[])(
    "leaves %s of a step out",
    async (field) => {
      const base = withGroup()
      const other = await stampPlan({
        ...base,
        steps: [{ ...base.steps[0]!, [field]: OUTSIDE_STEP[field] }],
      })
      const stamped = await stampPlan(base)
      expect(other.planHash).not.toBe(stamped.planHash)
      expect(stamped.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(other.contentHash).toBe(stamped.contentHash)
    }
  )

  const step = (over: Partial<PlanStep>): PlanStep => ({
    ...withGroup().steps[0]!,
    ...over,
  })
  const table = GROUP().tables[0]!
  it.each<[string, Partial<PlanDraft>]>([
    ["the SQL of a step", { steps: [step({ sql: "SELECT 2" })] }],
    ["the origin of a step", { steps: [step({ origin: "engine" })] }],
    ["one step more", { steps: [step({}), step({ id: "s2" })] }],
    ["no group", { group: null }],
    [
      "one lost rule less",
      { groupRules: { ...GROUP_RULES, lost: GROUP_RULES.lost.slice(1) } },
    ],
    [
      "another definition of a lost rule",
      {
        groupRules: {
          ...GROUP_RULES,
          lost: [
            { ...GROUP_RULES.lost[0]!, definition: "CHECK (VALUE <> 'x')" },
            ...GROUP_RULES.lost.slice(1),
          ],
        },
      },
    ],
    [
      "another expression in the group",
      {
        group: {
          tables: [
            {
              ...table,
              computed: [{ column: "a", type: "text", expression: "'x'" }],
            },
          ],
        },
      },
    ],
    [
      "one table more in the group",
      { group: { tables: [table, { ...table, id: "t2", from: "b" }] } },
    ],
  ])("changes with %s", async (_, over) => {
    const base = await stampPlan(withGroup())
    const other = await stampPlan({ ...withGroup(), ...over })
    expect(other.contentHash).not.toBe(base.contentHash)
  })

  it("follows the order of the steps", async () => {
    const [a, b] = [step({ sql: "SELECT 1" }), step({ sql: "SELECT 2" })]
    const forward = await stampPlan({ ...withGroup(), steps: [a, b] })
    const back = await stampPlan({ ...withGroup(), steps: [b, a] })
    expect(back.contentHash).not.toBe(forward.contentHash)
  })

  it("is in every plan and under the plan hash", async () => {
    const plain = await stampPlan(draft())
    expect(plain.contentHash).toMatch(/^[0-9a-f]{64}$/)
    const { contentHash, ...without } = plain
    expect(parsePlan(JSON.stringify(without))).toMatchObject({
      ok: false,
      reason: "invalid",
    })
    // Підмінене поле файл читає, а хеш плану — ні
    const forged = parsePlan(
      serializePlan({ ...plain, contentHash: "0".repeat(64) })
    )
    if (!forged.ok) throw new Error(forged.message)
    expect(contentHash).not.toBe(forged.artifact.contentHash)
    expect(await verifyPlanHash(forged.artifact)).toBe(false)
  })
})
