import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { KIND_REGISTRY, PLATFORM_SCHEMA, isObjectOrigin } from "simetra/model"
import { SNAPSHOT_TABLES, type SnapshotFact } from "../rights/actor-snapshot"
import { RIGHTS_FUNCTIONS } from "../rights/functions"
import { snapshotSources } from "../rights/snapshot-sources"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { unitRelations } from "../sql/dependencies"
import { reachableUnits, relationReads } from "../sql/reads"
import { generatedUnit, type SqlUnit, type VerbatimUnit } from "../sql/units"
import {
  BENCH_ZONE_TABLE,
  SNAPSHOT_ORG_GUEST_TABLE,
  SNAPSHOT_USER_BADGE_TABLE,
  SNAPSHOT_USER_REGION_TABLE,
  adoptedSourcesDomain,
  compileRights,
  rootCreationDomain,
  snapshotSourcesDomain,
} from "./fixtures/rights"
import { acceptDebt, expectClean } from "./helpers"
import { pinnedSettingsClause } from "../sql/head-settings"

let parse: SqlParser
let plpgsql: PlpgsqlParser
let model: CompiledModel
beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
  const result = await compileRights(snapshotSourcesDomain())
  expectClean(result, { allow: ["rights.adopted-source-writes"] })
  model = result.model!
})

const verbatimOf = (units: readonly SqlUnit[]): VerbatimUnit[] =>
  units
    .filter((u) => u.generator === undefined)
    .map((u) => ({ ...u, file: u.file!, line: u.line! }))

/** Вхід аналізу з моделі: дослівні одиниці й згенеровані, крім запобіжників. */
function inputOf(compiled: CompiledModel) {
  return {
    contracts: {
      ...compiled.contracts,
      scopeSetFunctions: compiled.scopeKinds
        .filter((k) =>
          compiled.project.scopeKinds.some(
            (d) => d.id === k.id && typeof d.setFunction !== "string"
          )
        )
        .map((k) => ({ scopeKindId: k.id, fn: k.setFunction })),
    },
    physical: compiled.physical,
    objects: compiled.objects,
    generated: compiled.sqlUnits.filter(
      (u) => u.generator !== undefined && u.generator !== "rightsGuards"
    ),
    verbatim: verbatimOf(compiled.sqlUnits),
    attributeCase: compiled.project.naming.attributeCase,
    parse,
    plpgsql,
  }
}

const named = (entry: { table: { schema: string; name: string } }) =>
  `${entry.table.schema}.${entry.table.name}`

