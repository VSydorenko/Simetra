import { loadSqlParser } from "simetra/compiler"
import { catalogFromSnapshot } from "simetra/model"
import {
  buildGroupMove,
  columnTakers,
  DATA_SETTINGS,
  judgeGroupRules,
  readDesiredRules,
  readGroupRules,
  readLiveColumns,
  replayGroupRules,
  withLocalSettings,
  type ApplyDatabase,
  type DesiredRules,
  type GroupMove,
  type GroupRule,
  type ReplayOutcome,
  type RuleFindings,
  type RuleReplay,
  type SchemaEngine,
} from "simetra/schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  catalog,
  customTable,
  testRoleName,
  testSuperuserUrl,
  uuid,
} from "../../../../simetra/test/support"
import { dropRoles, query } from "../../__tests__/support/db"
import {
  compiled,
  dbs,
  EMPTY,
  engine,
  errors,
  establish,
  inTarget,
  params,
  settle,
  targetScope,
  USER,
  useBuildPlanRoles,
  type Json,
} from "./build-plan.support"
import {
  applyGroup,
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  pass,
  permissionsOf,
  planGroup,
  rehearseGroup,
  reportOf,
} from "./move-group.support"

/**
 * Старі правила групи: факти з цілі й повтор визначень на порожній таблиці з
 * новими типами (спека промоції §8.1). Рівень DB: визначення й канонічну форму
 * друкує лише Postgres, і лише він каже, чи стане правило на новий тип. Суд
 * правил на цих фактах — останній випадок; його правила доводить unit-тест.
 */
useBuildPlanRoles()

/** Ролі застосунку: один читав і писав, другий лише правив колонку. */
const READER = testRoleName("rules_reader")
const WRITER = testRoleName("rules_writer")
beforeAll(() =>
  query(
    testSuperuserUrl(),
    `create role ${READER} nologin; create role ${WRITER} nologin`
  )
)
afterAll(() => dropRoles(READER, WRITER))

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
const RULES = `
alter table app.goods
  add constraint k_state check (status in ('b', 'a')),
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

/** Решту колонок і правил дає SQL: модель прийнятої таблиці їх не описує. */
const JUDGED_OLD = `
alter table app.good_rows
  add good_id uuid not null constraint r_good references app.goods (id) on delete cascade,
  add line_no integer not null constraint r_positive check (line_no > 0),
  add constraint r_line unique (good_id, line_no);
create sequence app.qty_seq;
create type app.stage as enum ('a', 'b');
create domain app.word as text constraint word_check check (value <> ''::text);
create domain app.label as text not null constraint label_check check (length(value) > 2);
create schema crm;
alter table app.goods
  add code varchar(20) not null unique,
  add lot uuid unique,
  add tag varchar(9),
  add sum integer,
  add stage app.stage,
  add state text,
  add mood app.stage,
  add label app.label,
  add word app.word,
  add moods app.stage[],
  add note text not null,
  add qty integer default nextval('app.qty_seq') + 100,
  add twice integer generated always as (qty * 2) stored,
  add thrice integer generated always as (qty * 3) stored,
  add no integer generated always as identity,
  add seq integer generated always as identity,
  add parent uuid,
  add twin uuid,
  add gone uuid,
  add unused text not null default '' unique;
alter table app.goods
  add constraint k_sum check (sum > 0),
  add constraint k_half check (sum / 2 > 0),
  add constraint k_state check (state in ('b', 'a', 'c')),
  add constraint k_stage check (stage in ('b', 'a')),
  add constraint k_excl exclude using btree (note with =),
  add constraint k_excl_gone exclude using btree (code with =),
  add constraint k_stage_key unique (stage),
  add constraint k_parent foreign key (parent) references app.goods (id) on update cascade on delete restrict,
  add constraint k_twin foreign key (twin) references app.goods (id) on delete cascade,
  add constraint k_gone foreign key (gone) references app.goods (id);
