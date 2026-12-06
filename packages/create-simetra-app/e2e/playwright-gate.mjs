// Червоне на хибно-зеленому: Playwright виходить з 0, коли тест пропущено
// (`skipped`), нестабільний (`flaky`), перервано чи тестів узагалі нуль. Крок
// читає JSON-звіт прогону й відмовляє на кожному з цих випадків.
import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

/**
 * Скільки тестів має мати специфікація приймання: по одному на сценарій
 * (а) зміну, (б) вихід, (в) відкликання (Р-E2E263-13). Змінюється разом із
 * `acceptance.spec.ts`.
 */
export const ACCEPTANCE_MIN_TESTS = 3

/**
 * Обов'язкові специфікації прогону: файл відносно `testDir` і мінімум тестів,
 * що пройшли. Перейменований, порожній чи пропущений файл — відмова гейту.
 */
export const REQUIRED_SPECS = [
  { file: "acceptance.spec.ts", minTests: ACCEPTANCE_MIN_TESTS },
]

/** Усі тести звіту: файл, статус тесту й статуси спроб. */
function* tests(suite, inherited = "") {
  const own = suite.file ?? inherited
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      yield {
        file: spec.file ?? own,
        title: spec.title,
        status: test.status,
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
  for (const { title, status, results } of found) {
    if (status !== "expected") problems.push(`${status}: ${title}`)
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
