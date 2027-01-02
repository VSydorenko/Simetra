import { ident, literal } from "./read"

/**
 * З'єднання рядків, до яких ведуть посилання, й ознака «рядка не видно» — спільні
 * для звіту й списку (спека динамічних списків §5.1). `LEFT JOIN` іде під RLS
 * читача: `INNER JOIN` губив би рядки, чиєї цілі він не бачить.
 */

/** One object on the way from a reference to an attribute. */
export interface ReferenceStep {
  /** The table of the object, rendered, and its key. */
  table: string
  key: string
  /**
   * Columns of the attribute taken from it: of every step but the last the first
   * one refers to the object of the next step.
   */
  columns: readonly string[]
  /**
   * The object is one of several kinds the reference may name, and this is its
   * label: a row is joined by the label and the key. The step before takes the
   * key and, second, the label. Such a step is never the first.
   */
  label?: string
}

/** What one path gives after its joins: SQL expressions over their rows. */
export interface JoinedPath {
  /** The columns of the last step. */
  taken: readonly string[]
  /** True when a reference on the path is not empty and its row is not visible. */
  hidden: string
}

interface Join {
  alias: string
  table: string
  key: string
  /** Колонки всіх шляхів через цей рядок. */
  columns: Set<string>
  /** Умова ключа й мітки; рядок цілі в ній — `row`. */
  on: (row: string) => string
}

/**
 * The joins of several paths: a beginning that paths share is joined once. `rows`
 * is the shape of the data they start from: the `whole` selection of a read, or a
 * short list of `keys`.
 */
// Спосіб обирає форма даних, а не те, хто кличе: під RLS база береться обходити
// скоуп цілі заради сотні ключів, тож для переліку ключів кожен рядок дістають
// окремо, а всю вибірку вона з'єднує, як вважає кращим.
export function referenceJoins(rows: "whole" | "keys") {
  const joins = new Map<string, Join>()
  const render = ({ alias, table, key, columns, on }: Join): string => {
    if (rows === "whole") return ` LEFT JOIN ${table} ${alias} ON ${on(alias)}`
    // Колонки названо: роль може мати право не на кожну.
    const list = [...new Set([key, ...columns])].map((one) => `s.${ident(one)}`)
    return ` LEFT JOIN LATERAL (SELECT ${list.join(", ")} FROM ${table} s WHERE ${on("s")} LIMIT 1) ${alias} ON true`
  }
  return {
    /**
     * Adds the path that starts at the reference `root`, whose value is the
     * expression `from`. At least one step.
     */
    add(
      root: string,
      from: string,
      steps: readonly ReferenceStep[]
    ): JoinedPath {
      let taken: string[] = []
      const prefix = [root]
      const hidden = steps.map(({ table, key, columns, label }) => {
        // Ключ рядка одного виду може збігтися з ключем іншого.
        const [id, kind] =
          label === undefined
            ? [JSON.stringify(prefix), ""]
            : [
                JSON.stringify([...prefix, { label }]),
                `${taken[1]!} = ${literal(label)} AND `,
              ]
        const reference = from
        const join = joins.get(id) ?? {
          ...{ alias: `r${joins.size}`, table, key, columns: new Set() },
          on: (row) => `${kind}${row}.${ident(key)} = ${reference}`,
        }
        joins.set(id, join)
        for (const column of columns) join.columns.add(column)
        const { alias } = join
        // Порожнє посилання рядка не має теж, але ховати там нічого.
        const flag = `(${from} IS NOT NULL AND ${alias}.${ident(key)} IS NULL)`
        taken = columns.map((column) => `${alias}.${ident(column)}`)
        from = taken[0]!
        prefix.push(columns[0]!)
        return flag
      })
      return {
        taken,
        // Посилання схованого рядка порожнє, тож дальші кроки самі сховали б
        // його за «порожньо»: досить одного схованого на шляху.
        hidden: hidden.length === 1 ? hidden[0]! : `(${hidden.join(" OR ")})`,
      }
    },
    /** The joins as the tail of a `FROM`. */
    sql: () => [...joins.values()].map(render).join(""),
  }
}
