import { loadSqlParser } from "simetra/compiler"
import { catalogFromSnapshot } from "simetra/model"
import {
  columnTakers,
  DATA_SETTINGS,
  readGroupRules,
  readLiveColumns,
  replayGroupRules,
  withLocalSettings,
  type ApplyDatabase,
  type DesiredRules,
  type GroupMove,
  type GroupRule,
  type ReplayOutcome,
  type RuleReplay,
} from "simetra/schema"
import { expect, it } from "vitest"
import { catalog, customTable, uuid } from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  compiled,
  dbs,
  EMPTY,
  engine,
  establish,
  inTarget,
  settle,
  targetScope,
  useBuildPlanRoles,
  type Json,
} from "./build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  planGroup,
} from "./move-group.support"

/**
 * Старі правила групи: факти з цілі й повтор визначень на порожній таблиці з
 * новими типами (спека промоції §8.1). Рівень DB: визначення й канонічну форму
 * друкує лише Postgres, і лише він каже, чи стане правило на новий тип.
 */
useBuildPlanRoles()

const raw = (n: number, name: string, pgType: string) =>
  col(n, name, name, { type: "Raw", pgType })
const text = (n: number, name: string, physicalName: string) =>
  col(n, name, physicalName, { type: "Text" })
const number = (n: number, name: string, rest: Json) =>
  col(n, name, name, { type: "Numeric", precision: 15, scale: 2, ...rest })

const types = {
  "pg-enums/Stage/Stage.meta.json": {
    id: uuid(7702),
    kind: "PgEnum",
    name: "Stage",
    physicalName: "stage",
    values: ["a", "b"],
  },
  "sql/app/types.sql": `CREATE DOMAIN app.word AS text COLLATE "C" CONSTRAINT word_check CHECK ('є VALUE'::text <> VALUE);
CREATE DOMAIN app.label AS app.word NOT NULL CONSTRAINT label_check CHECK (pg_catalog.length(VALUE) > 2 AND VALUE <> 'VALUE'::text);`,
}
const models = async () => ({
  before: await compiled({
    ...types,
    [ct("Good")]: customTable("Good", {
      id: uuid(7701),
      physicalName: "goods",
      kindLabel: "good",
      columns: [
        idCol(7710),
        raw(7711, "code", "character varying(20)"),
        raw(7712, "status", "character varying(10)"),
        col(7713, "stage", "stage", {
          type: "PgEnum",
          enum: { kind: "PgEnum", name: "Stage" },
        }),
        col(7714, "sum", "sum", { type: "Integer" }),
        raw(7715, "label", "app.label"),
        raw(7716, "legacy", "app.word"),
        col(7717, "parent", "parent", { type: "UUID" }),
      ],
      primaryKey: { name: "goods_pkey", columns: ["id"] },
    }),
  }),
  after: await compiled({
    ...types,
    [cat("Good")]: catalog("Good", {
      id: uuid(7701),
      physicalName: "good",
      kindLabel: "good",
      numbering: false,
      descriptionLength: 100,
      attributes: [
        text(7711, "refCode", "ref_code"),
        text(7712, "state", "state"),
        text(7713, "phase", "phase"),
        // `sum` беруть двоє: другий тип правила числа не тримає
        number(7714, "amount", {}),
        text(7720, "sumText", "sum_text"),
        // Ім'я старої колонки бере чужий реквізит
        text(7715, "label", "status"),
        text(7721, "upperCode", "upper_code"),
      ],
    }),
  }),
})
const group = [
  moved("goods", {
    id: "id",
    ref_code: "code",
    state: "status",
    phase: "stage",
    amount: "sum",
    sum_text: "goods.sum",
    status: "label",
    upper_code: "upper(goods.code)",
    description: "coalesce(goods.label, '') || goods.code",
  }),
]
// Перелік — у формі, яку Postgres друкує після повторного розбору: першу форму
// `varchar IN (…)` копія доказу друкує інакше, ніж ціль
const RULES = `
alter table app.goods
  add constraint k_state check (status::text = any (array['b'::varchar::text, 'a'::varchar::text])),
  add constraint k_len check (length(code) > 2) not valid,
  add constraint k_stage check (stage <> 'a'),
  add constraint k_sum check (sum > 0),
  add constraint k_excl exclude using btree (code with =) where (sum > 1),
  add constraint k_unique unique (code) include (legacy) deferrable initially deferred,
  add constraint k_parent foreign key (parent) references app.goods (id)
    match full on delete cascade deferrable not valid;
create unique index good on app.goods (lower(code), legacy text_pattern_ops) nulls not distinct where sum > 0;
create index k_plain on app.goods (status);
create function app.touch() returns trigger language plpgsql as $$begin return new; end$$;
create trigger k_touch before update of code on app.goods
  for each row when (old.code is distinct from new.code) execute function app.touch();
create trigger k_off after insert on app.goods for each row execute function app.touch();
alter table app.goods disable trigger k_off;
create rule k_rule as on delete to app.goods do also notify goods;`
const TAKEN_NAMES = `
alter index app.good rename to k_index;
alter table app.goods rename constraint k_unique to good;
alter table app.goods rename constraint k_len to simetra_tmp_1;`
/** Тип рядка старої таблиці: функція падає разом із нею. */
const WHOLE_ROW = `
create function app.fits(r app.goods) returns boolean language sql immutable as $$select r.sum > 0$$;
alter table app.goods add constraint k_row check (app.fits(goods.*));
create unique index k_row_idx on app.goods ((app.fits(goods.*)));`

