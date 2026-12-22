import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { basename } from "node:path"
import { PROVIDER_OWNER_ROLES, type DatabaseProvider } from "simetra/model"
import {
  postgresStack,
  STACK_ENV,
  stackIndex,
} from "../../../../scripts/db-stack-index.mjs"

/** Профіль локального стека, на який націлений DB-прогін. */
/**
 * Прогін знає лише `postgres` (`testProvider`), а тип ще ширший: ним індексують
 * мапи T0 за `DatabaseProvider`, і звужується він разом із ним.
 */
export type TestProvider = DatabaseProvider

/** Змінна середовища з профілем; її ставить globalSetup проєкту через `enterProvider`. */
export const PROVIDER_ENV = "SIMETRA_TEST_PROVIDER"

/** Адреси й замок стека одного профілю. */
export interface TestStack {
  /** Індекс стека. */
  index: number
  /** Значення мітки `simetra-stack`: `postgres` або `postgres-N`. */
  key: string
  databaseUrl: string
  superuserUrl: string
  superuserName: string
  /** Ім'я файла замка в тимчасовій теці: один замок на стек. */
  lockFile: string
  garageAdminUrl: string
  /** S3-адреса Garage. */
  garageS3Url: string
}

// Усе лише на 127.0.0.1: значення секретів і паролів годяться тільки для
// локального стека. Тести входять суперкористувачем, а стартовий параметр
// `options` дає кожному новому з'єднанню з адреси тестів — і тест-хелпера, і
// рушія — роль власника: так тести бачать ті самі права, що й продовий
// власник, а `SET LOCAL ROLE` перевіряється за суперкористувачем сесії (спека
// профілю §10.3).

/**
 * Стек профілю `p`, обчислений на виклик: індекс береться з `SIMETRA_STACK` у
 * цю мить, а не при імпорті, бо адреса, обчислена до вибору стека, веде прогін
 * на чужий стек.
 */
export function profileStack(p: TestProvider): TestStack {
  if (p !== "postgres") throw new Error(`there is no "${p}" test stack`)
  return postgresStackAt(stackIndex(process.env))
}

/**
 * Стек `postgres` з індексом `index` — для сторожа, що перебирає кандидатів
 * пулу до того, як індекс потрапив у середовище.
 */
export function postgresStackAt(index: number): TestStack {
  const s = postgresStack(index)
  const server = `postgresql://postgres:postgres@127.0.0.1:${s.pgPort}`
  return {
    index: s.index,
    key: s.key,
    databaseUrl: `${server}/simetra?options=${encodeURIComponent(`-c role=${PROVIDER_OWNER_ROLES.postgres}`)}`,
    superuserUrl: `${server}/simetra`,
    superuserName: "postgres",
    lockFile: basename(s.lockPath),
    garageAdminUrl: `http://127.0.0.1:${s.garageAdminPort}`,
    garageS3Url: `http://127.0.0.1:${s.garageS3Port}`,
  }
}

/**
 * Префікс `SIMETRA_STACK=<N> ` для надрукованих команд прибирання: для стека
 * з індексом N ≠ 1 без нього команда пішла б на стек 1. Для стека 1
 * порожній.
 */
export function stackEnvPrefix(stack: TestStack): string {
  return stack.index === 1 ? "" : `${STACK_ENV}=${stack.index} `
}

/** Dev-секрети стека `postgres`, які читає не лише скрипт старту (Garage). */
export const DEV_SECRETS_FILE = fileURLToPath(
  new URL("../../../../docker/postgres-stack/dev-secrets.env", import.meta.url)
)

/**
 * Паролі ролей входу стека `postgres`: окремий файл, бо `dev-secrets.env`
 * паролів входу не тримає (`stack-files.test.ts`).
 */
export const LOGIN_SECRETS_FILE = fileURLToPath(
  new URL(
    "../../../../docker/postgres-stack/login-secrets.env",
    import.meta.url
  )
)

/**
 * Значення змінної `name` з файла секретів стека `postgres` (типово —
 * dev-секрети; паролі ролей входу — `LOGIN_SECRETS_FILE`). Читає лише на
 * виклик, а не при імпорті: імпорт модуля цих файлів не потребує.
 */
export function devSecret(
  name: string,
  path: string = DEV_SECRETS_FILE
): string {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    throw new Error(
      `Cannot read the stack secrets file ${path} (looking for ${name})`
    )
  }
  const prefix = `${name}=`
  const line = text.split(/\r?\n/).find((l) => l.startsWith(prefix))
  const value = line?.slice(prefix.length).trim()
  if (value === undefined || value === "")
    throw new Error(`${name} is not set in ${path}`)
  return value
}

/** Токен адмінки Garage стека `postgres`; `path` — лише для тесту. */
export function garageAdminToken(path: string = DEV_SECRETS_FILE): string {
  return devSecret("GARAGE_ADMIN_TOKEN", path)
}

/**
 * Прелюдія з'єднання суперкористувача стека: адреса без `options` і так не
 * несе ролі, але явне `SET ROLE NONE` не дає успадкованому налаштуванню ролі
 * (`ALTER ROLE … SET role`) підмінити суперкористувача, а `search_path` —
 * чужій схемі перехопити некваліфіковане ім'я. Одне місце форми для
 * `superuserClient`, сторожа й прибиральника.
 */
export const SUPERUSER_PRELUDE: readonly string[] = [
  "SET ROLE NONE",
  "SET search_path = pg_catalog, pg_temp",
]

/** Профіль прогону; без змінної — `postgres` (типовий після перемикання проєкту `db`). */
export function testProvider(): TestProvider {
  const value = process.env[PROVIDER_ENV]
  if (value === undefined || value === "") return "postgres"
  if (value === "postgres") return value
  throw new Error(`${PROVIDER_ENV}="${value}" is not a profile: use "postgres"`)
}

/**
 * Робить процес процесом прогону з профілем `p`. Інший профіль, що вже стоїть
 * в процесі, — помилка: один процес не б'є в два стеки.
 */
export function enterProvider(p: TestProvider): void {
  const current = process.env[PROVIDER_ENV]
  if (current !== undefined && current !== "" && current !== p)
    throw new Error(
      `${PROVIDER_ENV} is already "${current}": one process runs against one stack, cannot enter "${p}"`
    )
  process.env[PROVIDER_ENV] = p
}

export function testStack(): TestStack {
  return profileStack(testProvider())
}
