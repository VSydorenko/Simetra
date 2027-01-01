import { PINNED_SESSION_SETTINGS } from "simetra/model"
import type { EngineSetting } from "../engine"
import type { ApplyTransaction } from "./port"

/**
 * `run` під налаштуваннями `settings` (спека промоції §7.2): поточні
 * значення читаються, нові ставляться `set_config(…, true)`, після `run`
 * збережені повертаються тим самим способом. Лише в межах транзакції: за
 * пулером сесійне значення осіло б на чужому backend (спека
 * промоції §7.2). Помилка в `run` летить як є — спроба зупиняється, транзакцію
 * відкочено, і повертати нічого.
 */
export async function withLocalSettings<T>(
  tx: ApplyTransaction,
  settings: readonly EngineSetting[],
  run: () => Promise<T>
): Promise<T> {
  if (settings.length === 0) return run()
  const names = settings.map((s) => s.name)
  const saved = await tx.query<{ value: string }>(
    `SELECT pg_catalog.current_setting(s.name) AS value
     FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS s(name, i)
     ORDER BY s.i`,
    [names]
  )
  if (saved.length !== names.length)
    throw new Error("current_setting returned a row count other than asked")
  await setLocal(tx, settings)
  const result = await run()
  await setLocal(
    tx,
    saved.map((r, i) => ({ name: names[i]!, value: r.value }))
  )
  return result
}

/**
 * Пари одним оператором, у порядку переліку: роль у ньому остання. `ROWS FROM` з кваліфікованими `unnest` — та сама
 * форма, що `unnest(a, b)`: багатоаргументний `unnest` у `FROM` існує лише
 * некваліфікованим, а ім'я без схеми залежало б від `search_path`, який цей
 * оператор саме й ставить.
 */
export async function setLocal(
  tx: ApplyTransaction,
  settings: readonly EngineSetting[]
): Promise<void> {
  await tx.query(
    `SELECT pg_catalog.set_config(s.name, s.value, true)
     FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[]))
       AS s(name, value)`,
    [settings.map((s) => s.name), settings.map((s) => s.value)]
  )
}

const RAISE_SYNCHRONOUS_COMMIT =
  "pg_catalog.set_config('synchronous_commit', 'on', true) WHERE pg_catalog.current_setting('synchronous_commit') IN ('off', 'local')"

/**
 * Підвищення синхронного коміту до `on` для блоку `versions`: він пише версію
 * з вимкненими тригерами, тож `touch` синхронного коміту тоді не ставить.
 * Правило те саме, що в `touch`: лише з `off` і `local`, а `remote_write` і
 * `remote_apply` не знижуються. Один оператор без `SET LOCAL`, бо умова — на
 * стороні бази.
 */
export const RAISE_SYNCHRONOUS_COMMIT_SQL = `SELECT ${RAISE_SYNCHRONOUS_COMMIT}`

/**
 * Те саме правило як оператор plpgsql — для `reset_row_version_epoch()`: ручний
 * виклик теж пише послідовність версій, і асинхронний коміт губив би `setval`
 * і новий UUID епохи після збою. `set_config(…, true)` діє до кінця
 * транзакції виклику, тож і її коміт синхронний.
 */
export const RAISE_SYNCHRONOUS_COMMIT_PLPGSQL = `PERFORM ${RAISE_SYNCHRONOUS_COMMIT};`

/**
 * Закріплені налаштування даних: під ними йдуть кроки даних і заміри
 * збереження «до» й «після», тож репетиція й робота рахують вирази й текст
 * значень однаково. Налаштування значень — спільний набір платформи
 * `PINNED_SESSION_SETTINGS` (T0; його ж ставить транзакція сервера), а
 * власні правила кроків даних — шлях пошуку й обхід RLS. Перелік і причини —
 * спека промоції §7.2 «Закріплені налаштування даних»; тест звіряє цей
 * перелік із нею.
 */
export const DATA_SETTINGS: readonly EngineSetting[] = [
  { name: "search_path", value: "pg_catalog, pg_temp" },
  ...PINNED_SESSION_SETTINGS,
  { name: "row_security", value: "off" },
]

/**
 * Налаштування кроків копій носіїв (спека промоції §7.2): лише обхід політик. Закріплені
 * налаштування даних потрібні виразам, а крок копій переносить значення в
 * колонку того самого типу; тригери на таблиці при цьому не вимкнені, тож
 * їхні тіла мусять іти під `search_path` транзакції.
 */
export const CARRIER_STEP_SETTINGS: readonly EngineSetting[] = [
  { name: "row_security", value: "off" },
]

/**
 * Налаштування заповнення перед `NOT NULL` і підрахунку `NULL` (платформна
 * спека §6.6): лише обхід політик — роль бачить усі рядки або дає гучне
 * `42501`, а не неправдивий нуль. Решта — налаштування транзакції: default
 * колонки й тригери таблиці рахуються під її `search_path`.
 */
export const BACKFILL_SETTINGS: readonly EngineSetting[] = [
  { name: "row_security", value: "off" },
]

/** Налаштування запису значень групи (спека промоції §7.2): лише обхід політик. */
export const GROUP_WRITE_SETTINGS: readonly EngineSetting[] = [
  { name: "row_security", value: "off" },
]

/**
 * Налаштування ревалідації тіл (спека промоції §7.2): при вимкненій валідації
 * валідатор мови нічого не перевіряє, а шлях — сесійний шлях цілі, записаний
 * планом під `planHash`. Закріплений `pg_catalog, pg_temp` зробив би
 * некваліфіковані імена тіл помилками і до кроків, і після — сліпа зона.
 */
export function revalidationSettings(searchPath: string): EngineSetting[] {
  return [
    { name: "check_function_bodies", value: "on" },
    { name: "search_path", value: searchPath },
  ]
}

/** Шлях пошуку сесії цілі: його план записує для ревалідації. */
export async function readSessionSearchPath(
  tx: ApplyTransaction
): Promise<string> {
  const [row] = await tx.query<{ path: string }>(
    "SELECT pg_catalog.current_setting('search_path') AS path"
  )
  if (row === undefined) throw new Error("current_setting returned no row")
  return row.path
}
