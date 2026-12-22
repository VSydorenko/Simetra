import type { Node } from "libpg-query"
import type { CustomTable, SqlUnitClass } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import { functionSettingsOf, hasEffectiveEmptySearchPath } from "./closed-forms"
import { isBuiltin } from "./command-context"
import { declaredExpressions } from "./custom-table-sql"
import { isSecurityDefiner } from "./definer-reads"
import { unitCalls } from "./dependencies"
import { isExpressionUnit } from "./expression-calls"
import { routineBody } from "./function-body"
import { attributeNames, singleArgument } from "./heads"
import { qualifiedName } from "./identity"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { PolicyFunctions } from "./policy-functions"
import type { VerbatimUnit } from "./units"

/*
 * Виклики закритих функцій (спека декларацій функцій §5.8, ADR-0194,
 * рішення 3). Закрита схема захищає функцію політики лише від запиту, який
 * мусить назвати її ім'я. Подання, тригер чи definer-функція, що вже
 * розв'язали ім'я, виконали б її для ролі, яка схеми не бачить, тож кличуть
 * функцію політики лише дослівні політики й інші функції політик.
 */

/**
 * Де судяться виклики одиниці кожного класу: `unit` — у її дереві й тілі,
 * `block` — у блоці запиту рухів документа (сама обгортка — згенерована);
 * інакше — чому класу не судять. Повний `Record`: новий клас одиниці без
 * рішення тут не проходить перевірки типів.
 */
export const CLOSED_CALL_CLASSES: Readonly<
  Record<SqlUnitClass, "unit" | "block" | { none: string }>
> = {
  function: "unit",
  procedure: "unit",
  aggregate: "unit",
  trigger: "unit",
  view: "unit",
  materializedView: "unit",
  domain: "unit",
  publication: "unit",
  movementQuery: "block",
  policy: { none: "дозволений викликач: заради нього функція й існує" },
  grant: { none: "називає функцію ціллю, а не кличе" },
  defaultPrivileges: { none: "привілей, а не SQL, що виконується" },
  comment: { none: "називає функцію ціллю, а не кличе" },
  extension: { none: "виразів застосунку не має" },
  sequence: { none: "опції — числа" },
  sequenceOwnedBy: { none: "зв'язок власності, SQL не виконує" },
  replicaIdentity: { none: "властивість реплікації, SQL не виконує" },
  functionSettings: {
    none: "опції функції: їхній `search_path` читає суд її тіла",
  },
}

/**
 * Які некваліфіковані імена дерева судяться. `none` — шлях порожній, тож ім'я
 * розв'язується лише в `pg_catalog`. `builtin` — лише імена вбудованих: решту
 * вже відмовляє дозвільний перелік тіла чи виразу, і друга діагностика на той
 * самий виклик була б шумом. `any` — шлях сесії без іншого судді. Схеми шляху
 * не розбираються: збіг за ім'ям у будь-якій схемі (fail-closed).
 */
type Unqualified = "none" | "builtin" | "any"

interface Source {
  tree: unknown
  unqualified: Unqualified
  /**
   * Текст тіла: ім'я розв'язується під час виконання з правами викликача, тож
   * схема потребує `USAGE`. Решту зв'язано під час створення.
   */
  late?: true
}

interface FunctionTree {
  options?: { DefElem?: { defname?: string } }[]
  sql_body?: unknown
}

interface SettingsTree {
  AlterFunctionStmt?: {
    actions?: {
      DefElem?: { defname?: string; arg?: { Boolean?: { boolval?: boolean } } }
    }[]
  }
}

/**
 * Чи функція може виконуватися з правами викликача. Порядку одиниць
 * `ALTER FUNCTION` модель не знає, тож `SECURITY INVOKER` у будь-якій з них —
 * так (fail-closed). `isSecurityDefiner` за тим самим правилом бере `DEFINER`:
 * для решти читачів небезпечний саме він.
 */
