import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { RIGHTS_READERS } from "../rights/reader-table"
import type {
  Judgement,
  ObservedRelation,
  ReaderObservation,
  ReaderRow,
} from "../rights/reader-types"
import { classificationProblems, observeReaders } from "../rights/readers"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit } from "../sql/units"
import {
  DIMENSION_SQL,
  INVITATIONS,
  ORG_ASSIGNMENTS_FILE,
  ORG_ROLES_FILE,
  PROJECT_FILE,
  ROLE_FILE,
  actorSnapshotDomain,
  adminRoles,
  adoptedSnapshotDomain,
  adoptedSourcesDomain,
  cappedRoles,
  commandCoreLayer,
  compileRights,
  dimensionFunction,
  policyDomain,
  secondScopeKind,
  signalTopicDomain,
  without,
  writeRoles,
  type Layer,
} from "./fixtures/rights"

const PRINCIPALS: Layer = {
  [PROJECT_FILE]: {
    database: { provider: "postgres" },
    principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
  },
}

const FIXTURES: [string, () => Map<string, string>][] = [
  [
    "policy",
    () =>
      policyDomain(
        adminRoles(),
        commandCoreLayer(),
        writeRoles(),
        cappedRoles(),
        secondScopeKind(),
        INVITATIONS,
        PRINCIPALS
      ),
  ],
  ["adopted", () => adoptedSourcesDomain(PRINCIPALS)],
  // Функції прав без довідників прав: знімка немає, тож політика кличе
  // дослівну функцію множини напряму (`scopeSetCall`).
  [
    "directBoundary",
    () =>
      adoptedSourcesDomain(
        without(
          ORG_ROLES_FILE,
          ORG_ASSIGNMENTS_FILE,
          ROLE_FILE("OrgAdmin"),
          ROLE_FILE("OrgMember"),
          ROLE_FILE("TaskEditors"),
          ROLE_FILE("TaskReaders")
        )
      ),
  ],
  ["actorSnapshot", () => actorSnapshotDomain(adminRoles())],
  ["adoptedSnapshot", () => adoptedSnapshotDomain()],
  ["signal", () => signalTopicDomain()],
  [
    "dimension",
    () => {
      const files = policyDomain(dimensionFunction())
      files.set("sql/public/region.sql", DIMENSION_SQL)
      return files
    },
  ],
]

let parse: SqlParser
let plpgsql: PlpgsqlParser
const models = new Map<string, CompiledModel>()
const byModel = new Map<string, ReaderObservation[]>()
const observations: ReaderObservation[] = []
beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
  for (const [name, build] of FIXTURES) {
    const result = await compileRights(build())
    expect(result.model, name).toBeDefined()
    models.set(name, result.model!)
    const seen = observeReaders(result.model!, parse, plpgsql)
    byModel.set(name, seen)
    observations.push(...seen)
  }
}, 300_000)

/** Суд відношень читача `reader` моделі `model`: `таблиця=суд`. */
function judged(model: string, reader: string): string[] {
  const found = byModel.get(model)!.filter((o) => o.reader === reader)
  expect(found, `${model}: ${reader}`).not.toEqual([])
  return [
    ...new Set(
      found.flatMap((o) =>
        o.keys.serviceLevel!.relations.map(
          (r) => `${r.name}=${r.judgedBy ?? r.role ?? "unjudged"}`
        )
      )
    ),
  ].sort()
}

const relation = (
  name: string,
  judgedBy?: Judgement,
  role?: "row"
): ObservedRelation => ({
  name,
  ...(judgedBy === undefined ? {} : { judgedBy }),
  ...(role === undefined ? {} : { role }),
})

const reader = (
  key: string,
  relations: ObservedRelation[],
  complete = true
): ReaderObservation => ({
  reader: key,
  identity: `function:${key}`,
  complete,
  keys: { serviceLevel: { relations } },
})

