import { IDENTITIES_TABLE } from "simetra/compiler"
import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_SCHEMA,
  PROVIDER_API_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  quoteIdent,
  SESSION_CLAIMS_SETTING,
  ZERO_UUID,
} from "simetra/model"
import { retryable } from "./attempt"
import { qualified, type GroupMove, type GroupTable } from "./group-move"
import { keyMatch, keptTable } from "./group-preservation"
import { ApplyDbError, type ApplyTransaction } from "./port"
import { DATA_SETTINGS, setLocal, withLocalSettings } from "./settings"

/**
 * «Хто скільки бачить» (спека промоції §8.4): кожна людина й гість читають кожну
 * таблицю групи до кроків і після них, а порівнюються ключі рядків. Лише довідка репетиції: не згода й не відмова.
 */

/** Чиїми очима читали. `id` — ключ людини в провайдера. */
export type AccessSubject = { kind: "user"; id: string } | { kind: "guest" }

/** Люди й числа — лише в результаті репетиції, не у звіті чи діагностиках. */
export interface RowAccess {
  /** Скільки людей знає копія; `null` — їхні ключі прочитати не вдалось. */
  people: number | null
  /** Прочитано до й після, зокрема з відповіддю «не перевірено». */
  counted: number
  differing: number
  /** Забракло часу. */
  notCounted: number
  /** Перші `ACCESS_SHOWN`; кількість `changesTotal` — повна. */
  changes: {
    subject: AccessSubject
    schema: string
    table: string
    gained: number
    lost: number
  }[]
  changesTotal: number
  /** `reason` — SQLSTATE читання, `role` чи `key`; тексту бази немає. */
  notChecked: {
    schema: string
    table: string
    reason: string
    subjects: number
  }[]
}

const ACCESS_SHOWN = 50
/** Межа обох читань разом; «до» бере не більше половини. */
const ACCESS_LIMIT_MS = 60_000

/** Номери видимих рядків: блок із 32 → біти. */
type Seen = Map<number, number>
type Reading = { seen: Seen } | { failed: string }
/** `statement_timeout`: час обох читань вичерпано. */
const TIMEOUT = "57014"

const numbered = (i: number): string =>
  `pg_temp.${quoteIdent(`simetra_seen_${i + 1}`)}`

/**
 * Ключ рядка одним значенням: порожні виміри регістра рівні між собою, як під
 * `NULLS NOT DISTINCT`, а з'єднання лишається за хешем.
 */
const keyText = (columns: readonly string[]): string =>
  `ARRAY[${columns.map((c) => `t.${quoteIdent(c)}::pg_catalog.text COLLATE pg_catalog."C"`).join(", ")}]`

/** Ключ виду на новій таблиці: первинний або `UNIQUE NULLS NOT DISTINCT`. */
async function newKey(
  tx: ApplyTransaction,
  t: GroupTable
): Promise<string[] | undefined> {
  const [row] = await tx.query<{ columns: string[] }>(
    `SELECT (SELECT pg_catalog.json_agg(a.attname ORDER BY k.n)
         FROM pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, n)
         JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         WHERE k.n <= i.indnkeyatts) AS columns
       FROM pg_catalog.pg_index i
      WHERE i.indrelid = $1::pg_catalog.regclass AND i.indisunique AND i.indisvalid
        AND i.indpred IS NULL AND i.indexprs IS NULL
        AND (i.indisprimary OR i.indnullsnotdistinct)
      ORDER BY i.indisprimary DESC, i.indexrelid LIMIT 1`,
    [qualified(t.schema, t.to)]
  )
  return row?.columns
}

/** Помилка бази — значенням; втрата з'єднання й конфлікт замків летять далі. */
async function attempt<T>(
  tx: ApplyTransaction,
  run: () => Promise<T>
): Promise<T | { failed: string }> {
  await tx.query("SAVEPOINT simetra_access_read")
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    return { failed: error.sqlstate ?? "unknown" }
  } finally {
    // Відкат знімає роль, claims, межу часу й усе, що лишила функція політики
    await tx.query("ROLLBACK TO SAVEPOINT simetra_access_read")
    // Без цього вкладеність росла б із кожним читанням і сповільнювала наступні
    await tx.query("RELEASE SAVEPOINT simetra_access_read")
  }
}

