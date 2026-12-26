import {
  COMMAND_CORE_ERRORS,
  KIND_REGISTRY,
  REGISTER_WRITE_ISOLATION_ERROR,
  ZERO_UUID,
  quoteIdent,
  type AttributeCase,
  type InformationRegister,
  type ObjectTable,
  type PhysicalColumn,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  registerChannelAccess,
  registerInvalidate,
  tenantBoundary,
} from "./access-units"
import {
  RECORD_SET_LABELS,
  referenceResolver,
  type CommandReference,
} from "./catalog-command/contracts"
import { rightsCheck } from "./catalog-command/rights-check"
import {
  bodyRequires,
  conflict,
  contextGuard,
  coreFunction,
  defaultOf,
  fieldsDiffer,
  forbidden,
  inputLines,
  invalid,
  noRight,
  actBranches,
  referenceViolations,
  rowJson,
} from "./catalog-command/units"
import {
  derived,
  mainTableOf,
  writesByCommandContract,
  type AccessContract,
  type QualifiedName,
  type RegisterContract,
  tableRights,
  type RightsContract,
  type TableRightsContract,
} from "./contracts"
import { compareStrings } from "./diagnostics"
import { ifThen, indent, local, readCommittedOnly } from "./plpgsql-text"
import { recordMoment } from "./record-period"
import { uuidLiteral } from "./rights/functions"
import { renderCondition, rowFreeGrants } from "./rights/predicates"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import type { PlpgsqlParser } from "./sql/plpgsql"
import { generatedUnit, type SqlUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"
import { sqlLiteral } from "./stages/model"
import { recordColumnsOf } from "./standard-column"

/**
 * Простір advisory-замків заміни набору записів: `0x53494D52` («SIMR»). Другий
 * ключ — хеш набору, тож простір окремий від ієрархії, запрошень і
 * застосування схеми.
 */
export const REGISTER_WRITE_LOCK_SPACE = 0x53494d52

/** Ядро набору записів одного регістра. */
export interface RegisterWriteContract {
  objectId: string
  kindLabel: string
  table: ObjectTable
  function: QualifiedName
  /** Регістр з файлу: його періодичність обрізає момент запису. */
  register: ParsedObject
  /** Скоуп каналу змін регістра (`registerChannelAccess`). */
  channelScope: AccessContract["scope"]
  /** Носій скоупу; немає — регістр нескоуплений. */
  carrier?: PhysicalColumn
  period?: PhysicalColumn
  /** Ключ запису в порядку обмеження бази: носій, виміри, період. */
  key: PhysicalColumn[]
  /** Ресурси й реквізити. */
  fields: PhysicalColumn[]
  /** Обмеження бази над ключем: лише його `23505` — гонка двох записів. */
  keyConstraint: string
  references: CommandReference[]
}

/**
 * Контракти ядер набору записів — за тими самими фактами, що й гранти ролі
 * команд: форма ядра з реєстру видів, грант (`AccessContract.command`) і дія із
 * записом. Викликається на моделі без помилок.
 */
export function registerWriteContracts(input: {
  access: readonly AccessContract[]
  registers: readonly RegisterContract[]
  rights: readonly RightsContract[]
  physical: PhysicalSnapshot
  objects: readonly ParsedObject[]
  attributeCase: AttributeCase
}): RegisterWriteContract[] {
  const objects = new Map(input.objects.map((o) => [o.id ?? "", o]))
  const rights = new Map(tableRights(input.rights).map((r) => [r.objectId, r]))
  const channels = new Map(
    input.registers.map((r) => [
      r.registerId,
      registerChannelAccess(input.access, r),
    ])
  )
  const reference = referenceResolver(input.objects, input.physical)
  return input.access
    .flatMap((access): RegisterWriteContract[] => {
      const register = objects.get(access.objectId)
      const right = rights.get(access.objectId)
      const table = mainTableOf(input.physical, access.objectId)
      if (
        access.command === undefined ||
        register === undefined ||
        right === undefined ||
        table === undefined ||
        table.schema !== access.table.schema ||
        table.name !== access.table.name ||
        KIND_REGISTRY[register.kind].commandKernel?.(register.data) !==
          "recordSet" ||
        !writesByCommandContract(right)
      )
        return []
      const channel = channels.get(access.objectId)
      if (channel === undefined)
        throw new Error(`internal: no channel access on ${table.name}`)
      const { carrier, period, key, fields } = recordColumnsOf(
        register,
        table,
        input.attributeCase
      )
      const data = register.data as InformationRegister
      return [
        {
          objectId: access.objectId,
          kindLabel: right.kindLabel,
          table,
          function: derived(table, RECORD_SET_LABELS.write),
          register,
          channelScope: channel.scope,
          ...(carrier[0] === undefined ? {} : { carrier: carrier[0] }),
          ...(period[0] === undefined ? {} : { period: period[0] }),
          key,
          fields,
          keyConstraint: keyConstraintOf(table, key),
          // Скоуп цілі судить саме ядро: `ON CONFLICT DO NOTHING` пропускає FK
          // для зайнятого ключа, тож відмова складеного FK видавала б, чи ключ
          // вільний.
          references: reference
            .attributes(
              [...data.dimensions, ...data.resources, ...data.attributes],
              table
            )
            .map((r) => (r.form === "single" ? { ...r, scopeHeld: false } : r)),
        },
      ]
    })
    .sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

/** `UNIQUE` над колонками ключа; в одинака ключ — сам первинний. */
function keyConstraintOf(
  table: ObjectTable,
  key: readonly PhysicalColumn[]
): string {
  const names = new Set(key.map((c) => c.name))
  const constraint =
    table.uniques.find(
      (u) =>
        u.columns.length === names.size && u.columns.every((c) => names.has(c))
    ) ?? table.primaryKey
  if (constraint === undefined)
    throw new Error(`internal: no key constraint on ${table.name}`)
  return constraint.name
}

const q = quoteIdent
const relation = (t: QualifiedName) => `${q(t.schema)}.${q(t.name)}`
const E = COMMAND_CORE_ERRORS

/** Параметри ядра безіменні: ім'я збіглося б з полем застосунку. */
const FILTER = "$1"
const RECORDS = "$2"
const EXPECTED = "$3"
const MODE = "$4"

/**
 * Генератор ядра `<регістр>_write(filter, records, expected, mode)` (спека
 * запису регістра §5.4). `SECURITY INVOKER`: право на запис тримають RLS і
 * гранти ролі команд, а ядро лише дає кодовану відмову раніше за сиру. Межі
 * самої операції тримає тільки ядро: скоуп і ключ із `filter`, режим,
 * `expected`, посилання — жодна політика їх не звіряє.
 */
export function buildRegisterWriteUnits(input: {
  writes: readonly RegisterWriteContract[]
  rights: readonly RightsContract[]
  timezone: string
  module: string
  physical: PhysicalSnapshot
  /** Одиниці інших генераторів: функції, які кличе тіло, — ребра `requires`. */
  units: readonly Pick<SqlUnit, "class" | "identity">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}): SqlUnit[] {
  const rights = new Map(tableRights(input.rights).map((r) => [r.objectId, r]))
  return input.writes.flatMap((contract) => {
    const sql = writeFunction(
      contract,
      rights.get(contract.objectId)!,
      input.timezone
    )
    const unit = (text: string): SqlUnit => ({
      ...generatedUnit(text, contract.table.schema, input.parse),
      ownerObjectId: contract.objectId,
      module: input.module,
      generator: "catalogCommand",
    })
    return [
      { ...unit(sql), requires: bodyRequires(sql, input) },
      ...executeGrants(
        `${relation(contract.function)}(jsonb, jsonb, jsonb, text)`,
        ["command"]
      ).map(unit),
    ]
  })
}

/** Масиви записів ядра: вхід, видимі записи кроку 4, очікувані. */
type RecordArray = "v_rows" | "v_olds" | "v_exps"
/** Масиви змін кроку 8. */
type ChangeArray = "v_deletes" | "v_updates" | "v_inserts"

function writeFunction(
  contract: RegisterWriteContract,
  rights: TableRightsContract,
  timezone: string
): string {
  const { table, key, fields, carrier, period, references } = contract
  const t = relation(table)
  const label = sqlLiteral(contract.kindLabel)
  const names = (columns: readonly PhysicalColumn[]) =>
    columns.map((c) => c.name)

  /** Період обрізається до порівняння ключів: два моменти дня — один ключ. */
  const truncated = (row: string) =>
    period === undefined
      ? []
      : [
          `${row}.${q(period.name)} := ${recordMoment(contract.register, `${row}.${q(period.name)}`, timezone)};`,
        ]

  /** Записи аргументу `param` у масив: приведення, ключ з `filter`, період. */
  const readRows = (param: string, place: string, into: RecordArray) => {
    const path = `${sqlLiteral(`${place}.`)} || (v_index - 1)`
    return [
      ...ifThen(`jsonb_typeof(${param}) IS DISTINCT FROM 'array'`, [
        invalid(sqlLiteral(place)),
      ]),
      `FOR v_item, v_index IN SELECT x.e, x.n FROM jsonb_array_elements(${param}) WITH ORDINALITY AS x(e, n) ORDER BY x.n LOOP`,
      ...indent([
        ...inputLines({
          table,
          param: "v_item",
          target: "v_row",
          shape: { path },
          keys: names([...key, ...fields]),
          tabular: false,
          // Ключ, який уже дав `filter`, запис не повторює: інакше він вийшов
          // би за межі набору, зокрема в чужий скоуп.
          guard: [
            `SELECT k.k INTO v_key FROM jsonb_object_keys(${FILTER}) AS k(k) WHERE v_item ? k.k ORDER BY k.k LIMIT 1;`,
            ...ifThen("v_key IS NOT NULL", [
              invalid(`${path} || '.' || v_key`),
            ]),
          ],
          fail: invalid,
        }),
        ...key.flatMap((c) =>
          c === carrier
            ? [`v_row.${q(c.name)} := v_filter.${q(c.name)};`]
            : ifThen(`${FILTER} ? ${sqlLiteral(c.name)}`, [
                `v_row.${q(c.name)} := v_filter.${q(c.name)};`,
              ])
        ),
        ...truncated("v_row"),
        `${into} := array_append(${into}, v_row);`,
      ]),
      "END LOOP;",
      ...repeatedKey(place, into),
    ]
  }

  /**
   * Масив рядками: `n` — номер, `o` — запис. Елемент за індексом (`v[i]`)
   * Postgres шукає від початку масиву, тож набір ішов би за квадратом. Номер дає
   * `row_number`, а не `WITH ORDINALITY`: його колонка `ordinality` збіглася б
   * з однойменним полем застосунку. Умова `NOT EXISTS` завжди істинна, але
   * називає таблицю: без таблиці в операторі її зміна не скидає плану, і тепла
   * сесія читала б поля запису за старою формою.
   */
  const numbered = (array: RecordArray | ChangeArray) =>
    `(SELECT (row_number() OVER ())::int AS n, u.*::${t} AS o FROM unnest(${local(array)}) AS u WHERE NOT EXISTS (SELECT 1 FROM ${t} WHERE false))`

  /** Повтор ключа: порожній вимір дорівнює порожньому, як в обмеженні бази. */
  const repeatedKey = (place: string, array: RecordArray) => {
    const partition =
      key.length === 0
        ? ""
        : `PARTITION BY ${key.map((c) => `(i.o).${q(c.name)}`).join(", ")} `
    return [
      `SELECT d.n INTO v_index FROM (SELECT i.n, row_number() OVER (${partition}ORDER BY i.n) AS nth FROM ${numbered(array)} i) d WHERE d.nth > 1 ORDER BY d.n LIMIT 1;`,
      ...ifThen("v_index IS NOT NULL", [
        invalid(`${sqlLiteral(`${place}.`)} || (v_index - 1)`),
      ]),
    ]
  }

  /**
   * Записи двох масивів, зіставлені за ключем: рядок на ключ, `a` і `b` —
   * номери записів чи `NULL`. Групування, а не з'єднання: `NULL` ключа збігся б
   * лише умовою з `OR`, а вона дає порівняння кожного з кожним. `HAVING` — для
   * порожнього ключа: агрегат без групування дає рядок і над порожнім входом, а
   * пара з двох `NULL` стала б видаленням запису, якого ніхто не читав.
   */
  const pairs = (a: RecordArray, b: RecordArray) => {
    const side = (array: RecordArray, name: string) =>
      `SELECT ${[`'${name}' AS side`, "i.n", ...key.map((c, k) => `(i.o).${q(c.name)} AS k${k}`)].join(", ")} FROM ${numbered(array)} i`
    const group =
      key.length === 0
        ? ""
        : ` GROUP BY ${key.map((_, k) => `s.k${k}`).join(", ")}`
    return `(SELECT max(s.n) FILTER (WHERE s.side = 'a') AS a, max(s.n) FILTER (WHERE s.side = 'b') AS b FROM (${side(a, "a")} UNION ALL ${side(b, "b")}) s${group} HAVING count(*) > 0) p`
  }

  /**
   * Право дії над кожним записом масиву одним оператором: множини прав
   * некорельовані, тож рахуються раз, а не на запис.
   */
  const judge = (
    array: RecordArray,
    action: string,
    dml: "insert" | "update"
  ) =>
    ifThen(
      `EXISTS (SELECT 1 FROM unnest(${local(array)}) AS i WHERE (${rightsCheck(rights, action, table, "i", dml)}) IS NOT TRUE)`,
      [noRight]
    )

  /** Умова ключа, який назвав `filter`: іде за індексом і для порожнього. */
  const inFilter = (c: PhysicalColumn) => {
    const column = `r.${q(c.name)}`
    const value = `${local("v_filter")}.${q(c.name)}`
    return c.notNull
      ? `${column} = ${value}`
      : `(${column} = ${value} OR (${column} IS NULL AND ${value} IS NULL))`
  }
  /** Колонки ключа, які бувають порожніми, кожна зі своїм прапорцем. */
  const nullable = key
    .filter((c) => !c.notNull)
    .map((c, k) => ({ name: c.name, flag: `v_empty${k}` }))
  /**
   * Оператор над набором за ключем — раз на кожне поєднання порожніх вимірів,
   * яке є в `array`. Умова `=` чи `IS NULL` в одному операторі не дає ні
   * з'єднання, ні індексу за всім ключем; прапорець у плані зі сталими
   * (`force_custom_plan`) згортає її до однієї з двох.
   */
  const perPattern = (
    array: RecordArray | ChangeArray,
    lines: readonly string[]
  ) =>
    nullable.length === 0
      ? [...lines]
      : [
          `FOR v_pattern IN SELECT DISTINCT ${nullable.map((c, k) => `v.${q(c.name)} IS NULL AS e${k}`).join(", ")} FROM unnest(${local(array)}) AS v ORDER BY ${nullable.map((_, k) => k + 1).join(", ")} LOOP`,
          ...indent([
            ...nullable.map((c, k) => `${c.flag} := v_pattern.e${k};`),
            ...lines,
          ]),
          "END LOOP;",
        ]
  /** Умова ключа поточного поєднання; `v` — вираз запису набору. */
  const byKey = (v: string) => [
    ...key.map((c) => {
      const column = `r.${q(c.name)}`
      const equal = `${column} = ${v}.${q(c.name)}`
      const flag = nullable.find((n) => n.name === c.name)?.flag
      return flag === undefined
        ? equal
        : `((NOT ${local(flag)} AND ${equal}) OR (${local(flag)} AND ${column} IS NULL))`
    }),
    ...nullable.map((c) => `(${v}.${q(c.name)} IS NULL) = ${local(c.flag)}`),
  ]
  const where = (conditions: readonly string[]) =>
    conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`

  const readFilter = [
    ...inputLines({
      table,
      param: FILTER,
      target: "v_filter",
      shape: { path: sqlLiteral(E.invalid.filter) },
      keys: names(key),
      tabular: false,
      ...(carrier === undefined ? {} : { key: carrier.name }),
      fail: invalid,
    }),
    ...truncated("v_filter"),
  ]

  const readExpected = ifThen(`${EXPECTED} IS NOT NULL`, [
    // Режим не читає наявних записів, тож звірку мовчки пропустив би.
    ...ifThen(`${MODE} = 'keepExisting'`, [
      invalid(sqlLiteral(E.invalid.expected)),
    ]),
    ...readRows(EXPECTED, E.invalid.expected, "v_exps"),
    // Поза межами операції: заміна бере весь `filter`, решта — ключі `records`.
    ...ifThen(`${MODE} = 'merge'`, [
      `SELECT p.b INTO v_index FROM ${pairs("v_rows", "v_exps")} WHERE p.a IS NULL AND p.b IS NOT NULL ORDER BY p.b LIMIT 1;`,
      ...ifThen("v_index IS NOT NULL", [
        invalid(`${sqlLiteral(`${E.invalid.expected}.`)} || (v_index - 1)`),
      ]),
    ]),
    // Запис змінюється — названі ті самі поля; видаляється — усі.
    ...(fields.length === 0
      ? []
      : [
          `SELECT p.b, f.f INTO v_index, v_key FROM ${pairs("v_rows", "v_exps")} CROSS JOIN unnest(ARRAY[${fields.map((c) => sqlLiteral(c.name)).join(", ")}]::text[]) AS f(f) WHERE p.b IS NOT NULL AND NOT (${EXPECTED} -> (p.b - 1)) ? f.f AND (p.a IS NULL OR (${RECORDS} -> (p.a - 1)) ? f.f) ORDER BY p.b, f.f LIMIT 1;`,
          ...ifThen("v_index IS NOT NULL", [
            invalid(
              `${sqlLiteral(`${E.invalid.expected}.`)} || (v_index - 1) || '.' || v_key`
            ),
          ]),
        ]),
  ])

  /**
   * Право режиму хоч в одному обсязі скоупу з `filter`, зокрема лише за
   * виміром: суд над записами порожнього виклику не відмовляє нікому. Разом із
   * межею тенанта: функція множини застосунку може прибрати скоуп, у якому
   * право лишилось, і набір тоді сховано. Кожна політика запису має ту саму
   * межу, тож законному запису вона не відмовляє.
   */
  const scopeRight = (action: string) => {
    const held = rowFreeGrants(rights, action, table)
      .map((condition) => `(${renderCondition(condition, "v_filter")})`)
      .join(" OR ")
    const scope = contract.channelScope
    return [
      ...(scope === undefined
        ? []
        : ifThen(`(${tenantBoundary(scope, "v_filter")}) IS NOT TRUE`, [
            noRight,
          ])),
      ...ifThen(`(${held}) IS NOT TRUE`, [noRight]),
    ]
  }
  // `trim_scale`: `1.0` і `1.00` рівні, а їхній текст — ні.
  const lockValues = key.flatMap((c) => {
    const value = `v_filter.${q(c.name)}`
    return [
      c.type === "numeric" ? `trim_scale(${value})` : value,
      `${FILTER} ? ${sqlLiteral(c.name)}`,
    ]
  })
  const lock = `PERFORM pg_advisory_xact_lock(${REGISTER_WRITE_LOCK_SPACE}, hashtext(jsonb_build_array(${[uuidLiteral(contract.objectId), ...lockValues].join(", ")})::text));`

  const readVisible = [
    `IF ${MODE} = 'replace' THEN`,
    ...indent([
      // Замок до читання: заміна, що чекала, бачить набір уже після попередньої.
      lock,
      `SELECT coalesce(array_agg(r.*), '{}') INTO v_olds FROM ${t} r${where(
        key.map((c) =>
          c === carrier
            ? inFilter(c)
            : `(NOT ${FILTER} ? ${sqlLiteral(c.name)} OR ${inFilter(c)})`
        )
      )};`,
      // Право, відкликане під час чекання на замок, ховає весь набір, і порожня
      // заміна мовчки не видалила б нічого. Суд після читання: замок набору не
      // спиняє того, хто відкликає право.
      ...scopeRight("write"),
    ]),
    "ELSE",
    ...indent(
      perPattern("v_rows", [
        `SELECT coalesce(array_agg(r.*), '{}') INTO v_part FROM unnest(${local("v_rows")}) AS v CROSS JOIN ${t} r${where(byKey("v"))};`,
        "v_olds := v_olds || v_part;",
      ])
    ),
    "END IF;",
  ]

  const differ = fieldsDiffer(table, names(fields), {
    named: `(${EXPECTED} -> (v_pair.b - 1))`,
    expected: "v_expected",
    current: "v_current",
  })
  const checkExpected = ifThen(`${EXPECTED} IS NOT NULL`, [
    `FOR v_pair IN SELECT p.a, p.b FROM ${pairs("v_olds", "v_exps")} LOOP`,
    ...indent([
      ...ifThen("(v_pair.a IS NULL) <> (v_pair.b IS NULL)", [
        conflict(E.conflict.fields),
      ]),
      ...(fields.length === 0
        ? []
        : [
            "v_old := v_olds[v_pair.a];",
            "v_row := v_exps[v_pair.b];",
            `v_current := ${rowJson(table, "v_old")};`,
            `v_expected := ${rowJson(table, "v_row")};`,
            ...ifThen(differ, [conflict(E.conflict.fields)]),
            `v_seen[v_pair.a] := jsonb_build_object('named', ${EXPECTED} -> (v_pair.b - 1), 'row', v_expected);`,
          ]),
    ]),
    "END LOOP;",
  ])

  const named = (item: string, c: string) => `${item} ? ${sqlLiteral(c)}`
  /**
   * Зміни набору: що видалити, змінити й вставити. Запис стає станом після
   * зміни (неназване поле наявного лишається, нового — дістає типове) раз на
   * все ядро: посилання судяться за тим самим значенням, яке пише DML,
   * зокрема й за типовим `random` чи `now`. Запис, чиї названі поля вже такі,
   * до набору змін не входить.
   */
  const planChanges = [
    `FOR v_pair IN SELECT p.a, p.b FROM ${pairs("v_rows", "v_olds")} ORDER BY p.a, p.b LOOP`,
    ...indent([
      "v_old := v_olds[v_pair.b];",
      "IF v_pair.a IS NULL THEN",
      ...indent([
        "v_deletes := array_append(v_deletes, v_old);",
        ...(fields.length === 0
          ? []
          : [
              "v_delete_facts := array_append(v_delete_facts, jsonb_build_object('seen', v_seen[v_pair.b]));",
            ]),
        "CONTINUE;",
      ]),
      "END IF;",
      "v_row := v_rows[v_pair.a];",
      ...(fields.length === 0
        ? []
        : [
            `v_item := ${RECORDS} -> (v_pair.a - 1);`,
            ...fields.flatMap(({ name }) =>
              ifThen(`NOT ${named("v_item", name)}`, [
                `v_row.${q(name)} := CASE WHEN v_pair.b IS NULL THEN ${defaultOf(table, name)} ELSE v_old.${q(name)} END;`,
              ])
            ),
            "v_rows[v_pair.a] := v_row;",
          ]),
      ...ifThen("v_pair.b IS NULL", [
        "v_inserts := array_append(v_inserts, v_row);",
        "CONTINUE;",
      ]),
      ...(fields.length === 0
        ? []
        : [
            `v_current := ${rowJson(table, "v_old")};`,
            `v_expected := ${rowJson(table, "v_row")};`,
            ...ifThen(
              fieldsDiffer(table, names(fields), {
                named: "v_item",
                expected: "v_expected",
                current: "v_current",
              }),
              [
                "v_updates := array_append(v_updates, v_row);",
                "v_update_facts := array_append(v_update_facts, jsonb_build_object('item', v_item, 'seen', v_seen[v_pair.b]));",
              ]
            ),
          ]),
    ]),
    "END LOOP;",
  ]
  // Без старого запису його значення порожні, тож новим є кожне. Один оператор
  // на колонку, а не на запис: права на ціль під RLS тоді рахуються раз.
  const checkReferences = references.flatMap((reference) =>
    actBranches(reference, (hidden) =>
      referenceViolations(reference, {
        hidden,
        value: (c) => `(x.o).${q(c)}`,
        old: (c) => `(y.o).${q(c)}`,
        ...(carrier === undefined
          ? {}
          : {
              scope: `(x.o).${q(carrier.name)}`,
              ...(carrier.origin.scopeKindId === undefined
                ? {}
                : { scopeKindId: carrier.origin.scopeKindId }),
            }),
      }).flatMap(({ column, condition }) => [
        `SELECT p.a INTO v_index FROM ${pairs("v_rows", "v_olds")} JOIN ${numbered("v_rows")} x ON x.n = p.a LEFT JOIN ${numbered("v_olds")} y ON y.n = p.b WHERE ${condition} ORDER BY p.a LIMIT 1;`,
        ...ifThen("v_index IS NOT NULL", [
          invalid(
            `${sqlLiteral(`${E.invalid.records}.`)} || (v_index - 1) || ${sqlLiteral(`.${column}`)}`
          ),
        ]),
      ])
    )
  )

  /**
   * Поле, назване саме чи другою колонкою своєї пари: пара пишеться цілою, як
   * її судила перевірка посилань.
   */
  const touched = ({ name }: PhysicalColumn) => {
    const pair = references.flatMap((r) =>
      r.form !== "single" && [r.typeColumn, r.idColumn].includes(name)
        ? [r.typeColumn, r.idColumn]
        : []
    )
    return (pair.length === 0 ? [name] : pair)
      .map((c) => named("(v.f -> 'item')", c))
      .join(" OR ")
  }
  /** Набір змін рядками; `f` — вхід і очікуване того самого запису. */
  const changes = (array: "v_deletes" | "v_updates") =>
    fields.length === 0
      ? `${numbered(array)} v`
      : `(SELECT z.n, z.o, ${local("v_facts")} -> (z.n - 1) AS f FROM ${numbered(array)} z) v`
  const changeKey = byKey("(v.o)")
  /**
   * Звірка ще раз у самому DML: Postgres повторює умову над рядком, який
   * дочекався чужого запису, тож чужа зміна після кроку 4 не стирається.
   * `OFFSET 0` лишає образ рядка одним обчисленням на всі поля.
   */
  const asExpected =
    fields.length === 0
      ? "true"
      : `(${EXPECTED} IS NULL OR (SELECT (${fieldsDiffer(table, names(fields), {
          named: "(v.f -> 'seen' -> 'named')",
          expected: "(v.f -> 'seen' -> 'row')",
          current: "c.j",
        })}) IS NOT TRUE FROM (SELECT ${rowJson(table, "r", "r.*")} AS j OFFSET 0) c))`

  const skipped = forbidden(E.forbidden.skipped)
  const race = `RAISE EXCEPTION USING ERRCODE = '${E.recordSetRace.errcode}', MESSAGE = '${E.recordSetRace.message}';`
  /**
   * Чому DML не торкнувся запису. Видимий і відповідний умові пропустив
   * обробник або щойно відкликане право: автоматичний повтор оболонки команди
   * цього не змінить, тож код не повторний, а перечитати запис і повторити має
   * той, хто кличе (`COMMAND_CORE_ERRORS.forbidden.skipped`). Невидимий чи
   * змінений — гонка, яку повтор оболонки розсудить із кроку 4.
   */
  const missed = (
    array: "v_deletes" | "v_updates",
    only: readonly string[] = []
  ) => [
    ...perPattern(array, [
      `SELECT bool_or(${asExpected}) INTO v_match FROM ${changes(array)} CROSS JOIN ${t} r${where([...changeKey, ...only])};`,
      ...ifThen("v_match", [skipped]),
    ]),
    race,
  ]

  const remove = ifThen("cardinality(v_deletes) > 0", [
    ...(fields.length === 0 ? [] : ["v_facts := to_jsonb(v_delete_facts);"]),
    ...perPattern("v_deletes", [
      `DELETE FROM ${t} r USING ${changes("v_deletes")}${where([...changeKey, asExpected])};`,
      "GET DIAGNOSTICS v_count = ROW_COUNT;",
      "v_deleted := v_deleted + v_count;",
    ]),
    // Зниклий запис — теж гонка: так само виглядає запис, який сховало щойно
    // відкликане право читання, а він на місці.
    ...ifThen("v_deleted < cardinality(v_deletes)", missed("v_deletes")),
  ])
  const update =
    fields.length === 0
      ? []
      : ifThen("cardinality(v_updates) > 0", [
          "v_facts := to_jsonb(v_update_facts);",
          ...perPattern("v_updates", [
            `WITH w AS (UPDATE ${t} r SET ${fields.map((c) => `${q(c.name)} = CASE WHEN ${touched(c)} THEN (v.o).${q(c.name)} ELSE r.${q(c.name)} END`).join(", ")} FROM ${changes("v_updates")}${where([...changeKey, asExpected])} RETURNING v.n) SELECT coalesce(array_agg(w.n), '{}') INTO v_numbers FROM w;`,
            "v_updated := v_updated || v_numbers;",
          ]),
          ...ifThen("cardinality(v_updated) < cardinality(v_updates)", [
            // Записані вже мають нові значення й умові більше не судді.
            ...missed("v_updates", [`v.n <> ALL (${local("v_updated")})`]),
          ]),
        ])
  const columns = [...key, ...fields]
  const insertRows = `INSERT INTO ${t}${columns.length === 0 ? "" : ` (${columns.map((c) => q(c.name)).join(", ")})`} SELECT ${columns.map((c) => `v.${q(c.name)}`).join(", ")} FROM unnest(${local("v_inserts")}) AS v`
  const insert = [
    `IF ${MODE} = 'keepExisting' THEN`,
    // Без цілі конфлікту й `RETURNING`: вони вимагали б права читання.
    `  ${insertRows} ON CONFLICT DO NOTHING;`,
    "ELSE",
    ...indent([
      `${insertRows};`,
      "GET DIAGNOSTICS v_inserted = ROW_COUNT;",
      ...ifThen("v_inserted < cardinality(v_inserts)", [skipped]),
    ]),
    "END IF;",
  ]

  // `keepExisting` шле сигнал завжди: інакше сигнал видавав би зайнятий ключ
  // тому, хто читає вужчий обсяг.
  const signal = ifThen(
    `${MODE} = 'keepExisting' OR v_deleted + cardinality(v_updated) + v_inserted > 0`,
    [
      registerInvalidate(
        contract.objectId,
        contract.channelScope,
        (scope) => `v_filter.${q(scope.carrier)}`
      ),
    ]
  )

  const guard = (action: string) =>
    contextGuard(label, action, uuidLiteral(ZERO_UUID))
  return coreFunction(
    contract.function,
    "jsonb, jsonb, jsonb, text",
    [
      // Полю змінної типу таблиці розбір тіл присвоїти не дає, а тип масиву
      // мусить мати й рядок `SELECT … INTO`: тож одні — `record`, інша — ні.
      "v_filter record;",
      "v_row record;",
      `v_old ${t};`,
      `v_rows ${t}[] := '{}';`,
      `v_olds ${t}[] := '{}';`,
      `v_exps ${t}[] := '{}';`,
      "v_item jsonb;",
      "v_index bigint;",
      "v_key text;",
      "v_pair record;",
      "v_current jsonb;",
      "v_expected jsonb;",
      // Очікуване кожного запису `v_olds`; без `expected` — порожньо.
      "v_seen jsonb[];",
      `v_part ${t}[];`,
      `v_deletes ${t}[] := '{}';`,
      `v_updates ${t}[] := '{}';`,
      `v_inserts ${t}[] := '{}';`,
      "v_delete_facts jsonb[] := '{}';",
      "v_update_facts jsonb[] := '{}';",
      "v_facts jsonb;",
      "v_pattern record;",
      ...nullable.map((c) => `${c.flag} boolean;`),
      "v_count bigint;",
      "v_numbers integer[];",
      // Записане: кількість видалених, номери змінених, кількість вставлених.
      "v_deleted bigint := 0;",
      "v_updated integer[] := '{}';",
      "v_inserted bigint := 0;",
      "v_match boolean;",
      "v_constraint text;",
    ],
    [
      ...readCommittedOnly(REGISTER_WRITE_ISOLATION_ERROR),
      `IF ${MODE} = 'keepExisting' THEN`,
      ...indent(guard("append")),
      "ELSE",
      ...indent(guard("write")),
      "END IF;",
      ...ifThen(
        `${MODE} IS NULL OR ${MODE} NOT IN ('replace', 'merge', 'keepExisting')`,
        [invalid(sqlLiteral(E.invalid.mode))]
      ),
      ...readFilter,
      ...readRows(RECORDS, E.invalid.records, "v_rows"),
      ...readExpected,
      `IF ${MODE} = 'keepExisting' THEN`,
      ...indent([
        ...scopeRight("append"),
        // Право судить ключ, а не наявність: відповідь для зайнятого ключа та
        // сама, що для вільного.
        ...judge("v_rows", "append", "insert"),
      ]),
      "ELSE",
      ...indent([
        ...scopeRight("write"),
        ...readVisible,
        ...judge("v_olds", "write", "update"),
        ...judge("v_rows", "write", "update"),
        // Після права: розбіжність не видає змісту тому, хто запису змінити не
        // може.
        ...checkExpected,
      ]),
      "END IF;",
      ...planChanges,
      ...checkReferences,
      "BEGIN",
      ...indent([...remove, ...update, ...insert]),
      "EXCEPTION WHEN unique_violation THEN",
      ...indent([
        "GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;",
        // Право на ключ уже звірено, тож зайнятий ключ — лише чужий запис після
        // кроку 4. Решта `23505` — помилка застосунку, повтор її не лікує.
        ...ifThen(`v_constraint = ${sqlLiteral(contract.keyConstraint)}`, [
          race,
        ]),
        "RAISE;",
      ]),
      "END;",
      ...signal,
    ],
    "void",
    // Узагальнений план не згортає прапорців поєднання, і набір ішов би за
    // добутком входу й таблиці, а Postgres обирає його сам після кількох
    // викликів у сесії.
    ["SET plan_cache_mode = force_custom_plan"]
  )
}