describe("actor snapshot sources", () => {
  // Рукописна мапа фікстури: кожна форма джерела з `snapshotSourcesDomain`.
  it("maps the sources of the fixture to their facts", () => {
    const found = snapshotSources(inputOf(model))
    expect(
      Object.fromEntries(found.sources.map((s) => [named(s), s.facts]))
    ).toEqual({
      [`public.${SNAPSHOT_ORG_GUEST_TABLE}`]: ["scopeSets"],
      "public.org_role_assignments": ["rights"],
      "public.org_roles": ["rights"],
      "public.org_roles_delta": ["rights"],
      "public.project": ["rights"],
      "public.team_member": ["rights", "scopes", "values"],
      "public.team_role_assignments": ["rights"],
      "public.team_roles": ["rights"],
      "public.team_roles_delta": ["rights"],
      [`public.${SNAPSHOT_USER_REGION_TABLE}`]: ["values"],
      "public.users": ["rights", "scopes", "values", "scopeSets"],
      [`public.${BENCH_ZONE_TABLE}`]: ["values"],
    })
    expect(
      Object.fromEntries(found.exempt.map((e) => [named(e), e.reason]))
    ).toEqual({
      "public.global_grant": "assignmentSource",
      "public.membership": "membershipSource",
      "public.role_grant": "assignmentSource",
      "public.source_roles": "sourceRoleTable",
      [`public.${SNAPSHOT_USER_BADGE_TABLE}`]: "declared",
      "simetra.identities": "identities",
      // Фільтр рівня службових користувачів читачів прийнятих джерел.
      "simetra.service_users": "serviceUsers",
      // Дослівна функція виміру кличе публічну функцію членства, а та зі
      // знімком читає мої скоупи транзакції (таблиці знімка — виняток).
      "simetra.rights_tx_header": "snapshot",
      "simetra.rights_tx_scopes": "snapshot",
    })
    expect(found.unknown).toEqual([])
  })

  // Живі варіанти самі знімка не читають; таблиця знімка досяжна лише через
  // публічну функцію, яку кличе дослівна функція проєкту, — і тоді вона
  // виняток, а не джерело.
  it("reads no snapshot table from live variants", () => {
    const snapshot = new Set(
      Object.values(SNAPSHOT_TABLES).map((t) => `${t.schema}.${t.name}`)
    )
    const input = inputOf(model)
    const found = snapshotSources(input)
    expect(found.sources.filter((e) => snapshot.has(named(e)))).toEqual([])
    for (const e of found.exempt.filter((x) => snapshot.has(named(x))))
      expect(e.reason, named(e)).toBe("snapshot")
    for (const fn of [
      RIGHTS_FUNCTIONS.mineLive,
      RIGHTS_FUNCTIONS.myScopesLive,
      RIGHTS_FUNCTIONS.myMembersLive,
      RIGHTS_FUNCTIONS.dimensionValuesLive,
      RIGHTS_FUNCTIONS.scopeSetLive,
    ]) {
      const unit = input.generated.find(
        (u) => u.schema === fn.schema && u.name === fn.name
      )!
      const direct = unitRelations(unit, parse).map(
        (r) => `${r.schema}.${r.name}`
      )
      expect(
        direct.filter((r) => snapshot.has(r)),
        fn.name
      ).toEqual([])
    }
  })

  // Маркер кореня пише тригер ефектів кореня, а факти його не
  // читають — ні джерелом, ні невідомим відношенням він не стає.
  it("does not take the root marker for a snapshot source", async () => {
    const result = await compileRights(rootCreationDomain())
    expectClean(result)
    const compiled = result.model!
    expect(
      compiled.physical.tables.some(
        (t) =>
          t.schema === PLATFORM_SCHEMA && t.name === "rights_tx_root_marker"
      )
    ).toBe(true)
    const found = snapshotSources(inputOf(compiled))
    expect(found.unknown).toEqual([])
    expect([...found.sources, ...found.exempt].map(named)).not.toContain(
      "simetra.rights_tx_root_marker"
    )
  })

  it("maps the direct reads of every live variant", () => {
    const input = inputOf(model)
    const found = snapshotSources(input)
    const heads: Record<SnapshotFact, string> = {
      rights: RIGHTS_FUNCTIONS.mineLive.name,
      scopes: RIGHTS_FUNCTIONS.myScopesLive.name,
      values: RIGHTS_FUNCTIONS.dimensionValuesLive.name,
      scopeSets: RIGHTS_FUNCTIONS.scopeSetLive.name,
    }
    const kinds = new Map(model.objects.map((o) => [o.id, o.kind]))
    const units = [...input.generated, ...input.verbatim].map((u) => ({
      ...u,
      file: u.file ?? "",
      line: u.line ?? 0,
    }))
    let checked = 0
    for (const [fact, name] of Object.entries(heads) as [
      SnapshotFact,
      string,
    ][]) {
      const head = units.find(
        (u) => u.schema === PLATFORM_SCHEMA && u.name === name
      )!
      for (const ref of relationReads(head, units, parse, plpgsql)) {
        const table = model.physical.tables.find(
          (t) => t.schema === ref.schema && t.name === ref.name
        )
        if (
          table === undefined ||
          table.schema === PLATFORM_SCHEMA ||
          !isObjectOrigin(table.origin) ||
          KIND_REGISTRY[kinds.get(table.origin.objectId)!].declared
        )
          continue
        const source = found.sources.find((s) => named(s) === named({ table }))
        expect(source?.facts, `${fact} ${table.name}`).toContain(fact)
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  // Аналіз обходить свої голови (`heads`, `LIVE_HEADS`), а тригер знімка
  // виконує власне заповнення (`factRows`): без цієї звірки читання, додане
  // лише в заповнення, лишилося б без тригера знімка, і його зміна змінила б
  // факт повз знімок. Заповнення факту — оператори тіла тригера між його
  // `IF NOT EXISTS (… fact = '<факт>') THEN` і записом заголовка.
  it("the source analysis covers every read of the snapshot fill", () => {
    const found = snapshotSources(inputOf(model))
    const units: VerbatimUnit[] = model.sqlUnits.map((u) => ({
      ...u,
      file: u.file ?? "",
      line: u.line ?? 0,
    }))
    const views = new Set(
      units
        .filter((u) => u.class === "view")
        .map((u) => `${u.schema}.${u.name}`)
    )
    const snapshot = Object.values(SNAPSHOT_TABLES).map(
      (t) => `${t.schema}.${t.name}`
    )
    const exempt = found.exempt.map(named)
    const triggers = units.filter(
      (u) =>
        u.class === "function" && u.name.endsWith("_simetra_rights_snapshot")
    )
    expect(triggers.length).toBe(found.sources.length)
    const open =
      /^ {2}IF NOT EXISTS \(SELECT 1 FROM \S+ WHERE xid = txid_current\(\) AND fact = '(\w+)'\) THEN$/
    const close = /^ {4}INSERT INTO \S+ \(xid, fact, actor\)/
    const checked = new Set<SnapshotFact>()
    for (const trigger of triggers) {
      const fills = new Map<SnapshotFact, string[]>()
      let fact: SnapshotFact | undefined
      for (const line of trigger.sql.split("\n")) {
        const head = open.exec(line)
        if (head !== null) {
          fact = head[1] as SnapshotFact
          fills.set(fact, [])
        } else if (close.test(line)) fact = undefined
        else if (fact !== undefined) fills.get(fact)!.push(line)
      }
      expect(fills.size, trigger.name).toBeGreaterThan(0)
      for (const [fact, lines] of fills) {
        const fill: VerbatimUnit = {
          ...generatedUnit(
            `CREATE FUNCTION ${PLATFORM_SCHEMA}.snapshot_fill() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $fill$\nDECLARE v_actor uuid;\nBEGIN\n${lines.join("\n")}\nEND\n$fill$;`,
            PLATFORM_SCHEMA,
            parse
          ),
          file: "",
          line: 0,
        }
        const allowed = [
          ...found.sources.filter((s) => s.facts.includes(fact)).map(named),
          ...exempt,
          ...snapshot,
        ]
        for (const reader of [
          fill,
          ...reachableUnits(fill, units, parse, plpgsql),
        ]) {
          for (const ref of relationReads(reader, units, parse, plpgsql)) {
            const relation =
              ref.schema === undefined ? ref.name : `${ref.schema}.${ref.name}`
            // Подання моделі прозоре: його базові відношення читає обхід.
            if (views.has(relation)) continue
            const covered = allowed.some((a) =>
              ref.schema === undefined
                ? a.endsWith(`.${ref.name}`)
                : a === relation
            )
            expect(covered, `${trigger.name} ${fact} ${relation}`).toBe(true)
          }
        }
        checked.add(fact)
      }
    }
    expect([...checked].sort()).toEqual([
      "rights",
      "scopeSets",
      "scopes",
      "values",
    ])
  })

  // `rights_container_held` — факт `rights` над тими самими входами, що
  // `rights_mine` (спека прав контейнера §1): кожне відношення обох його
  // гілок — джерело факту `rights` з тригером знімка, виняток чи таблиця
  // знімка. Читання поза цим переліком змінювало б неявне читання повз знімок.
  it("covers every read of rights_container_held by the rights fact", () => {
    const found = snapshotSources(inputOf(model))
    expect(found.unknown).toEqual([])
    const units: VerbatimUnit[] = model.sqlUnits.map((u) => ({
      ...u,
      file: u.file ?? "",
      line: u.line ?? 0,
    }))
    const held = units.filter(
      (u) =>
        u.class === "function" &&
        u.schema === RIGHTS_FUNCTIONS.containerHeld.schema &&
        u.name === RIGHTS_FUNCTIONS.containerHeld.name
    )
    expect(held).toHaveLength(1)
    const allowed = new Set([
      ...found.sources.filter((s) => s.facts.includes("rights")).map(named),
      ...found.exempt.map(named),
      ...Object.values(SNAPSHOT_TABLES).map((t) => `${t.schema}.${t.name}`),
    ])
    const read = new Set<string>()
    for (const reader of [
      held[0]!,
      ...reachableUnits(held[0]!, units, parse, plpgsql),
    ])
      for (const ref of relationReads(reader, units, parse, plpgsql))
        read.add(`${ref.schema}.${ref.name}`)
    expect([...read].filter((r) => !allowed.has(r))).toEqual([])
    // Обидві гілки: таблиці входів знімка й живі джерела призначень.
    expect(read).toContain("simetra.rights_tx_typed")
    expect(read).toContain("simetra.rights_tx_containers")
    expect(read).toContain("public.org_role_assignments")
    expect(read).toContain("public.project")
  })

  // З порожнім `search_path` Postgres шукає некваліфіковане відношення
  // спершу в `pg_temp` сесії: тимчасова таблиця викликача підмінила б факт
  // прав, тож таке читання — невідоме джерело, а не вбудоване.
  it("reports an unqualified relation under an empty search_path as unknown", async () => {
    const input = inputOf(model)
    const fake = (sql: string): SqlUnit => ({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module: "fake",
      generator: "rights",
    })
    const shell = "LANGUAGE sql STABLE SET search_path = ''"
    const found = snapshotSources({
      ...input,
      contracts: { ...input.contracts, rightsCatalogs: [] },
      generated: [
        ...input.generated.filter(
          (u) => u.name !== RIGHTS_FUNCTIONS.dimensionValuesLive.name
        ),
        fake(
          `CREATE FUNCTION simetra.rights_dimension_values_live(p_dimension uuid) RETURNS SETOF uuid ${shell} AS $$ SELECT m.id FROM membership m $$`
        ),
      ],
    })
    expect(found.unknown).toContainEqual({
      relation: "pg_temp.membership",
      fact: "values",
      via: "function:simetra.rights_dimension_values_live(uuid)",
    })
  })

  it("reports an unknown relation", async () => {
    // Напряму: судження голів раніше відхилило б таку дослівну функцію, і
    // конвеєр до генерації не дійшов би.
    const input = inputOf(model)
    const fake = (sql: string): SqlUnit => ({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module: "fake",
      generator: "rights",
    })
    const replaced = new Set([
      RIGHTS_FUNCTIONS.mineLive.name,
      RIGHTS_FUNCTIONS.myScopesLive.name,
      RIGHTS_FUNCTIONS.dimensionValuesLive.name,
      RIGHTS_FUNCTIONS.scopeSetLive.name,
    ])
    const shell = "LANGUAGE sql STABLE SET search_path = ''"
    const found = snapshotSources({
      ...input,
      contracts: { ...input.contracts, rightsCatalogs: [] },
      generated: [
        ...input.generated.filter((u) => !replaced.has(u.name)),
        fake(
          `CREATE FUNCTION simetra.rights_mine_live() RETURNS SETOF uuid ${shell} AS $$ SELECT NULL::uuid WHERE false $$`
        ),
        // Мої скоупи читають і входи `rights_mine`, тож невідоме
        // відношення в них — невідоме для обох фактів.
        fake(
          `CREATE FUNCTION simetra.rights_my_scopes_live() RETURNS SETOF uuid ${shell} AS $$ SELECT j.row_id FROM simetra.rights_journal j $$`
        ),
        fake(
          `CREATE FUNCTION simetra.rights_dimension_values_live(p_dimension uuid) RETURNS SETOF uuid ${shell} AS $$ SELECT NULL::uuid WHERE false $$`
        ),
        fake(
          `CREATE FUNCTION simetra.rights_scope_set_live(p_scope_kind uuid) RETURNS SETOF uuid ${shell} AS $$ SELECT NULL::uuid WHERE false $$`
        ),
      ],
    })
    expect(found.unknown).toEqual(
      (["rights", "scopes"] as const).map((fact) => ({
        relation: "simetra.rights_journal",
        fact,
        via: "function:simetra.rights_my_scopes_live()",
      }))
    )

    // Через конвеєр: матеріалізоване подання моделі над таблицею виду.
    const files = snapshotSourcesDomain()
    files.set(
      "sql/public/zone-keepers.sql",
      `CREATE MATERIALIZED VIEW public.zone_keepers AS SELECT z.id, z.keeper_id FROM public.${BENCH_ZONE_TABLE} z;`
    )
    files.set(
      "sql/public/zone-ids.sql",
      `CREATE FUNCTION public.zone_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT k.id FROM public.zone_keepers k WHERE k.keeper_id = (SELECT simetra.current_user_id()) $$;`
    )
    const result = await compileRights(await acceptDebt(files))
    expect(
      result.diagnostics
        .filter((d) => d.code === "rights.snapshot-source-unknown")
        .map((d) => d.params)
    ).toEqual([
      {
        relation: "public.zone_keepers",
        fact: "values",
        via: "function:public.zone_ids()",
      },
    ])
  })

  // Факт рівня службових користувачів незмінний (спека М9 §5.2): його читання
  // виняток за походженням `serviceUsers`, а не за схемою — інша таблиця
  // схеми платформи лишається невідомою.
  it("exempts the service users fact by its origin and nothing else", () => {
    const input = inputOf(model)
    const shell = "LANGUAGE sql STABLE SET search_path = ''"
    const found = snapshotSources({
      ...input,
      generated: [
        ...input.generated.filter(
          (u) => u.name !== RIGHTS_FUNCTIONS.myScopesLive.name
        ),
        {
          ...generatedUnit(
            `CREATE FUNCTION simetra.rights_my_scopes_live() RETURNS SETOF uuid ${shell} AS $$ SELECT f.user_id FROM simetra.service_users f UNION ALL SELECT j.row_id FROM simetra.rights_journal j $$`,
            PLATFORM_SCHEMA,
            parse
          ),
          module: "fake",
          generator: "rights",
        },
      ],
    })
    expect(
      found.exempt.find((e) => named(e) === "simetra.service_users")?.reason
    ).toBe("serviceUsers")
    expect(found.unknown.map((u) => u.relation)).toEqual([
      "simetra.rights_journal",
      "simetra.rights_journal",
    ])
  })

  // Ключі принципала (спека ключів §5.4): виняток за походженням
  // `principalKeys`; та сама таблиця без походження — невідома.
  it("exempts the principal keys by their origin", () => {
    const input = inputOf(model)
    const shell = "LANGUAGE sql STABLE SET search_path = ''"
    const generated = [
      ...input.generated.filter(
        (u) => u.name !== RIGHTS_FUNCTIONS.myScopesLive.name
      ),
      {
        ...generatedUnit(
          `CREATE FUNCTION simetra.rights_my_scopes_live() RETURNS SETOF uuid ${shell} AS $$ SELECT k.user_id FROM simetra.principal_keys k $$`,
          PLATFORM_SCHEMA,
          parse
        ),
        module: "fake",
        generator: "rights" as const,
      },
    ]
    const found = snapshotSources({ ...input, generated })
    expect(
      found.exempt.find((e) => named(e) === "simetra.principal_keys")?.reason
    ).toBe("principalKeys")
    expect(found.unknown).toEqual([])
    const stripped = snapshotSources({
      ...input,
      generated,
      physical: {
        ...input.physical,
        tables: input.physical.tables.map((t) =>
          t.name === "principal_keys" && isObjectOrigin(t.origin)
            ? { ...t, origin: { objectId: t.origin.objectId } }
            : t
        ),
      },
    })
    expect(stripped.unknown.map((u) => [u.relation, u.fact])).toEqual([
      ["simetra.principal_keys", "rights"],
      ["simetra.principal_keys", "scopes"],
    ])
  })

  // Гілка принципала `current_user_id()` читає ключі (спека ключів §5.4):
  // функція досяжна з голів фактів, а таблиця — виняток, не невідоме.
  it("takes the principal keys read by current_user_id for an exemption", async () => {
    const files = snapshotSourcesDomain()
    const project = JSON.parse(files.get("project.meta.json")!) as object
    files.set(
      "project.meta.json",
      JSON.stringify({
        ...project,
        principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
      })
    )
    const result = await compileRights(files)
    expectClean(result, { allow: ["rights.adopted-source-writes"] })
    const found = snapshotSources(inputOf(result.model!))
    expect(
      found.exempt.find((e) => named(e) === "simetra.principal_keys")?.reason
    ).toBe("principalKeys")
    expect(found.unknown).toEqual([])
  })

  it("sees through a model view", async () => {
    const files = snapshotSourcesDomain()
    files.set(
      "sql/public/zone-view.sql",
      `CREATE VIEW public.zone_view WITH (security_invoker = true) AS SELECT z.id, z.keeper_id FROM public.${BENCH_ZONE_TABLE} z;`
    )
    files.set(
      "sql/public/zone-ids.sql",
      `CREATE FUNCTION public.zone_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT v.id FROM public.zone_view v WHERE v.keeper_id = (SELECT simetra.current_user_id()) $$;`
    )
    const result = await compileRights(await acceptDebt(files))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const found = snapshotSources(inputOf(result.model!))
    expect(
      found.sources.find((s) => s.table.name === BENCH_ZONE_TABLE)?.facts
    ).toEqual(["values"])
    expect(found.unknown).toEqual([])
  })
})