/** Чиїми очима читати: вхід у сесію — з фактів T0, як його веде рантайм. */
interface Reader {
  subject: AccessSubject
  role: string
  claims: string
}

const session = (sub: string, anonymous: boolean): string =>
  JSON.stringify({ sub, [PROVIDER_IDENTITY_SOURCES.anonymousClaim]: anonymous })

interface NumberedTable {
  schema: string
  table: string
  numbers: string
  key: string[]
}

const readAs = (
  tx: ApplyTransaction,
  { role, claims }: Reader,
  t: NumberedTable,
  o: { searchPath: string; ms: number }
): Promise<Reading> =>
  attempt(tx, async (): Promise<Reading> => {
    await setLocal(tx, [
      { name: SESSION_CLAIMS_SETTING, value: claims },
      ...PINNED_SESSION_SETTINGS,
      { name: "search_path", value: o.searchPath },
      { name: "row_security", value: "on" },
      { name: "statement_timeout", value: `${Math.max(1, Math.ceil(o.ms))}ms` },
      { name: "role", value: role },
    ])
    // Без права на ключ це нуль рядків, а не збій: `42501` самого читання
    // означає відмову всередині політики
    const [right] = await tx.query<{ may: boolean }>(
      // `CASE`: без `USAGE` на схему друга перевірка сама падає `42501`
      `SELECT CASE WHEN pg_catalog.has_schema_privilege($1, 'USAGE') THEN
         (SELECT pg_catalog.bool_and(pg_catalog.has_column_privilege($2, k.name, 'SELECT'))
            FROM pg_catalog.unnest($3::pg_catalog.text[]) AS k(name)) END AS may`,
      [t.schema, t.table, t.key]
    )
    if (right?.may !== true) return { seen: new Map() }
    const rows = await tx.query<{ block: number; bits: number }>(
      `SELECT m.block, pg_catalog.bit_or(m.bit) AS bits FROM ${t.table} AS t JOIN ${t.numbers} AS m ON m.key OPERATOR(pg_catalog.=) ${keyText(t.key)} GROUP BY m.block`
    )
    // Функція політики, що змінила роль, дала б рядки під обходом політик
    const [now] = await tx.query<{ role: string }>(
      "SELECT current_user::pg_catalog.text AS role"
    )
    return now?.role === role
      ? { seen: new Map(rows.map((r) => [r.block, r.bits])) }
      : { failed: "role" }
  })

/**
 * Ключі людей у провайдера. Без «Користувачів» на копії — з його таблиці, яку
 * роль плану не читає, а роль входу тимчасової копії читає.
 */
async function readPeople(
  tx: ApplyTransaction
): Promise<{ id: string }[] | { failed: string }> {
  const { table, keyColumn, anonymousColumn, providerKey } =
    PROVIDER_IDENTITY_SOURCES
  const known = await attempt(tx, () =>
    tx.query<{ id: string }>(
      `SELECT subject AS id FROM ${qualified(PLATFORM_SCHEMA, IDENTITIES_TABLE)} WHERE provider = $1 ORDER BY 1`,
      [providerKey]
    )
  )
  if (!("failed" in known)) return known
  return attempt(tx, async () => {
    await setLocal(tx, [{ name: "role", value: "none" }])
    return tx.query<{ id: string }>(
      `SELECT ${quoteIdent(keyColumn)}::pg_catalog.text AS id FROM ${qualified(table.schema, table.name)}${anonymousColumn === undefined ? "" : ` WHERE ${quoteIdent(anonymousColumn)} IS NOT TRUE`} ORDER BY 1`
    )
  })
}

const bitCount = (bits: number): number => {
  let n = 0
  for (let rest = bits; rest !== 0; rest &= rest - 1) n++
  return n
}
/** Скільки номерів `a` немає в `b`. */
const missing = (a: Seen, b: Seen): number =>
  [...a].reduce((n, [k, bits]) => n + bitCount(bits & ~(b.get(k) ?? 0)), 0)

/**
 * Читання «до»; повернене продовження читає «після», тими самими людьми, у
 * нових назвах. Час обох не є часом зупинки: застосування цього не робить, тож
 * `tx` — транзакція без вимірювача репетиції.
 */
