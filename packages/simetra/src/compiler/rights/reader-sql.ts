/*
 * Блоки запиту SQL для класифікації читачів прав
 * (`docs/architecture/rights-administration.md` «Аналіз прав»): кожен SELECT,
 * гілка `UNION`, CTE, підзапит і `FROM`/`USING` DML — з відношеннями `FROM` та
 * умовами, що їх судять. Читає лише дерево розбору.
 */

export type Node = Record<string, unknown>

export function qualifiedName(funcname: unknown): string | undefined {
  const parts = ((funcname ?? []) as { String?: { sval?: string } }[]).map(
    (p) => p.String?.sval
  )
  if (parts.some((p) => p === undefined)) return undefined
  return parts.length === 1 ? `?.${parts[0]}` : parts.join(".")
}

/** Відношення блоку запиту: таблиця чи виклик функції в `FROM`. */
export interface Item {
  alias: string
  table?: string
  fn?: string
  /** Тіло CTE, на яке посилається ім'я без схеми. */
  cte?: Node
  /** Блок, у чиєму `FROM` стоїть відношення. */
  home?: Block
  /** Перехідна таблиця тригера: записані рядки. */
  transition?: true
  /** Перелік псевдонімів колонок функції (`AS s(a, b)`). */
  columns?: string[]
  /** Виклик функції елемента (аргументи — для виду межі). */
  call?: Node
}

/**
 * Кон'юнкт блоку й відношення, які він судить: `WHERE` і `ON` внутрішнього
 * з'єднання — усі відношення свого піддерева (`judges` немає — увесь
 * блок); `ON` зовнішнього з'єднання — лише сторону, що доповнюється `NULL`
 * (рядок збереженої сторони проходить і без умови).
 */
export interface Conjunct {
  node: unknown
  judges?: ReadonlySet<Item>
}

export interface Block {
  items: Item[]
  conjuncts: Conjunct[]
  /** Виклики функцій у списку виводу (без псевдоніма — не судяться). */
  targetCalls: string[]
  /** Охопні блоки: корельований підзапит бачить їхні відношення. */
  outer: Block[]
  /**
   * Імена, які блок зв'язує: псевдоніми кожного елемента `FROM` (таблиця,
   * функція, підзапит, `VALUES`, з'єднання, табличні функції) і колонки
   * відношень у видимості. Зовнішнє ім'я, що з ними збігається, — колонка
   * чи відношення, а не змінна.
   */
  bound: ReadonlySet<string>
  /**
   * Блок під переліком псевдонімів колонок таблиці, з'єднання чи CTE (при
   * визначенні чи вжитку): імена колонок уже не ті, що в таблиці, тож
   * відношення блоку не судяться.
   */
  renamed: boolean
}

/** Колонки відношення за ім'ям таблиці чи функції (`схема.ім'я`). */
export type ColumnsOf = (ref: {
  table?: string
  fn?: string
}) => readonly string[]

// --- Обхід дерева -------------------------------------------------------

export function walk(
  value: unknown,
  visit: (node: Node, key: string) => void
): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit)
    return
  }
  if (typeof value !== "object" || value === null) return
  for (const [key, child] of Object.entries(value as Node)) {
    if (typeof child === "object" && child !== null && !Array.isArray(child))
      visit(child as Node, key)
    walk(child, visit)
  }
}

/**
 * Блоки запиту оператора: кожен SELECT (зокрема гілки `UNION`, CTE й
 * підзапити) і `FROM`/`USING` операторів DML з охопними блоками. Ціль DML
 * не читання.
 */
