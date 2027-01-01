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
 * друкує лише Postgres, і лише він каже, чи стане правило на новий тип. Суд
 * правил на цих фактах — останній випадок; його правила доводить unit-тест.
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

/** Решту колонок і правил дає SQL: модель прийнятої таблиці їх не описує. */
const JUDGED_OLD = `
alter table app.good_rows
  add good_id uuid not null constraint r_good references app.goods (id) on delete cascade,
  add line_no integer not null constraint r_positive check (line_no > 0),
  add constraint r_line unique (good_id, line_no);
create type app.stage as enum ('a', 'b');
create domain app.word as text constraint word_check check (value <> ''::text);
create domain app.label as text not null constraint label_check check (length(value) > 2);
create schema crm;
alter table app.goods
  add code varchar(20) not null unique,
  add lot uuid unique,
  add sum integer,
  add stage app.stage,
  add state text,
  add mood app.stage,
  add label app.label,
  add word app.word,
  add words app.word[],
  add plain app.word[],
  add moods app.stage[],
  add note text not null,
  add qty integer,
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
          col(7810, "words", "words", { type: "Text", array: true }),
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
            amount: "sum",
            phase: "stage",
            mode: "state",
            mood: "mood",
            title: "label",
            word: "word",
            words: "words",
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
          // `NOT NULL` коду тримав би й опис, якби читав його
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
        "notNull tariffs.code": "silent",
        "notNull tariffs.id": "replaced",
        "foreignKey goods.k_parent": "replaced",
        "foreignKey goods.k_twin": "actionChanged",
        "foreignKey goods.k_gone": "linkLost",
        "foreignKey orders.k_order": "outsideKeys",
        "expression goods.twice": "replaced",
        "expression goods.thrice": "notComputed",
        "identity goods.no": "replaced",
        "identity goods.seq": "notComputed",
        "domain goods.label: app.label": "replaced",
        "domain goods.label: label_check": "replaced",
        "domain goods.word: word_check": "ruleGone",
        "domain goods.words: app.word[]": "elementsNotProven",
        "domain goods.plain: app.word[]": "unclaimed",
        "enum goods.moods: app.stage[]": "elementsNotProven",
        "enum goods.stage: app.stage": "replaced",
        "enum goods.mood: app.stage": "anyValue",
        "trigger goods.k_touch": "replaced",
        "trigger goods.k_audit": "reactionLost",
        "trigger goods.k_off": "inactive",
        "rule goods.k_rule": "reactionLost",
      })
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
