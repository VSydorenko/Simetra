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
  inputLines,
  invalid,
  noRight,
  referenceViolations,
  rowJson,
} from "./catalog-command/units"
import {
  derived,
  mainTableOf,
  writesByCommandContract,
  type AccessContract,
  type QualifiedName,
  type RightsContract,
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
  /** Носій скоупу; немає — регістр нескоуплений. */
  carrier?: PhysicalColumn
  period?: PhysicalColumn
  /** Ключ запису в порядку обмеження бази: носій, виміри, період. */
  key: PhysicalColumn[]
  /** Ресурси й реквізити. */
  fields: PhysicalColumn[]
  references: CommandReference[]
}

/**
 * Контракти ядер набору записів — за тими самими фактами, що й гранти ролі
 * команд: форма ядра з реєстру видів, грант (`AccessContract.command`) і дія із
 * записом. Викликається на моделі без помилок.
 */
export function registerWriteContracts(input: {
  access: readonly AccessContract[]
  rights: readonly RightsContract[]
  physical: PhysicalSnapshot
  objects: readonly ParsedObject[]
  attributeCase: AttributeCase
}): RegisterWriteContract[] {
  const objects = new Map(input.objects.map((o) => [o.id ?? "", o]))
  const rights = new Map(input.rights.map((r) => [r.objectId, r]))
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
          ...(carrier[0] === undefined ? {} : { carrier: carrier[0] }),
          ...(period[0] === undefined ? {} : { period: period[0] }),
          key,
          fields,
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
 * запису регістра §5.4). `SECURITY INVOKER`: кожне читання проходить RLS і
 * гранти ролі команд, ядро лише дає кодовану відмову раніше за сиру.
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
  const rights = new Map(input.rights.map((r) => [r.objectId, r]))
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

