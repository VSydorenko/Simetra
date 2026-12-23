// Червоне на хибно-зеленому: Playwright виходить з 0, коли тест пропущено
// (`skipped`), нестабільний (`flaky`), перервано чи тестів узагалі нуль. Крок
// читає JSON-звіт прогону й відмовляє на кожному з цих випадків.
import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

/**
 * Скільки тестів має мати специфікація приймання: по одному на сценарій
 * (а) зміну, (б) вихід, (в) відкликання (П4-D §8.4). Змінюється разом із
 * `acceptance.spec.ts`.
 */
export const ACCEPTANCE_MIN_TESTS = 3

/**
 * Скільки тестів має мати специфікація файлових маршрутів: повний цикл,
 * читання без рядка, завантаження без права, 413 до тіла й порожній бакет
 * наприкінці (спека профілю `postgres` §8.2). Змінюється разом із
 * `files.spec.ts`.
 */
export const FILES_MIN_TESTS = 5

/**
 * Скільки тестів має мати специфікація каскаду з Tailwind: кнопка платформи не
 * скинута, утиліта застосунку перемагає клас, компонент shadcn має кольори
 * бази (ADR-0196). Змінюється разом із `theme-tailwind.spec.ts`.
 */
export const THEME_MIN_TESTS = 4

/**
 * Скільки тестів має мати специфікація теми в застосунку: шар теми, два кадри
 * гідратації, зміна щільності, два списки, «менше руху», висота панелі, клавіші
 * прокрутки й телефон. Змінюється разом із `theme.spec.ts`.
 */
export const APP_THEME_MIN_TESTS = 9

/**
 * Скільки тестів має мати специфікація рідного надсилання форм входу: введене
 * не потрапляє ні в адресу, ні в журнал. Змінюється разом із `login-native.spec.ts`.
 */
export const LOGIN_NATIVE_MIN_TESTS = 2

/**
 * Обов'язкові специфікації прогону: файл відносно `testDir` і мінімум тестів,
 * що пройшли. Перейменований, порожній чи пропущений файл — відмова гейту.
 */
export const REQUIRED_SPECS = [
  { file: "acceptance.spec.ts", minTests: ACCEPTANCE_MIN_TESTS },
  { file: "files.spec.ts", minTests: FILES_MIN_TESTS },
  { file: "theme-tailwind.spec.ts", minTests: THEME_MIN_TESTS },
  { file: "theme.spec.ts", minTests: APP_THEME_MIN_TESTS },
  { file: "login-native.spec.ts", minTests: LOGIN_NATIVE_MIN_TESTS },
]

/** Усі тести звіту: файл, статус, очікуваний статус і статуси спроб. */
function* tests(suite, inherited = "") {
  const own = suite.file ?? inherited
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      yield {
        file: spec.file ?? own,
        title: spec.title,
        status: test.status,
        expectedStatus: test.expectedStatus,
        results: test.results ?? [],
      }
    }
  }
  for (const child of suite.suites ?? []) yield* tests(child, own)
}

/** Причини відмови; порожній масив — звіт чистий. */
export function checkReport(report, required = []) {
  const found = []
  for (const suite of report.suites ?? []) found.push(...tests(suite))
  const problems = []
  if (found.length === 0) problems.push("the report has no tests")
  for (const { title, status, expectedStatus, results } of found) {
    if (status !== "expected") problems.push(`${status}: ${title}`)
    // `test.fail()` з упалим тілом дає `expected` + `expectedStatus: failed`:
    // тест, що «очікувано падає», не доводить жодного сценарію
    else if (expectedStatus !== "passed")
      problems.push(`expected to ${expectedStatus}: ${title}`)
    else if (results.some((r) => r.status === "interrupted"))
      problems.push(`interrupted: ${title}`)
  }
  for (const { file, minTests } of required) {
    // Лише тести, що пройшли: пропущений чи впалий не доводить сценарій
    // Різні назви: повтор тих самих тестів у кількох проєктах Playwright
    // не набиває лічильник
    const passed = new Set(
      found
        .filter(
          (t) =>
            t.status === "expected" &&
            t.expectedStatus === "passed" &&
            (t.file === file || t.file.endsWith(`/${file}`))
        )
        .map((t) => t.title)
    ).size
    if (passed < minTests)
      problems.push(
        `required spec ${file} has ${passed} passed test(s), needs ${minTests}`
      )
  }
  if ((report.errors ?? []).length > 0)
    problems.push(`the report carries ${report.errors.length} error(s)`)
  return problems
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
  const path = process.argv[2] ?? "test-results/report.json"
  let report
  try {
    report = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    console.error(`playwright-gate: cannot read ${path}: ${error.message}`)
    process.exit(1)
  }
  const problems = checkReport(report, REQUIRED_SPECS)
  if (problems.length > 0) {
    for (const p of problems) console.error(`playwright-gate: ${p}`)
    process.exit(1)
  }
  console.log("playwright-gate: every test ran and passed on the first try")
}