export function blocks(
  statement: unknown,
  resolve: (range: Node) => string | undefined,
  columnsOf: ColumnsOf
): Block[] {
  const out: Block[] = []
  const visit = (
    value: unknown,
    key: string,
    outer: Block[],
    renamed: boolean,
    visible: ReadonlyMap<string, Node>
  ): void => {
    if (Array.isArray(value)) {
      for (const v of value) visit(v, key, outer, renamed, visible)
      return
    }
    if (typeof value !== "object" || value === null) return
    const node = value as Node
    let next = outer
    const ctes = withScope(node, visible)
    // Перелік колонок CTE при визначенні перейменовує вихід її блоків.
    const inner =
      renamed || (key === "CommonTableExpr" && node.aliascolnames !== undefined)
    const add = (from: unknown, where: unknown, targets: unknown) => {
      const b = block(
        from,
        where,
        targets,
        outer,
        ctes,
        resolve,
        columnsOf,
        inner
      )
      out.push(b)
      next = [...outer, b]
    }
    if (
      (key === "SelectStmt" || key === "larg" || key === "rarg") &&
      (node.op === undefined || node.op === "SETOP_NONE")
    )
      add(node.fromClause, node.whereClause, node.targetList)
    else if (key === "UpdateStmt")
      add(node.fromClause, node.whereClause, undefined)
    else if (key === "DeleteStmt")
      add(node.usingClause, node.whereClause, undefined)
    for (const [k, child] of Object.entries(node))
      visit(child, k, next, inner, ctes)
  }
  visit(statement, "", [], false, new Map())
  return out
}

/**
 * CTE, видимі під вузлом: його `WITH` поверх охопних — найближче
 * визначення затіняє дальнє, як у Postgres. Перелік колонок CTE
 * перейменовує вихід: така CTE не множина учасників (порожнє тіло).
 */
function withScope(
  node: Node,
  visible: ReadonlyMap<string, Node>
): ReadonlyMap<string, Node> {
  const clause = node.withClause as Node | undefined
  const list = (clause?.ctes ??
    (clause?.WithClause as Node | undefined)?.ctes) as Node[] | undefined
  if (list === undefined) return visible
  const scope = new Map(visible)
  for (const entry of list) {
    const cte = entry.CommonTableExpr as Node | undefined
    if (cte === undefined) continue
    scope.set(
      cte.ctename as string,
      cte.aliascolnames === undefined ? (cte.ctequery as Node) : {}
    )
  }
  return scope
}