const factsOf = (rules: GroupRule[], kind: GroupRule["kind"], name: string) =>
  rules.find((r) => r.kind === kind && r.name === name)?.facts

/** Факти цілі й повтор на ній самій: транзакції відкочено. */
async function replayOn(
  url: string,
  move: GroupMove,
  after: Awaited<ReturnType<typeof models>>["after"]
) {
  const parse = await loadSqlParser()
  const tables = move.tables.map((t) => ({ schema: t.schema, name: t.from }))
  const { rules, columns } = await dbs.reader.transaction(
    { url },
    "rollback",
    (tx) =>
      withLocalSettings(tx, DATA_SETTINGS, async () => ({
        rules: await readGroupRules(tx, tables),
        columns: await readLiveColumns(tx, tables),
      }))
  )
  const live = await engine.extract({ url }, targetScope)
  const takers = columnTakers(move, live.model.tables, parse)
  const replay = await replayGroupRules(
    dbs.scratch,
    { url },
    {
      move,
      rules,
      columns,
      takers,
      desired: catalogFromSnapshot(after.physical),
      parse,
    }
  )
  return { rules, columns, takers, replay }
}

/** Вислід одним рядком: форма, визначення тригера або SQLSTATE. */
const outcome = (o: ReplayOutcome): unknown =>
  o.status === "object"
    ? [o.object.table, ...(JSON.parse(o.object.key) as unknown[])]
    : o.status === "trigger"
      ? o.definition
      : o.sqlstate
const shown = (replay: RuleReplay[]): Record<string, unknown[]> =>
  Object.fromEntries(
    replay.map((r) => [
      r.rule.kind === "domain"
        ? `${r.rule.column}: ${r.rule.domain.name}.${r.rule.name}`
        : `${r.rule.kind} ${r.rule.name}`,
      r.variants.map(outcome),
    ])
  )
/** Вислід не залежить від того, котрий новий реквізит бере `sum`. */
const same = (value: unknown) => [value, value]
const check = (definition: string) => ["good", "c", `CHECK (${definition})`]

