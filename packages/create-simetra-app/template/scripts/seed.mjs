// Дані розробника: `Country` і `Client` у заданій кількості (типово 250 —
// дві повні сторінки по 100 і неповна), по два `Contract` на кожного `Client`
// та кілька `Product` у групах із цінами в `ProductPrices`. Залишку немає:
// його робить проведена прибуткова, а не рядок у таблиці регістра. Пише від `simetra_owner` напряму в
// таблиці виду, повз рантайм: сід — інструмент бази розробника, а не команда.
// Запуск: `node scripts/seed.mjs [кількість] [owner-uuid]`; без власника рядки
// `Client` без `owner`, і роль з обсягом `own` їх не бачить.
import { randomUUID } from "node:crypto"
import { readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { runSimetra } from "./run-process.mjs"

const PRODUCTS = 5

// Дні цін. Обидва в минулому, тож «чинні на сьогодні» бере пізнішу, а на дату
// між ними — ранішу
const PRICE_DATES = ["2025-01-01", "2025-03-01"]
// Перші товари мають і третю ціну: історія в переліку різної довжини
const THIRD_PRICE_DATE = "2025-06-01"
const PRODUCTS_WITH_THIRD_PRICE = 2

// Групи товарів: товари лягають у них по черзі
const PRODUCT_FOLDERS = ["Fasteners", "Paints", "Tools"]

// Стани по черзі: крапку кожного тону видно вже на першій сторінці списку
const CLIENT_STATUSES = ["active", "lead", "archived"]

// По два: вибір договору за клієнтом видно лише там, де є з чого вибирати
const CONTRACTS_PER_CLIENT = 2

const TEMPLATE_ROOT = fileURLToPath(new URL("..", import.meta.url))

/** Пояс проєкту з метаданих: у ньому база визначає день. */
function projectTimezone(root) {
  const file = join(root, "metadata/project.meta.json")
  return JSON.parse(readFileSync(file, "utf8")).timezone ?? "UTC"
}

/**
 * Рядки `Country`, `Client`, `Contract`, `Product 1…5` і їхні ціни; `code` —
 * унікальний `varchar(9)`. `root` — застосунок, чиї метадані застосовано до
 * бази.
 */
export async function seed(client, { count, owner, root = TEMPLATE_ROOT }) {
  const timezone = projectTimezone(root)
  const countries = []
  for (let i = 0; i < count; i++) {
    const id = randomUUID()
    countries.push(id)
    await client.query(
      "INSERT INTO app.country (id, code, description) VALUES ($1, $2, $3)",
      [id, `K${String(i).padStart(8, "0")}`, `Country ${i}`]
    )
  }
  for (let i = 0; i < count; i++) {
    const id = randomUUID()
    await client.query(
      "INSERT INTO app.client (id, code, description, edrpou, status, country_id, owner_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        id,
        `C${String(i).padStart(8, "0")}`,
        `Client ${i}`,
        // Вигадане число з восьми цифр, а не код справжньої установи
        String(99000000 + i),
        CLIENT_STATUSES[i % CLIENT_STATUSES.length],
        countries[i % countries.length],
        owner ?? null,
      ]
    )
    for (let j = 0; j < CONTRACTS_PER_CLIENT; j++)
      await client.query(
        "INSERT INTO app.contract (id, code, description, owner_id) VALUES ($1, $2, $3, $4)",
        [
          randomUUID(),
          `D${String(i * CONTRACTS_PER_CLIENT + j).padStart(8, "0")}`,
          `Contract ${i}.${j + 1}`,
          id,
        ]
      )
  }
  const folders = []
  for (const [i, name] of PRODUCT_FOLDERS.entries()) {
    const id = randomUUID()
    folders.push(id)
    await client.query(
      "INSERT INTO app.product (id, code, description, is_folder) VALUES ($1, $2, $3, true)",
      [id, `G${String(i + 1).padStart(8, "0")}`, name]
    )
  }
  for (let i = 1; i <= PRODUCTS; i++) {
    const product = randomUUID()
    await client.query(
      "INSERT INTO app.product (id, code, description, parent_id, price) VALUES ($1, $2, $3, $4, $5)",
      [
        product,
        `P${String(i).padStart(8, "0")}`,
        `Product ${i}`,
        folders[(i - 1) % folders.length],
        // Накладна бере ціну з товару: без неї заповнення не видно
        i * 10,
      ]
    )
    // Прямий INSERT від власника, як решта рядків: засів іде повз команди
    const dates =
      i <= PRODUCTS_WITH_THIRD_PRICE
        ? [...PRICE_DATES, THIRD_PRICE_DATE]
        : PRICE_DATES
    for (const [n, period] of dates.entries())
      await client.query(
        // Період — початок доби в поясі проєкту, тим самим виразом, що
        // `CHECK` таблиці
        "INSERT INTO app.product_prices (period, product_id, price) VALUES (date_trunc('day', $1::timestamp AT TIME ZONE $4, $4), $2, $3)",
        [`${period} 12:00`, product, i * 100 + n * 10, timezone]
      )
  }
}

function invokedAsCommand() {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return (
      realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

if (invokedAsCommand()) {
  const count = Number(process.argv[2] ?? 250)
  const owner = process.argv[3]
  const dsn = process.env.SIMETRA_OWNER_DATABASE_URL
  if (!Number.isInteger(count) || count < 1) {
    console.error("seed: the count must be a positive integer")
    process.exit(1)
  }
  if (dsn === undefined || dsn === "") {
    console.error("seed: SIMETRA_OWNER_DATABASE_URL is not set")
    process.exit(1)
  }
  // Хост — до `connect()` (інакше пароль власника йде на чужий хост), ознака
  // — каталогом бази: та сама перевірка designer, що в `dev-user`
  try {
    await runSimetra(["dev-check"], dsn)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  try {
    await client.query("BEGIN")
    await seed(client, { count, owner })
    await client.query("COMMIT")
    console.log(
      `seeded ${count} Country, ${count} Client, ${count * CONTRACTS_PER_CLIENT} Contract and ${PRODUCTS} Product rows in ${PRODUCT_FOLDERS.length} folders with their prices`
    )
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  } finally {
    await client.end()
  }
}