export function block(
  from: unknown,
  where: unknown,
  targets: unknown,
  outer: Block[],
  ctes: ReadonlyMap<string, Node>,
  resolve: (range: Node) => string | undefined,
  columnsOf: ColumnsOf,
  inherited: boolean
): Block {
  const items: Item[] = []
  const quals: Conjunct[] = []
  const collect = (node: unknown): Item[] => {
    const join = (node as Node).JoinExpr as Node | undefined
    if (join !== undefined) {
      const left = collect(join.larg)
      const right = collect(join.rarg)
      const judged =
        join.jointype === "JOIN_LEFT"
          ? right
          : join.jointype === "JOIN_RIGHT"
            ? left
            : join.jointype === "JOIN_FULL"
              ? []
              : [...left, ...right]
      const judges = new Set(judged)
      for (const c of conjunctsOf(join.quals)) quals.push({ node: c, judges })
      return [...left, ...right]
    }
    const item = fromItem(node, ctes, resolve)
    if (item === undefined) return []
    items.push(item)
    return [item]
  }
  for (const node of (from ?? []) as unknown[]) collect(node)
  const targetCalls: string[] = []
  for (const target of (targets ?? []) as Node[]) {
    const call = (
      (target.ResTarget as Node | undefined)?.val as Node | undefined
    )?.FuncCall as Node | undefined
    const name = call === undefined ? undefined : qualifiedName(call.funcname)
    if (name !== undefined) targetCalls.push(name)
  }
  const bound = new Set<string>(outer.flatMap((b) => [...b.bound]))
  let renamed = inherited
  const bind = (node: unknown): void => {
    const n = node as Node
    const aliasOf = (holder: Node) => {
      const alias = holder.alias as Node | undefined
      if (typeof alias?.aliasname === "string") bound.add(alias.aliasname)
      for (const c of (alias?.colnames ?? []) as Node[])
        bound.add(String((c.String as Node | undefined)?.sval))
      return alias
    }
    if (n.JoinExpr !== undefined) {
      const join = n.JoinExpr as Node
      if (aliasOf(join)?.colnames !== undefined) renamed = true
      bind(join.larg)
      bind(join.rarg)
    } else if (n.RangeVar !== undefined) {
      const range = n.RangeVar as Node
      const alias = aliasOf(range)
      if (alias?.colnames !== undefined) renamed = true
      bound.add(range.relname as string)
      const cte =
        range.schemaname === undefined
          ? ctes.get(range.relname as string)
          : undefined
      const names =
        cte !== undefined
          ? targetNames(cte)
          : columnsOf({
              table:
                resolve(range) ?? `${range.schemaname ?? "?"}.${range.relname}`,
            })
      for (const c of names) bound.add(c)
    } else if (n.RangeFunction !== undefined) {
      const fn = n.RangeFunction as Node
      aliasOf(fn)
      walk(fn.functions, (call, k) => {
        if (k !== "FuncCall") return
        const name = qualifiedName(call.funcname)
        if (name !== undefined)
          for (const c of columnsOf({ fn: name })) bound.add(c)
      })
    } else if (n.RangeSubselect !== undefined) {
      const sub = n.RangeSubselect as Node
      aliasOf(sub)
      for (const c of targetNames(sub.subquery as Node)) bound.add(c)
    } else if (n.RangeTableFunc !== undefined) {
      const fn = n.RangeTableFunc as Node
      aliasOf(fn)
      for (const c of (fn.columns ?? []) as Node[]) {
        const name = (c.RangeTableFuncCol as Node | undefined)?.colname
        if (typeof name === "string") bound.add(name)
      }
    } else if (n.RangeTableSample !== undefined) {
      bind((n.RangeTableSample as Node).relation)
    }
  }
  for (const node of (from ?? []) as unknown[]) bind(node)
  const result: Block = {
    items,
    conjuncts: [...conjunctsOf(where).map((node) => ({ node })), ...quals],
    targetCalls,
    outer,
    bound,
    renamed,
  }
  for (const item of items) item.home = result
  return result
}

/** Кон'юнкти блоку, що судять відношення `item`. */
export function conjunctsFor(block: Block, item: Item): unknown[] {
  return block.conjuncts
    .filter((c) => c.judges === undefined || c.judges.has(item))
    .map((c) => c.node)
}

/** Імена колонок виводу запиту: `AS name` чи останнє поле посилання. */
export function targetNames(query: Node): string[] {
  const select = query.SelectStmt as Node | undefined
  if (select === undefined) return []
  if (select.op !== undefined && select.op !== "SETOP_NONE")
    return targetNames({ SelectStmt: select.larg } as Node)
  return ((select.targetList ?? []) as Node[]).flatMap((t) => {
    const target = t.ResTarget as Node | undefined
    if (typeof target?.name === "string") return [target.name]
    const ref = (target?.val as Node | undefined)?.ColumnRef as Node | undefined
    const last = ((ref?.fields ?? []) as Node[]).at(-1)
    const sval = (last?.String as Node | undefined)?.sval
    return typeof sval === "string" ? [sval] : []
  })
}