create unique index k_lower on app.goods (lower(code)) where sum > 0;
create unique index k_upper on app.goods (upper(code));
create unique index k_tag on app.goods (tag) where tag in ('x', 'y');
create unique index k_sum_key on app.goods (sum);
create function app.touch() returns trigger language plpgsql as $$begin return new; end$$;
create function app.audit() returns trigger language plpgsql as $$begin return new; end$$;
create trigger k_touch before update of state on app.goods for each row execute function app.touch();
create trigger k_audit after insert on app.goods for each row execute function app.audit();
create trigger k_off after insert on app.goods for each row execute function app.audit();
alter table app.goods disable trigger k_off;
create rule k_rule as on delete to app.goods do also notify goods;
create table crm.orders (good uuid constraint k_order references app.goods (id) on delete cascade);
alter table app.rates drop constraint rates_pkey, add code text, add constraint rates_pkey primary key (code);
alter table app.tariffs drop constraint tariffs_pkey, add code text, add constraint tariffs_pkey primary key (code);`
/** Що додав би модуль виду, борг чи реквізит з іншим описом. */
const JUDGED_NEW = `
alter table app.good
  add constraint n_sum check (amount > 0),
  add constraint n_half check (amount / 2 > 0),
  add constraint n_title check (length(title) > 2),
  add constraint n_title_filled check (title is not null),
  add constraint n_excl exclude using btree (remark with =),
  drop column doubled,
  add doubled integer generated always as (qty * 2) stored,
  alter number set not null,
  alter number add generated always as identity;