export async function readRowAccess(
  tx: ApplyTransaction,
  move: GroupMove,
  o: { searchPath: string; clock: () => number }
): Promise<() => Promise<RowAccess>> {
  const people = await readPeople(tx)
  const { user, anonymous } = PROVIDER_API_ROLES
  const readers: Reader[] = [
    {
      subject: { kind: "guest" },
      role: anonymous,
      claims: session(ZERO_UUID, true),
    },
    ...("failed" in people ? [] : people).map(({ id }): Reader => ({
      subject: { kind: "user", id },
      role: user,
      claims: session(id, false),
    })),
  ]

  /** Читання однієї сторони; людина, на яку забракло часу, у результат не йде. */
  const pass = async (
    side: "from" | "to",
    asked: readonly Reader[],
    limit: number
  ): Promise<Map<Reader, Reading[]>> => {
    const until = o.clock() + limit
    const out = new Map<Reader, Reading[]>()
    await tx.query("SAVEPOINT simetra_access")
    const tables: (NumberedTable | undefined)[] = []
    for (const [i, t] of move.tables.entries()) {
      const at = qualified(t.schema, t[side])
      const key = side === "from" ? t.key : await newKey(tx, t)
      tables.push(
        key && { schema: t.schema, table: at, numbers: numbered(i), key }
      )
      if (key === undefined) continue
      // Відповідність пише роль плану: старий ключ може лежати у відкладеній
      // колонці, а на неї людина гранту не має. Засіяний рядок номера не має
      await withLocalSettings(tx, DATA_SETTINGS, async () => {
        await tx.query(
          `CREATE TEMP TABLE ${quoteIdent(`simetra_seen_${i + 1}`)} ON COMMIT DROP AS SELECT k.n >> 5 AS block, 1 << (k.n & 31) AS bit, ${keyText(key)} AS key FROM ${at} AS t JOIN pg_temp.${keptTable(i)} AS k ON ${keyMatch(t, "k", side)}`
        )
        // Людина зазвичай бачить малу частину: без індексу кожне читання
        // перебирало б номери всієї таблиці
        await tx.query(`CREATE INDEX ON ${numbered(i)} USING hash (key)`)
        await tx.query(`ANALYZE ${numbered(i)}`)
      })
      await tx.query(`GRANT SELECT ON ${numbered(i)} TO PUBLIC`)
    }
    reader: for (const who of asked) {
      const readings: Reading[] = []
      for (const t of tables) {
        const ms = until - o.clock()
        if (ms <= 0) break reader
        const reading =
          t === undefined
            ? { failed: "key" }
            : await readAs(tx, who, t, { ...o, ms })
        if ("failed" in reading && reading.failed === TIMEOUT) break reader
        readings.push(reading)
      }
      out.set(who, readings)
    }
    await tx.query("ROLLBACK TO SAVEPOINT simetra_access")
    await tx.query("RELEASE SAVEPOINT simetra_access")
    return out
  }

  const started = o.clock()
  const before = await pass("from", readers, ACCESS_LIMIT_MS / 2)
  const spent = o.clock() - started

  return async () => {
    const after = await pass("to", [...before.keys()], ACCESS_LIMIT_MS - spent)
    const changes: RowAccess["changes"] = []
    const failed = new Map<string, RowAccess["notChecked"][number]>()
    for (const [who, now] of after)
      for (const [i, t] of move.tables.entries()) {
        const at = { schema: t.schema, table: t.from }
        const [was, is] = [before.get(who)![i]!, now[i]!]
        if ("seen" in was && "seen" in is) {
          const gained = missing(is.seen, was.seen)
          const lost = missing(was.seen, is.seen)
          if (gained + lost > 0)
            changes.push({ subject: who.subject, ...at, gained, lost })
          continue
        }
        const reason = [was, is].flatMap((x) =>
          "failed" in x ? [x.failed] : []
        )[0]!
        const k = JSON.stringify([i, reason])
        const subjects = (failed.get(k)?.subjects ?? 0) + 1
        failed.set(k, { ...at, reason, subjects })
      }
    return {
      people: "failed" in people ? null : people.length,
      counted: after.size,
      differing: new Set(changes.map((c) => c.subject)).size,
      notCounted: readers.length - after.size,
      // Показаного чужого вже не забрати, тож першими — ті, хто побачить нове
      changes: [...changes]
        .sort((a, b) => b.gained - a.gained || b.lost - a.lost)
        .slice(0, ACCESS_SHOWN),
      changesTotal: changes.length,
      notChecked: [...failed.values()],
    }
  }
}