export function fromItem(
  node: unknown,
  ctes: ReadonlyMap<string, Node>,
  resolve: (range: Node) => string | undefined
): Item | undefined {
  const range = (node as Node).RangeVar as Node | undefined
  if (range !== undefined) {
    const relname = range.relname as string
    const schema = range.schemaname as string | undefined
    const alias =
      ((range.alias as Node | undefined)?.aliasname as string | undefined) ??
      relname
    const cte = schema === undefined ? ctes.get(relname) : undefined
    const colnames = (range.alias as Node | undefined)?.colnames
    if (cte !== undefined)
      return colnames === undefined
        ? { alias, cte }
        : { alias, cte, columns: (colnames as unknown[]).map(String) }
    const transition = resolve(range)
    return transition === undefined
      ? { alias, table: `${schema ?? "?"}.${relname}` }
      : { alias, table: transition, transition: true }
  }
  const fn = (node as Node).RangeFunction as Node | undefined
  if (fn === undefined) return undefined
  const alias = fn.alias as Node | undefined
  const first = (
    (fn.functions as { List?: { items?: Node[] } }[] | undefined)?.[0]?.List
      ?.items?.[0] as Node | undefined
  )?.FuncCall as Node | undefined
  const name = first === undefined ? undefined : qualifiedName(first.funcname)
  if (name === undefined) return undefined
  return {
    alias: (alias?.aliasname as string | undefined) ?? name.split(".").at(-1)!,
    fn: name,
    call: first,
    ...(alias?.colnames === undefined
      ? {}
      : {
          columns: (alias.colnames as { String?: { sval?: string } }[]).map(
            (c) => c.String?.sval ?? ""
          ),
        }),
  }
}

export function conjunctsOf(node: unknown): unknown[] {
  if (node === undefined || node === null) return []
  const bool = (node as Node).BoolExpr as Node | undefined
  if (bool?.boolop === "AND_EXPR")
    return ((bool.args ?? []) as unknown[]).flatMap(conjunctsOf)
  return [node]
}

export function andArgs(node: unknown): unknown[] {
  const bool = (node as Node).BoolExpr as Node | undefined
  return bool?.boolop === "AND_EXPR" ? ((bool.args ?? []) as unknown[]) : []
}

export function notArg(node: unknown): unknown {
  const bool = (node as Node | undefined)?.BoolExpr as Node | undefined
  if (bool?.boolop !== "NOT_EXPR") return undefined
  return ((bool.args ?? []) as unknown[])[0]
}

export function existsQuery(node: unknown): Node | undefined {
  const link = (node as Node | undefined)?.SubLink as Node | undefined
  if (link?.subLinkType !== "EXISTS_SUBLINK") return undefined
  return (link.subselect as Node).SelectStmt as Node
}

export function columnRef(node: unknown): string[] | undefined {
  const ref = (node as Node | undefined)?.ColumnRef as Node | undefined
  if (ref === undefined) return undefined
  return ((ref.fields ?? []) as { String?: { sval?: string } }[]).map(
    (f) => f.String?.sval ?? "*"
  )
}

export function sameRef(
  a: string[] | undefined,
  b: readonly string[]
): boolean {
  return (
    a !== undefined && a.length === b.length && a.every((x, i) => x === b[i])
  )
}

/** `a = b` у будь-якому порядку. */
export function equalsColumns(
  node: unknown,
  left: readonly string[],
  right: readonly string[]
): boolean {
  const expr = (node as Node).A_Expr as Node | undefined
  if (expr?.kind !== "AEXPR_OP") return false
  const op = ((expr.name ?? []) as { String?: { sval?: string } }[])
    .map((n) => n.String?.sval)
    .join(".")
  if (op !== "=") return false
  const l = columnRef(expr.lexpr)
  const r = columnRef(expr.rexpr)
  return (
    (sameRef(l, left) && sameRef(r, right)) ||
    (sameRef(l, right) && sameRef(r, left))
  )
}

export function isNullTest(node: unknown, column: readonly string[]): boolean {
  const test = (node as Node).NullTest as Node | undefined
  return (
    test?.nulltesttype === "IS_NULL" && sameRef(columnRef(test.arg), column)
  )
}

export function mentionsColumn(
  node: unknown,
  column: readonly string[]
): boolean {
  let found = false
  walk({ node }, (child, key) => {
    if (key === "ColumnRef" && sameRef(columnRef({ ColumnRef: child }), column))
      found = true
  })
  return found
}