create unique index n_lower on app.good (lower(sku)) where amount > 0;
create unique index n_phase on app.good (phase);
create unique index n_tag on app.good (tag) where tag in ('x', 'y');
create unique index n_sum_key on app.good (amount);
create function app.touch() returns trigger language plpgsql as $$begin return new; end$$;
create trigger n_touch before update on app.good for each row
  when (old.mode is distinct from new.mode) execute function app.touch();`

const labels = (n: number, name: string, physicalName: string) =>
  col(n, name, physicalName, {
    type: "Ref",
    ref: { kind: "Enumeration", name: "Mode" },
  })
const good = (n: number, name: string) =>
  col(n, name, name, { type: "Ref", ref: { kind: "Catalog", name: "Good" } })

const judgedModels = async () => {
  const old = (n: number, name: string, physicalName: string) => ({
    [ct(name)]: customTable(name, {
      id: uuid(n),
      physicalName,
      kindLabel: name.toLowerCase(),
      columns: [idCol(n + 1)],
      primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    }),
  })
  const now = (
    n: number,
    name: string,
    attributes: Json[],
    tabularSections: Json[] = []
  ) => ({
    [cat(name)]: catalog(name, {
      id: uuid(n),
      physicalName: name.toLowerCase(),
      kindLabel: name.toLowerCase(),
      numbering: false,
      attributes,
      tabularSections,
    }),
  })
  const integer = (n: number, name: string) =>
    col(n, name, name, { type: "Integer" })
  return {
    before: await compiled({
      ...old(7800, "Good", "goods"),
      ...old(7870, "GoodRow", "good_rows"),
      ...old(7850, "Rate", "rates"),
      ...old(7860, "Tariff", "tariffs"),
    }),
    after: await compiled({
      "enumerations/Mode/Mode.meta.json": {
        id: uuid(7890),
        kind: "Enumeration",
        name: "Mode",
        physicalName: "mode",
        values: [
          { id: uuid(7891), name: "A", physicalName: "a" },
          { id: uuid(7892), name: "B", physicalName: "b" },
        ],
      },
      ...now(
        7800,
        "Good",
        [
          col(7802, "sku", "sku", {
            type: "Text",
            unique: true,
            required: true,
          }),
          col(7803, "lot", "lot", { type: "Text", unique: true }),
          number(7804, "amount", {}),
          labels(7805, "phase", "phase"),
          labels(7806, "mode", "mode"),
          text(7807, "mood", "mood"),
          text(7808, "title", "title"),
          text(7809, "word", "word"),
          col(7811, "moods", "moods", { type: "Text", array: true }),
          text(7812, "remark", "remark"),
          integer(7813, "qty"),
          integer(7814, "doubled"),
          integer(7815, "thrice"),
          integer(7816, "number"),
          integer(7817, "seq"),
          good(7818, "parent"),
          good(7819, "twin"),
          text(7820, "gone", "gone"),
          col(7821, "tag", "tag", { type: "String", length: 9 }),
        ],
        [
          {
            id: uuid(7870),
            name: "lines",
            physicalName: "good_lines",
            attributes: [text(7873, "note", "note")],
          },
        ]
      ),
      ...now(7850, "Rate", [
        col(7852, "code", "code", { type: "Text", unique: true }),
      ]),
      ...now(7860, "Tariff", [text(7862, "code", "code")]),
    }),
  }
}

/** Присуд про кожне правило одним рядком: «вид таблиця.назва» → перелік. */
const verdicts = (f: RuleFindings) => {
  const { lost, replaced, unclaimed, inactive, outsideKeys, silent } = f
  const lists = { lost, replaced, unclaimed, inactive, outsideKeys, silent }
  return Object.fromEntries(
    Object.entries(lists).flatMap(([list, rules]) =>
      rules.map((r) => [
        `${r.kind} ${r.table}.${r.column === undefined || r.column === r.name ? "" : `${r.column}: `}${r.name}`,
        "consequence" in r
          ? r.consequence
          : "by" in r
            ? `${list} by ${r.by}`
            : list,
      ])
    )
  )
}

it("judges old rules of every kind against the desired state", async () => {
  const { before, after } = await judgedModels()
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(url, JUDGED_OLD)
    const parse = await loadSqlParser()
    const { model: source } = await engine.extract({ url }, targetScope)
    const tables = ["goods", "good_rows", "rates", "tariffs"].map((name) => ({
      schema: "app",
      name,
    }))
    const { columns, rules } = await dbs.reader.transaction(
      { url },
      "rollback",
      (tx) =>
        withLocalSettings(tx, DATA_SETTINGS, async () => ({
          rules: await readGroupRules(tx, tables),
          columns: await readLiveColumns(tx, tables),
        }))
    )
    const built = buildGroupMove({
      group: {
        tables: [
          moved("goods", {
            id: "id",
            sku: "code",
            lot: "lot",
            tag: "tag",
            amount: "sum",
            phase: "stage",
            mode: "state",
            mood: "mood",
            title: "label",
            word: "word",
            moods: "moods",
            remark: "note",
            qty: "qty",
            doubled: "twice",
            thrice: "thrice",
            number: "no",
            seq: "seq",
            parent: "parent",
            twin: "twin",
            gone: "gone",
            description: "goods.code || goods.note",
          }),
          moved(
            "good_rows",
            { id: "id", note: "id::text" },
            { order: [{ column: "line_no", direction: "asc" }] }
          ),
          ...["rates", "tariffs"].map((name) =>
            moved(name, { id: "id", code: "code", description: "id::text" })
          ),
        ],
      },
      before: before.physical,
      after: after.physical,
      catalog: source,
      columns,
      parse,
    })
    if (!built.ok)
      throw new Error(built.diagnostics.map((d) => d.message).join())
    const { move } = built

    await inTarget(EMPTY, async (shadow) => {
      await establish(shadow, after)
      await query(shadow, JUDGED_NEW)
      const { model: desired } = await engine.extract(
        { url: shadow },
        targetScope
      )
      const takers = columnTakers(move, source.tables, parse)
      const f = judgeGroupRules({
        move,
        rules,
        columns,
        takers,
        replay: await replayGroupRules(
          dbs.scratch,
          { url },
          { move, rules, columns, takers, desired, parse }
        ),
        source,
        scope: targetScope,
        desired,
        desiredRules: await dbs.reader.transaction(
          { url: shadow },
          "rollback",
          (tx) => readDesiredRules(tx, move)
        ),
        physical: after.physical,
        attributeCase: after.project.naming.attributeCase,
        parse,
      })
      expect(verdicts(f)).toEqual({
        "primaryKey goods.goods_pkey": "replaced",
        "primaryKey good_rows.good_rows_pkey": "replaced",
        "unique good_rows.r_line": "replaced by lineNumber",
        "check good_rows.r_positive": "ruleGone",
        "notNull good_rows.good_id": "replaced",
        "notNull good_rows.id": "replaced",
        "notNull good_rows.line_no": "replaced by lineNumber",
        "foreignKey good_rows.r_good": "replaced",
        "primaryKey rates.rates_pkey": "replaced",
        "primaryKey tariffs.tariffs_pkey": "rowsMayRepeat",
        "unique goods.goods_code_key": "replaced",
        "unique goods.k_lower": "replaced",
        "unique goods.k_tag": "replaced",
        "unique goods.k_stage_key": "replaced",
        "unique goods.k_sum_key": "replaced",
        "unique goods.goods_lot_key": "valuesMayRepeat",
        "unique goods.k_upper": "valuesMayRepeat",
        "unique goods.goods_unused_key": "unclaimed",
        "check goods.k_sum": "replaced",
        "check goods.k_state": "replaced",
        "check goods.k_stage": "replaced",
        "check goods.k_half": "ruleGone",
        "exclusion goods.k_excl": "replaced",
        "exclusion goods.k_excl_gone": "ruleGone",
        "notNull goods.id": "replaced",
        "notNull goods.code": "replaced",
        "notNull goods.no": "replaced",
        "notNull goods.note": "mayBeEmpty",
        "notNull goods.seq": "mayBeEmpty",
        "notNull goods.unused": "unclaimed",
        "notNull rates.code": "mayBeEmpty",
        "notNull rates.id": "replaced",
        "notNull tariffs.code": "mayBeEmpty",
        "notNull tariffs.id": "replaced",
        "foreignKey goods.k_parent": "replaced",
        "foreignKey goods.k_twin": "actionChanged",
        "foreignKey goods.k_gone": "linkLost",
        "foreignKey orders.k_order": "outsideKeys",
        "expression goods.twice": "replaced",
        "expression goods.thrice": "notComputed",
        "identity goods.no": "replaced",
        "identity goods.seq": "notComputed",
        "sequenceDefault goods.qty": "notComputed",
        "domain goods.label: app.label": "replaced",
        "domain goods.label: label_check": "replaced",
        "domain goods.word: word_check": "ruleGone",
        "enum goods.moods: app.stage[]": "elementsNotProven",
        "enum goods.stage: app.stage": "replaced",
        "enum goods.mood: app.stage": "anyValue",
        "trigger goods.k_touch": "replaced",
        "trigger goods.k_audit": "reactionLost",
        "trigger goods.k_off": "inactive",
        "rule goods.k_rule": "reactionLost",
      })
      // Вихід унікальності — за справжнім каталогом: число в тексті й `upper()`
      // виду не має
      expect(
        f.lost.flatMap((l) => ("exit" in l ? [[l.name, l.exit]] : []))
      ).toEqual([
        ["tariffs_pkey", { form: "unique", column: "code" }],
        [
          "goods_lot_key",
          {
            form: "none",
            over: ["lot"],
            cause: { reason: "otherType", column: "lot" },
          },
        ],
        [
          "k_upper",
          { form: "none", over: ["code"], cause: { reason: "function" } },
        ],
      ])
      expect(
        f.lost.flatMap((l) => ("reaction" in l ? [l.reaction] : []))
      ).toEqual(["DELETE", "app.audit"])
      expect(f.replaced.filter((x) => x.narrowed !== undefined)).toEqual([
        {
          kind: "trigger",
          schema: "app",
          table: "goods",
          name: "k_touch",
          narrowed: ["state"],
        },
      ])
      expect(f.widened).toEqual([
        {
          schema: "app",
          table: "goods",
          column: "code",
          was: "character varying(20)",
          now: "text",
        },
      ])
    })
  })
}, 300_000)

/** Таблиця `logs` поза групою, але в межі плану: її ключ міняє двигун. */
const consentModels = async () => {
  const logs = (kind: "CustomTable" | "Catalog") => ({
    [ct("Log")]: customTable("Log", {
      id: uuid(7930),
      physicalName: "logs",
      kindLabel: "log",
      columns: [idCol(7931), col(7932, "good", "good_id", { type: "UUID" })],
      primaryKey: { name: "logs_pkey", columns: ["id"] },
      foreignKeys: [
        {
          name: "logs_good_fk",
          columns: ["good"],
          references: {
            object: { kind, name: "Good" },
            ...(kind === "Catalog" ? { key: "ref" } : { columns: ["id"] }),
          },
          ...(kind === "Catalog" ? {} : { onDelete: "cascade" }),
        },
      ],
    }),
  })
  const kind = (code: Json) =>
    compiled({
      ...anchor,
      ...logs("Catalog"),
      [cat("Good")]: catalog("Good", {
        id: uuid(7910),
        physicalName: "good",
        kindLabel: "good",
        numbering: false,
        descriptionLength: 100,
        attributes: [
          col(7912, "code", "code", { type: "Text", ...code }),
          col(7913, "size", "size", { type: "Integer" }),
          col(7916, "no", "no", { type: "Integer" }),
        ],
      }),
    })
  return {
    before: await compiled({
      ...anchor,
      ...logs("CustomTable"),
      [ct("Good")]: customTable("Good", {
        id: uuid(7910),
        physicalName: "goods",
        kindLabel: "good",
        rowLevelSecurity: "forced",
        columns: [
          idCol(7911),
          col(7912, "code", "code", { type: "Text", notNull: true }),
          col(7913, "size", "size", { type: "Integer", default: "1" }),
          col(7914, "title", "title", { type: "Text", notNull: true }),
          col(7915, "legacy", "legacy", { type: "Integer", notNull: true }),
          col(7916, "no", "no", {
            type: "Integer",
            notNull: true,
            identity: "always",
          }),
        ],
        primaryKey: { name: "goods_pkey", columns: ["id"] },
        uniques: [{ name: "goods_code_key", columns: ["code"] }],
        checks: [{ name: "goods_size_check", expression: "size > 0" }],
      }),
    }),
    after: await kind({}),
    declared: await kind({ required: true, unique: true }),
  }
}
const anchor = { [cat("Anchor")]: catalog("Anchor", { id: uuid(7900) }) }
const consentGroup = [
  moved("goods", {
    id: "id",
    code: "code",
    size: "size",
    no: "no",
    description: "goods.title",
  }),
]
/** Поза моделлю: чужа схема, тригер і те, що підсумок лише рахує. */
const CONSENT_RAW = `
insert into app.goods (id, code, size, title, legacy) values (gen_random_uuid(), 'c', 1, 'T', 7);
create schema crm;
create table crm.orders (good uuid constraint k_order references app.goods (id) on delete cascade);
create function app.audit() returns trigger language plpgsql as $$begin return new; end$$;
create trigger goods_audit after insert on app.goods for each row execute function app.audit();
create index goods_size_idx on app.goods (size);
comment on table app.goods is 'the table';
comment on column app.goods.legacy is 'stays with its column';
comment on constraint goods_code_key on app.goods is 'the key';
create publication goods_pub for table app.goods;
alter table app.goods replica identity full;
create sequence app.goods_legacy_seq owned by app.goods.legacy;
alter table app.goods alter legacy set default nextval('app.goods_legacy_seq');
create sequence app.goods_shared_seq owned by app.goods.title;
create table app.tickets (no integer default nextval('app.goods_shared_seq'));
create sequence app.goods_called_seq owned by app.goods.title;
create function app.next_no() returns bigint language sql
  begin atomic select pg_catalog.nextval('app.goods_called_seq'); end;