it("replays every old rule on the new types and leaves the copy as it was", async () => {
  const { before, after } = await models()
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    // Під шляхом бази визначення назвало б функцію без схеми
    await query(
      url,
      `alter database "${new URL(url).pathname.slice(1)}" set search_path = app`
    )
    await query(url, RULES)
    await settle(url)

    // План читає бажаний бік на тіні, а повтор іде раніше за кроки групи
    const ended: { end: string; value: unknown }[] = []
    const recording = (db: ApplyDatabase): ApplyDatabase => ({
      statement: (t, sql) => db.statement(t, sql),
      transaction: async (t, end, fn) => {
        const value = await db.transaction(t, end, fn)
        ended.push({ end, value })
        return value
      },
    })
    const planOn = async () =>
      fromFile(
        await planGroup(
          url,
          after,
          group,
          recording(dbs.reader),
          recording(dbs.scratch)
        )
      )
    const artifact = await planOn()
    const planned = [...ended]
    const move = artifact.group!
    const { rules, columns, takers, replay } = await replayOn(url, move, after)

    expect(shown(replay)).toEqual({
      "constraint k_state": same(
        check(
          "(state = ANY (ARRAY[('b'::character varying)::text, ('a'::character varying)::text]))"
        )
      ),
      "constraint k_len": same(check("(length(ref_code) > 2)")),
      "constraint k_sum": [check("(amount > (0)::numeric)"), "42883"],
      // Літерал енаму на `text` не стає, а сусіди стають
      "constraint k_stage": same("42883"),
      "constraint k_excl": [
        [
          "good",
          "x",
          "EXCLUDE USING btree (ref_code WITH =) WHERE ((amount > (1)::numeric))",
        ],
        "42883",
      ],
      "constraint k_unique": same([
        "good",
        "u",
        "UNIQUE (ref_code) INCLUDE (simetra_old_legacy) DEFERRABLE INITIALLY DEFERRED",
      ]),
      "index good": [
        [
          "good",
          "btree",
          true,
          true,
          2,
          ["lower(ref_code)", "simetra_old_legacy"],
          [0, 0],
          ["pg_catalog.text_ops", "pg_catalog.text_pattern_ops"],
          [null, null],
          ['pg_catalog."default"', 'pg_catalog."C"'],
          "(amount > (0)::numeric)",
          null,
          [true, false],
        ],
        "42883",
      ],
      "trigger k_touch": same(
        "CREATE TRIGGER k_touch BEFORE UPDATE OF ref_code ON app.good FOR EACH ROW WHEN ((old.ref_code IS DISTINCT FROM new.ref_code)) EXECUTE FUNCTION app.touch()"
      ),
      "trigger k_off": same(
        "CREATE TRIGGER k_off AFTER INSERT ON app.good FOR EACH ROW EXECUTE FUNCTION app.touch()"
      ),
      "label: label.label_check": same(
        check("((length(status) > 2) AND (status <> 'VALUE'::text))")
      ),
      "label: word.word_check": same(check("('є VALUE'::text <> status)")),
      "legacy: word.word_check": same(
        check("('є VALUE'::text <> simetra_old_legacy)")
      ),
    })

    const fact = (kind: GroupRule["kind"], name: string) =>
      factsOf(rules, kind, name)
    expect(fact("primaryKey", "goods_pkey")).toEqual({
      type: "p",
      definition: "PRIMARY KEY (id)",
      columns: ["id"],
      keys: [{ column: "id", opclass: "pg_catalog.uuid_ops", collation: null }],
      unique: true,
      nullsNotDistinct: false,
      predicate: null,
      deferrable: false,
      deferred: false,
      valid: true,
      ready: true,
    })
    // Колонки — і з виразу, і з предиката, і з `INCLUDE`
    expect(fact("index", "good")).toMatchObject({
      type: "i",
      columns: ["code", "sum", "legacy"],
      keys: [
        {
          column: null,
          opclass: "pg_catalog.text_ops",
          collation: 'pg_catalog."default"',
        },
        {
          column: "legacy",
          opclass: "pg_catalog.text_pattern_ops",
          collation: 'pg_catalog."C"',
        },
      ],
      unique: true,
      nullsNotDistinct: true,
      predicate: "(sum > 0)",
    })
    expect(fact("index", "k_plain")).toMatchObject({ unique: false })
    expect(fact("constraint", "k_unique")).toMatchObject({
      type: "u",
      columns: ["code", "legacy"],
      deferrable: true,
      deferred: true,
    })
    expect(fact("constraint", "k_excl")).toMatchObject({
      type: "x",
      columns: ["code", "sum"],
    })
    expect(fact("constraint", "k_len")).toEqual({
      type: "c",
      definition: "CHECK ((length((code)::text) > 2)) NOT VALID",
      columns: ["code"],
      validated: false,
    })
    expect(fact("foreignKey", "k_parent")).toEqual({
      definition:
        "FOREIGN KEY (parent) REFERENCES app.goods(id) MATCH FULL ON DELETE CASCADE DEFERRABLE NOT VALID",
      pairs: [{ from: "parent", to: "id" }],
      match: "f",
      onUpdate: "a",
      onDelete: "c",
      deferrable: true,
      deferred: false,
      validated: false,
    })
    expect(fact("trigger", "k_touch")).toMatchObject({ enabled: "O" })
    expect(fact("trigger", "k_off")).toMatchObject({ enabled: "D" })
    expect(fact("rule", "k_rule")).toMatchObject({
      definition: expect.stringContaining("NOTIFY goods") as string,
      enabled: "O",
    })

    const column = (name: string) => JSON.stringify(["app", "goods", name])
    expect(columns.get(column("stage"))).toEqual({ enumLabels: ["a", "b"] })
    expect(columns.get(column("label"))).toEqual({
      domainBase: "text",
      // Порядок домену: модель каталогу його не називає
      collation: { schema: "pg_catalog", name: "C" },
      domains: [
        {
          schema: "app",
          name: "label",
          notNull: true,
          checks: [
            {
              name: "label_check",
              definition:
                "CHECK (((length((VALUE)::text) > 2) AND ((VALUE)::text <> 'VALUE'::text)))",
            },
          ],
        },
        {
          schema: "app",
          name: "word",
          notNull: false,
          checks: [
            {
              name: "word_check",
              definition: "CHECK (('є VALUE'::text <> VALUE))",
            },
          ],
        },
      ],
    })
    expect(
      Object.fromEntries(
        [...takers].map(([k, v]) => [(JSON.parse(k) as string[])[2], v])
      )
    ).toEqual({
      id: { bare: ["id"], only: [] },
      code: { bare: ["ref_code"], only: ["upper_code"] },
      status: { bare: ["state"], only: [] },
      stage: { bare: ["phase"], only: [] },
      sum: { bare: ["amount", "sum_text"], only: [] },
      label: { bare: ["status"], only: [] },
      legacy: { bare: [], only: [] },
      parent: { bare: [], only: [] },
    })

    // Той самий повтор план робить на копії — до кроків групи й з відкотом
    const outcomes = planned.flatMap(({ end, value }, i) =>
      Array.isArray(value) &&
      (value[0] as { status?: string } | undefined)?.status !== undefined
        ? [{ i, end, value: value as unknown }]
        : []
    )
    expect(outcomes.map(({ end, value }) => ({ end, value }))).toEqual(
      [0, 1].map((k) => ({
        end: "rollback",
        value: replay.map((r) => r.variants[k]),
      }))
    )
    expect(outcomes[1]!.i).toBeLessThan(
      planned.findIndex((t) => t.end === "commit")
    )
    const desired = planned.flatMap(({ value }) =>
      typeof value === "object" && value !== null && "desiredRules" in value
        ? [value.desiredRules as DesiredRules]
        : []
    )
    expect(desired).toHaveLength(1)
    expect(factsOf(desired[0]!.rules, "primaryKey", "good_pkey")).toMatchObject(
      { columns: ["id"], keys: [{ opclass: "pg_catalog.uuid_ops" }] }
    )
    expect(desired[0]!.objects).toContainEqual(
      expect.objectContaining({
        kind: "constraint",
        table: "good",
        name: "good_pkey",
        key: '["p","PRIMARY KEY (id)"]',
      })
    )

    // База після повтору та сама: план слово в слово
    const again = await planOn()
    expect(again.steps).toEqual(artifact.steps)
    expect(again.planHash).toBe(artifact.planHash)

    // Нову назву таблиці тримає обмеження, а `simetra_tmp_1` — власний `CHECK`:
    // тимчасові назви доменів та індексу їх обходять
    await query(url, TAKEN_NAMES)
    const {
      "constraint k_unique": unique,
      "constraint k_len": length,
      "index good": index,
      ...others
    } = shown(replay)
    const renamed = {
      ...others,
      "constraint good": unique,
      "constraint simetra_tmp_1": length,
      "index k_index": index,
    }
    const taken = await replayOn(url, move, after)
    expect(shown(taken.replay)).toEqual(renamed)

    // Функція з типом рядка падає разом із таблицею: не стає лише її правило
    await query(url, WHOLE_ROW)
    const whole = await replayOn(url, move, after)
    expect(shown(whole.replay)).toEqual({
      ...renamed,
      "constraint k_row": same("42883"),
      "index k_row_idx": same("42883"),
    })
    const all = [
      "id",
      "code",
      "status",
      "stage",
      "sum",
      "label",
      "legacy",
      "parent",
    ]
    expect(factsOf(whole.rules, "constraint", "k_row")).toMatchObject({
      columns: all,
    })
    expect(factsOf(whole.rules, "index", "k_row_idx")).toMatchObject({
      columns: all,
    })
  })
}, 300_000)