function mayRunAsCaller(
  unit: VerbatimUnit,
  units: readonly VerbatimUnit[]
): boolean {
  return (
    !isSecurityDefiner(unit, units) ||
    functionSettingsOf(unit, units).some((settings) =>
      ((settings.tree as SettingsTree).AlterFunctionStmt?.actions ?? []).some(
        ({ DefElem: option }) =>
          option?.defname === "security" &&
          option.arg?.Boolean?.boolval !== true
      )
    )
  )
}

/**
 * Дерева функції чи процедури. Значення параметрів за замовчуванням і тіло
 * `BEGIN ATOMIC` Postgres зв'язує під час створення за шляхом сесії, тож
 * порожній `search_path` функції закриває лише рядкове тіло.
 */
function routineSources(
  unit: VerbatimUnit,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Source[] {
  const fn = (unit.tree as { CreateFunctionStmt: FunctionTree })
    .CreateFunctionStmt
  const { sql_body: atomic, ...signature } = fn
  const empty = hasEffectiveEmptySearchPath(unit, units)
  const shell: Source = {
    tree: {
      CreateFunctionStmt: {
        ...signature,
        options: (fn.options ?? []).filter((o) => o.DefElem?.defname !== "as"),
      },
    },
    unqualified: "builtin",
  }
  // Перелік тіла судить і `BEGIN ATOMIC` за шляхом функції: з порожнім він
  // некваліфікованого виклику не бачить.
  if (atomic !== undefined)
    return [shell, { tree: atomic, unqualified: empty ? "any" : "builtin" }]
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  const unqualified: Unqualified = empty ? "none" : "builtin"
  const statements = [
    ...body.statements.map(({ stmt }) => ({ tree: stmt, unqualified })),
    ...textSources(
      body.values.map((v) => v.text),
      parse,
      unqualified
    ),
  ]
  return [shell, ...statements.map((s) => ({ ...s, late: true as const }))]
}

/** Розібрані тексти; нерозбірний уже відмовив його власний суддя. */
function textSources(
  texts: readonly string[],
  parse: SqlParser,
  unqualified: Unqualified
): Source[] {
  return texts.flatMap((text) => {
    const parsed = parse(text)
    return parsed.ok
      ? parsed.statements.map(({ stmt }) => ({ tree: stmt, unqualified }))
      : []
  })
}

/** Закрита функція, яку кличуть: функція політики чи допоміжна функція. */
interface Callee {
  schema: string
  name: string
  target: "policy" | "helper"
  /** Збіг за іменем без схеми, яке має й вбудована: автор міг кликати її. */
  builtin: boolean
}

export interface ClosedFunctionCallsInput {
  units: readonly VerbatimUnit[]
  objects: readonly ParsedObject[]
  defaultSchema: string
  policies: PolicyFunctions
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/**
 * `sql.closed-function-call`: одна діагностика на пару «хто кличе — кого
 * кличуть».
 *
 * - Функцію політики, прийняту чи відхилену, кличе не політика й не інша
 *   функція політики. Відхилену теж: інакше автор спершу лагодив би форму, а
 *   тоді діставав другу хвилю помилок.
 * - Текст тіла функції з правами викликача поза закритою схемою кличе
 *   будь-яку функцію цієї схеми: без `USAGE` вона впала б лише під час
 *   виконання. `BEGIN ATOMIC` і значення параметрів за замовчуванням `USAGE` не
 *   потребують; definer-функцію, відкриту там за `EXECUTE`, відмовляє
 *   `sql.definer-caller-unchecked`.
 *
 * Запит рухів друге правило не судить. Його обгортка — функція з правами
 * викликача, і `EXECUTE` на неї має `PUBLIC` за типовим правилом Postgres, але
 * проведення кличе її від імені власника. Прямий виклик роллю запиту йде з
 * правами цієї ролі й падає на схемі (`posting-closed-schema.db.test.ts`).
 */
export function checkClosedFunctionCalls(
  input: ClosedFunctionCallsInput
): Diagnostic[] {
  const { units, objects, defaultSchema, policies, parse, plpgsql } = input
  if (policies.candidates.length === 0) return []
  const allowed = new Set(policies.candidates.map((u) => u.identity))
  const byName = new Map<string, VerbatimUnit[]>()
  for (const fn of policies.candidates)
    byName.set(fn.name, [...(byName.get(fn.name) ?? []), fn])
  // Процедура й агрегат ділять із функціями простір `pg_proc`.
  const helpers = new Map(
    units
      .filter(
        (u) =>
          (u.class === "function" ||
            u.class === "procedure" ||
            u.class === "aggregate") &&
          policies.closedSchemas.has(u.schema)
      )
      .map((u) => [qualifiedName(u.schema, u.name), u])
  )

  /** Кого кличуть дерева; `outside` — схема викликача для другого правила. */
  const callees = (
    sources: readonly Source[],
    outside?: string
  ): Iterable<Callee> => {
    const found = new Map<string, Callee>()
    const add = (
      { schema, name }: VerbatimUnit,
      target: Callee["target"],
      builtin = false
    ) => {
      const key = qualifiedName(schema, name)
      found.set(key, {
        schema,
        name,
        target,
        builtin: builtin || found.get(key)?.builtin === true,
      })
    }
    for (const { tree, unqualified, late } of sources) {
      for (const call of unitCalls({ tree }, parse)) {
        if (
          call.schema === undefined &&
          (unqualified === "none" ||
            (unqualified === "builtin" && !isBuiltin(call.name)))
        )
          continue
        const functions = (byName.get(call.name) ?? []).filter(
          (u) => call.schema === undefined || u.schema === call.schema
        )
        const builtin = call.schema === undefined && isBuiltin(call.name)
        for (const fn of functions) add(fn, "policy", builtin)
        const helper =
          functions.length > 0 ||
          late !== true ||
          outside === undefined ||
          call.schema === undefined ||
          call.schema === outside
            ? undefined
            : helpers.get(qualifiedName(call.schema, call.name))
        if (helper !== undefined) add(helper, "helper")
      }
      if (unqualified === "none") continue
      for (const name of attributeNames(tree))
        for (const fn of byName.get(name) ?? [])
          if (singleArgument(fn)) add(fn, "policy")
    }
    return found.values()
  }

  const report = (
    file: string,
    pointer: string,
    unit: string,
    line: number | undefined,
    found: Iterable<Callee>
  ): Diagnostic[] =>
    [...found].map(({ schema, name, target, builtin }) =>
      diagnostic("sql.closed-function-call", file, pointer, {
        schema,
        name,
        function: `${schema}.${name}`,
        unit,
        target,
        ...(builtin ? { builtin: name } : {}),
        ...(line === undefined ? {} : { line }),
      })
    )

  const ofUnits = units.flatMap((unit) => {
    if (CLOSED_CALL_CLASSES[unit.class] !== "unit") return []
    if (allowed.has(unit.identity)) return []
    const routine = unit.class === "function" || unit.class === "procedure"
    const sources = routine
      ? routineSources(unit, units, parse, plpgsql)
      : [
          {
            tree: unit.tree,
            unqualified: isExpressionUnit(unit)
              ? ("builtin" as const)
              : ("any" as const),
          },
        ]
    const invoker = routine && mayRunAsCaller(unit, units)
    return report(
      unit.file,
      "",
      unit.identity,
      unit.line,
      callees(sources, invoker ? unit.schema : undefined)
    )
  })
  const ofBlocks = objects.flatMap((object) =>
    (object.movementBlocks ?? []).flatMap((block) =>
      report(
        block.file,
        "",
        `the movement query into ${block.register}`,
        block.line,
        callees(textSources([block.sql], parse, "none"))
      )
    )
  )
  const ofTables = objects.filter(isDeclaredTable).flatMap((object) => {
    const table = object.data as CustomTable
    const name = `${table.schema ?? defaultSchema}.${table.physicalName}`
    return declaredExpressions(table).flatMap(({ pointer, text }) =>
      report(
        object.file,
        pointer,
        name,
        undefined,
        callees(textSources([`SELECT (${text})`], parse, "builtin"))
      )
    )
  })
  return [...ofUnits, ...ofBlocks, ...ofTables]
}