describe("rights readers", () => {
  it("classifies every reader of the fixture union", () => {
    expect(classificationProblems(observations, RIGHTS_READERS)).toEqual([])
  })

  // Об'єднання вмикає кожен умовний генератор, що читає членство,
  // призначення чи межу: без його одиниць страж мовчки не бачив би читачів.
  it.each(["signal", "rightsSignal", "rightsClientSnapshot", "invitations"])(
    "the union carries units of the %s generator",
    (generator) => {
      expect(
        [...models.values()].some((m) =>
          m.sqlUnits.some((u) => u.generator === generator)
        )
      ).toBe(true)
    }
  )

  it.each([
    "signal:function:signal_topic_allowed(text,bool)",
    "rightsSignal:function:public.<table>_simetra_rights_signal()",
    "rightsClientSnapshot:function:rights_client_snapshot()",
    "catalogCommand:function:invitation_put(uuid,bytea)",
    "catalogCommand:function:principal_provision(uuid,uuid,text,text)",
    "app:setFunction",
  ])("the union observes the reader %s", (key) => {
    expect(observations.some((o) => o.reader === key)).toBe(true)
  })

  // Обхід знаходить відомих читачів із відомим судом, а не порожньо.
  it("judges known readers relation by relation", () => {
    expect(judged("adopted", "rights:function:rights_mine_live()")).toEqual([
      "public.global_grant=fact",
      "public.org_role_assignments=memberJoin",
      "public.role_grant=memberJoin",
    ])
    expect(
      judged("adopted", "rights:function:rights_my_scopes_live()")
    ).toEqual(["public.membership=fact"])
    expect(
      judged("policy", "rights:function:rights_who(text,text,uuid,uuid)")
    ).toEqual([
      "public.global_role_assignments=writeRule",
      "public.org_member=writeRule",
      "public.team_member=writeRule",
    ])
    expect(
      judged(
        "policy",
        "rightsGuards:function:public.<membership>_simetra_rights_members_insert()"
      )
    ).toEqual([
      // Перехідна таблиця тригера — рядки довідника членства (правило запису).
      "public.org_member=writeRule",
      "public.org_role_assignments=memberJoin",
      "public.team_member=writeRule",
      "public.team_role_assignments=memberJoin",
    ])
    expect(
      judged(
        "directBoundary",
        "access:policy:public.<table>.<table>_scope_read"
      )
    ).toEqual(["public.org_ids=serviceScope"])
    expect(
      judged("signal", "rights:function:rights_scope_set_live(uuid)")
    ).toEqual(["public.org_ids=boundaryPlumbing"])
    expect(
      judged(
        "policy",
        "catalogCommand:function:public.<scopeAssignments>_delete(uuid,int8)"
      )
    ).toEqual([
      "public.org_role_assignments=row",
      "public.team_role_assignments=row",
    ])
  })

  // Неповний розбір — читач, поки не має рядка (fail-closed): одиниця з
  // нелітеральним `EXECUTE` нічого не читає видимо, але не пропускається.
  it("treats a unit with an incomplete parse as an unclassified reader", () => {
    const model = models.get("policy")!
    const unit = generatedUnit(
      "CREATE FUNCTION simetra.rights_dynamic() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ DECLARE q text; BEGIN EXECUTE q; END $$",
      "simetra",
      parse
    )
    const seen = observeReaders(
      {
        ...model,
        sqlUnits: [
          ...model.sqlUnits,
          { ...unit, module: "", generator: "rights" },
        ],
      },
      parse,
      plpgsql
    )
    expect(
      classificationProblems(seen, RIGHTS_READERS).filter((p) =>
        p.includes("rights_dynamic")
      )
    ).toEqual([
      "unclassified reader rights:function:rights_dynamic() (serviceLevel): function:simetra.rights_dynamic() []",
    ])
  })
})

describe("classificationProblems", () => {
  const R = "rights:function:rights_x()"
  it.each<[string, ReaderObservation[], ReaderRow[], string[]]>([
    [
      "a reader without a row",
      [reader(R, [relation("public.m", "writeRule")])],
      [],
      [
        `unclassified reader ${R} (serviceLevel): function:${R} [public.m=writeRule]`,
      ],
    ],
    [
      "a row without a reader",
      [],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`stale row ${R}: no reader in any model`],
    ],
    [
      "a verdict outside the key's domain",
      [{ reader: R, identity: "x", complete: true, keys: {} }],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`${R}: serviceLevel verdict outside the key's domain`],
    ],
    [
      "an unjudged relation",
      [reader(R, [relation("public.s"), relation("public.m", "writeRule")])],
      [{ reader: R, verdicts: { serviceLevel: { class: "readJudged" } } }],
      [
        `${R} (function:${R}): public.s is not judged (readJudged)`,
        `${R}: readJudged reads only write-judged tables`,
      ],
    ],
    [
      "writeJudged over a read-time relation",
      [reader(R, [relation("public.s", "fact")])],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`${R} (function:${R}): public.s judged by fact, not a write rule`],
    ],
    [
      "an incomplete parse",
      [reader(R, [relation("public.s", "fact")], false)],
      [{ reader: R, verdicts: { serviceLevel: { class: "readJudged" } } }],
      [`${R} (function:${R}): incomplete parse`],
    ],
    [
      "a relation exemption over a relation without the row role",
      [reader(R, [relation("public.a"), relation("public.s", "fact")])],
      [
        {
          reader: R,
          verdicts: {
            serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
          },
        },
      ],
      [
        `${R} (function:${R}): public.a is not judged (readJudged)`,
        `${R}: relation exemption matches no relation`,
      ],
    ],
    [
      "a relation-level reason on the whole reader",
      [reader(R, [relation("public.a")])],
      [
        {
          reader: R,
          verdicts: {
            serviceLevel: {
              class: "exempt",
              reason: "rowUnderCheck" as "appBoundary",
            },
          },
        },
      ],
      [`${R}: rowUnderCheck is not a reader-level reason`],
    ],
  ])("is red on %s", (_, seen, rows, problems) => {
    expect(classificationProblems(seen, rows)).toEqual(problems)
  })
})