create policy goods_policy on app.goods using (legacy > 0);
grant select, insert on app.goods to ${READER}, ${USER};
grant update (title) on app.goods to ${WRITER};
grant select (code) on app.goods to ${USER};`

const names = (
  rules: readonly { kind: string; table: string; name: string }[]
) => rules.map((r) => `${r.kind} ${r.table}.${r.name}`)

it("asks for every old rule that goes, once, and applies only with that consent", async () => {
  const { before, after, declared } = await consentModels()
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(url, CONSENT_RAW)
    await settle(url)

    // Створене руками після застосування — не власне: identity спиняє дрейф
    // таблиці групи, а послідовність просить згоди за своїм кроком
    await query(
      url,
      `alter table app.goods alter size drop default, alter size set not null,
         alter size add generated by default as identity`
    )
    expect(errors(await planGroup(url, after, consentGroup))).toEqual([
      "plan.promotion-drift",
    ])
    await query(
      url,
      `alter table app.goods alter size drop identity, alter size drop not null,
         alter size set default 1;
       create sequence app.alien_seq owned by app.goods.legacy`
    )
    const alien = fromFile(await planGroup(url, after, consentGroup))
    expect(
      permissionsOf(alien).filter((p) => /drift|alien|legacy/.test(p))
    ).toEqual(["drift", 'DROP SEQUENCE "app"."alien_seq"'])
    expect(alien.groupRules!.summary.removed.sequences).toBe(2)
    await query(url, "drop sequence app.alien_seq")

    const outcome = await planGroup(url, after, consentGroup)
    const artifact = fromFile(outcome)

    // Кожне правило — один пункт: `DROP NOT NULL`, `DROP IDENTITY`, новий ключ
    // `logs`, власна послідовність і `NO FORCE` за id уже не питають
    const allow = [
      "remove:app.goods",
      "remove:app.logs",
      'DROP TABLE "app"."tickets"',
      // Номери з них беруть функція і типове значення `tickets`
      'DROP SEQUENCE "app"."goods_called_seq"',
      'DROP SEQUENCE "app"."goods_shared_seq"',
    ]
    expect(permissionsOf(artifact)).toEqual(allow)
    const judged = artifact.steps.filter((s) =>
      /"code" DROP NOT NULL|DROP CONSTRAINT "logs_good_fk"|"no" DROP IDENTITY|goods_legacy_seq|NO FORCE/.test(
        s.sql
      )
    )
    expect(judged.map((s) => s.class)).toEqual([
      "catalogOnly",
      "catalogOnly",
      "catalogOnly",
      "catalogOnly",
      "catalogOnly",
    ])
    expect(artifact.groupRules!.summary.unforced).toEqual([
      { schema: "app", table: "goods", to: "good" },
    ])
    const { lost, summary } = artifact.groupRules!
    expect(names(lost)).toEqual([
      "check goods.goods_size_check",
      "foreignKey logs.logs_good_fk",
      "identity goods.no",
      "notNull goods.code",
      "notNull goods.no",
      "trigger goods.goods_audit",
      "unique goods.goods_code_key",
    ])
    expect(lost.find((r) => r.kind === "foreignKey")).toMatchObject({
      link: { columns: ["good_id"], to: { schema: "app", table: "goods" } },
    })
    expect(lost.at(-1)).toMatchObject({
      exit: { form: "unique", column: "code" },
    })
    expect(
      artifact.permissionItems.map((i) => [i.token, i.summary.length])
    ).toEqual([
      ["remove:app.goods", 6],
      ["remove:app.logs", 1],
    ])

    expect(names(summary.outsideKeys)).toEqual(["foreignKey orders.k_order"])
    expect(names(summary.unclaimed)).toEqual([
      "notNull goods.legacy",
      "sequenceDefault goods.legacy",
    ])
    expect(summary.removed).toEqual({
      indexes: 1,
      defaults: 1,
      comments: 2,
      publications: 1,
      replicaIdentities: 1,
      sequences: 2,
    })
    expect(summary.deferred.map((d) => [d.column, d.use])).toEqual([
      ["title", "taken"],
      ["legacy", "unused"],
    ])
    expect(summary.filled.map((c) => c.column)).toEqual([
      "created_at",
      "updated_at",
    ])
    expect(summary.rights).toEqual([
      {
        schema: "app",
        table: "goods",
        policies: 2,
        // Читання `code` користувач має й після переходу, тож воно не зняте
        grants: 5,
        access: [
          { role: READER, read: true, write: ["INSERT"] },
          { role: WRITER, read: false, write: ["UPDATE"] },
        ],
      },
    ])

    // Правило оголошено у виді: рядок зник, а зі змістом змінився й хеш
    const kept = fromFile(await planGroup(url, declared, consentGroup))
    expect(names(kept.groupRules!.lost)).toEqual(
      names(lost).filter((n) => !/code/.test(n))
    )
    expect(kept.contentHash).not.toBe(artifact.contentHash)

    const report = reportOf(artifact, await rehearseGroup(url, artifact, after))
    const given = artifact.requiredPermissions
    const refusal = async (permissions: string[]) => {
      const refused = await applyGroup(url, artifact, after, {
        report,
        allow: permissions,
      })
      return [
        refused.status,
        ...refused.diagnostics.map((d) => [d.code, d.params?.items]),
      ]
    }
    expect(
      await refusal(given.filter((x) => x !== "remove:app.goods"))
    ).toEqual(["refused", ["apply.permission-required", "remove:app.goods"]])
    expect(await refusal([...given, "remove:app.anchor"])).toEqual([
      "refused",
      ["apply.permission-unknown", "remove:app.anchor"],
    ])
    expect(await query(url, "select code from app.goods")).toEqual([
      { code: "c" },
    ])

    const key = () =>
      query(
        url,
        "select oid, pg_get_constraintdef(oid) as def from pg_constraint where conname = 'k_order'"
      )
    const [was] = await key()
    await pass(url, after, consentGroup, { allow })
    // Ключ з-поза межі — той самий об'єкт, зі своєю дією
    expect(await key()).toEqual([
      {
        oid: was!.oid,
        def: "FOREIGN KEY (good) REFERENCES app.good(id) ON DELETE CASCADE",
      },
    ])
    expect(
      await query(
        url,
        "select code, simetra_old_legacy as legacy from app.good"
      )
    ).toEqual([{ code: "c", legacy: 7 }])
  })
}, 300_000)

it("refuses an engine step that drops what the move kept", async () => {
  const { before, after } = await consentModels()
  const dropping = (name: string): SchemaEngine => ({
    ...engine,
    plan: (from, to, scope, o) => {
      const real = engine.plan(from, to, scope, o)
      // Лише план «копія після кроків групи → бажана тінь»
      const step = real.actions.find((a) => /"code" DROP NOT NULL/.test(a.sql))
      return step === undefined
        ? real
        : {
            ...real,
            actions: [
              ...real.actions,
              {
                ...step,
                sql: `ALTER TABLE "app"."good" DROP COLUMN "${name}"`,
                destroys: [`column:app.good.${name}`],
                destroyed: [
                  { kind: "column", schema: "app", table: "good", name },
                ],
              },
            ],
          }
    },
  })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    for (const name of ["size", "simetra_old_title"]) {
      const outcome = await planGroup(
        url,
        after,
        consentGroup,
        undefined,
        undefined,
        dropping(name)
      )
      expect(errors(outcome)).toEqual(["plan.rename-not-realized"])
      expect(params(outcome, "plan.rename-not-realized")).toEqual([
        { objects: `app.good.${name}`, group: "yes" },
      ])
    }
  })
}, 300_000)
