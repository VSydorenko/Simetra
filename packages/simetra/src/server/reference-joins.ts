import { ident } from "./read"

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
   * Columns of the attribute taken from it: of every step but the last it is the
   * one column that refers to the object of the next step.
   */
  columns: readonly string[]
}

/** What one path gives after its joins: SQL expressions over their rows. */
export interface JoinedPath {
  /** The columns of the last step. */
  taken: readonly string[]
  /** True when a reference on the path is not empty and its row is not visible. */
  hidden: string
}

/** The joins of several paths: a beginning that paths share is joined once. */
export function referenceJoins() {
  const joins = new Map<string, { alias: string; sql: string }>()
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
      const hidden = steps.map(({ table, key, columns }) => {
        const id = JSON.stringify(prefix)
        let join = joins.get(id)
        if (join === undefined) {
          const alias = `r${joins.size}`
          join = {
            alias,
            sql: ` LEFT JOIN ${table} ${alias} ON ${alias}.${ident(key)} = ${from}`,
          }
          joins.set(id, join)
        }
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
    sql: () => [...joins.values()].map(({ sql }) => sql).join(""),
  }
}