function writeFunction(
  contract: RegisterWriteContract,
  rights: RightsContract,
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

  const element = (array: RecordArray) => `(${local(array)}[i.n])`

  /** Повтор ключа: порожній вимір дорівнює порожньому, як в обмеженні бази. */
  const repeatedKey = (place: string, array: RecordArray) => {
    const partition =
      key.length === 0
        ? ""
        : `PARTITION BY ${key.map((c) => `${element(array)}.${q(c.name)}`).join(", ")} `
    return [
      `SELECT d.n INTO v_index FROM (SELECT i.n, row_number() OVER (${partition}ORDER BY i.n) AS nth FROM generate_subscripts(${local(array)}, 1) AS i(n)) d WHERE d.nth > 1 ORDER BY d.n LIMIT 1;`,
      ...ifThen("v_index IS NOT NULL", [
        invalid(`${sqlLiteral(`${place}.`)} || (v_index - 1)`),
      ]),
    ]
  }

  /**
   * Записи двох масивів, зіставлені за ключем: рядок на ключ, `a` і `b` —
   * номери записів чи `NULL`. Групування, а не з'єднання: `NULL` ключа збігся б
   * лише умовою з `OR`, а вона дає порівняння кожного з кожним.
   */
  const pairs = (a: RecordArray, b: RecordArray) => {
    const side = (array: RecordArray, name: string) =>
      `SELECT ${[`'${name}' AS side`, "i.n", ...key.map((c, k) => `${element(array)}.${q(c.name)} AS k${k}`)].join(", ")} FROM generate_subscripts(${local(array)}, 1) AS i(n)`
    const group =
      key.length === 0
        ? ""
        : ` GROUP BY ${key.map((_, k) => `s.k${k}`).join(", ")}`
    return `(SELECT max(s.n) FILTER (WHERE s.side = 'a') AS a, max(s.n) FILTER (WHERE s.side = 'b') AS b FROM (${side(a, "a")} UNION ALL ${side(b, "b")}) s${group}) p`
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
      `EXISTS (SELECT 1 FROM generate_subscripts(${local(array)}, 1) AS i(n) WHERE (${rightsCheck(rights, action, table, element(array), dml)}) IS NOT TRUE)`,
      [noRight]
    )

  /** Рівність колонки ключа, що йде за індексом і для порожнього виміру. */
  const same = (c: PhysicalColumn, row: string) => {
    const column = `r.${q(c.name)}`
    const value = `${local(row)}.${q(c.name)}`
    return c.notNull
      ? `${column} = ${value}`
      : `(${column} = ${value} OR (${column} IS NULL AND ${value} IS NULL))`
  }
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

  const scopeRight = rowFreeGrants(rights, "write", table)
    .map((condition) => `(${renderCondition(condition, "v_filter")})`)
    .join(" OR ")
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
            ? same(c, "v_filter")
            : `(NOT ${FILTER} ? ${sqlLiteral(c.name)} OR ${same(c, "v_filter")})`
        )
      )};`,
    ]),
    "ELSE",
    ...indent([
      "FOREACH v_row IN ARRAY v_rows LOOP",
      ...indent([
        `SELECT r.* INTO v_old FROM ${t} r${where(key.map((c) => same(c, "v_row")))};`,
        ...ifThen("FOUND", ["v_olds := array_append(v_olds, v_old);"]),
      ]),
      "END LOOP;",
    ]),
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
          ]),
    ]),
    "END LOOP;",
  ])

  const oldValue = (c: string) => `(${local("v_olds")}[p.b]).${q(c)}`
  const keyNames = new Set(names(key))
  /**
   * Значення запису після зміни, тією самою формою, що в рядка ТЧ: неназване
   * поле наявного запису лишається, нового — дістає типове. Пара судиться
   * цілою: вхід може назвати лише одну її колонку.
   */
  const newValue = (c: string) => {
    const value = `(${local("v_rows")}[p.a]).${q(c)}`
    return keyNames.has(c)
      ? value
      : `(CASE WHEN (${RECORDS} -> (p.a - 1)) ? ${sqlLiteral(c)} THEN ${value} WHEN p.b IS NOT NULL THEN ${oldValue(c)} ELSE ${defaultOf(table, c)} END)`
  }
  // Без старого запису його значення порожні, тож новим є кожне. Один оператор
  // на колонку, а не на запис: права на ціль під RLS тоді рахуються раз.
  const checkReferences = references
    .flatMap((reference) => [
      // Ідентифікатор без виду спільна перевірка вважає порожнім посиланням, а
      // ні CHECK, ні FK половини пари не тримають.
      ...(reference.form === "pair" && !reference.array
        ? [
            {
              column: reference.typeColumn,
              condition: `${newValue(reference.typeColumn)} IS NULL AND ${newValue(reference.idColumn)} IS NOT NULL AND (${oldValue(reference.typeColumn)} IS NOT NULL OR ${newValue(reference.idColumn)} IS DISTINCT FROM ${oldValue(reference.idColumn)})`,
            },
          ]
        : []),
      ...referenceViolations(reference, {
        value: newValue,
        old: oldValue,
        ...(carrier === undefined
          ? {}
          : {
              scope: `(${local("v_rows")}[p.a]).${q(carrier.name)}`,
              ...(carrier.origin.scopeKindId === undefined
                ? {}
                : { scopeKindId: carrier.origin.scopeKindId }),
            }),
      }),
    ])
    .flatMap(({ column, condition }) => [
      `SELECT p.a INTO v_index FROM ${pairs("v_rows", "v_olds")} WHERE p.a IS NOT NULL AND ${condition} ORDER BY p.a LIMIT 1;`,
      ...ifThen("v_index IS NOT NULL", [
        invalid(
          `${sqlLiteral(`${E.invalid.records}.`)} || (v_index - 1) || ${sqlLiteral(`.${column}`)}`
        ),
      ]),
    ])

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
      // Право судить ключ, а не наявність: відповідь для зайнятого ключа та
      // сама, що для вільного.
      ...indent(judge("v_rows", "append", "insert")),
      "ELSE",
      ...indent([
        // До читання: порожня заміна інакше відповіла б і тому, хто права
        // запису не має зовсім.
        ...ifThen(`(${scopeRight}) IS NOT TRUE`, [noRight]),
        ...readVisible,
        ...judge("v_olds", "write", "update"),
        ...judge("v_rows", "write", "update"),
        // Після права: розбіжність не видає змісту тому, хто запису змінити не
        // може.
        ...checkExpected,
      ]),
      "END IF;",
      ...checkReferences,
    ],
    "void"
  )
}
