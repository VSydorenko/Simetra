import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { expect, it } from "vitest"

const readWorkflow = () =>
  readFile(
    resolve(
      import.meta.dirname,
      "../../../.github/workflows/publish-packages.yml"
    ),
    "utf8"
  )

/** Текст job-а: від `\n  <name>:` до наступного job-а чи кінця файла. */
async function job(name: string): Promise<string> {
  const workflow = await readWorkflow()
  const start = workflow.indexOf(`\n  ${name}:`)
  expect(start, `no job ${name}`).toBeGreaterThan(-1)
  const next = workflow.slice(start + 1).search(/\n {2}[a-z][\w-]*:/)
  return next === -1
    ? workflow.slice(start)
    : workflow.slice(start, start + 1 + next)
}

/** Умова `if:` job-а `publish`: однорядкова чи згорнута (`>-`), одним рядком. */
async function publishCondition(): Promise<string> {
  const lines = (await job("publish")).split("\n")
  const at = lines.findIndex((l) => /^ {4}if:/.test(l))
  expect(at, "the publish job has no if").toBeGreaterThan(-1)
  const first = lines[at]!.replace(/^ {4}if:\s*/, "")
  if (!/^>-?$/.test(first)) return first.trim()
  const body: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (!/^ {6,}\S/.test(line)) break
    body.push(line.trim())
  }
  return body.join(" ")
}

// Trusted publisher на npmjs прив'язаний до файлу воркфлоу, а не до гілки:
// без цієї умови ручний запуск із неперевіреної гілки опублікував би її
it("publishes only from main", async () => {
  const condition = await publishCondition()
  // `main` — перший множник умови: решта звужує її, а не замінює
  expect(condition.startsWith("github.ref == 'refs/heads/main' &&")).toBe(true)
})

// Автоматичний пререліз стартує після CI: лише успішного й лише від push
it("publishes after CI only on a successful push run", async () => {
  const condition = await publishCondition()
  expect(condition).toContain("github.event_name != 'workflow_run'")
  expect(condition).toContain(
    "github.event.workflow_run.conclusion == 'success'"
  )
  expect(condition).toContain("github.event.workflow_run.event == 'push'")
})

// CI старішого коміту, що завершився пізніше, не має опублікувати застарілий код
// і не має запускати визначення воркфлоу над деревом без його скриптів
it("skips a run whose checked commit is not HEAD of main, before any checkout", async () => {
  const condition = await publishCondition()
  expect(condition).toContain("needs.gate.outputs.current == 'true'")
  const gate = await job("gate")
  expect(gate).toContain("prerelease: skip — main moved")
  expect(gate).toContain("commits/main")
  expect(gate).toContain("github.event.workflow_run.head_sha")
  // Рішення — без checkout: дерево старого коміту може не мати скриптів
  expect(gate).not.toContain("actions/checkout")
  expect(gate).not.toContain("node scripts/")
})

// Код залежностей, збірки й тестів не має виконуватись у процесі, який може
// отримати OIDC-токен публікації
it("packs and tests in a job that cannot obtain the publishing token", async () => {
  const pkg = await job("package")
  expect(pkg).not.toContain("id-token")
  expect(pkg).not.toContain("registry-url")
  expect(pkg).not.toContain("NODE_AUTH_TOKEN")
  expect(pkg).toContain("contents: read")
  expect(pkg).toContain("pnpm test:packaging")
  expect(pkg).toContain("SIMETRA_PACKED_DIR")
  // Та сама умова, що в `publish`: поза `main` не пакуємо
  expect(pkg).toContain("github.ref == 'refs/heads/main'")
})

it("publishes without running dependency, build or test code", async () => {
  const pub = await job("publish")
  for (const forbidden of [
    "pnpm install",
    "pnpm build",
    "build:packages",
    "test:packaging",
    "pnpm/action-setup",
    "postgres-stack",
  ]) {
    expect(pub, forbidden).not.toContain(forbidden)
  }
  expect(pub).toContain("needs: [gate, package]")
  expect(pub).toContain("id-token: write")
})

it("verifies the downloaded tarballs before publishing them", async () => {
  const pub = await job("publish")
  const verify = pub.indexOf("verify-packed.mts")
  const publish = pub.indexOf("publish.mts --from")
  expect(verify).toBeGreaterThan(-1)
  expect(publish).toBeGreaterThan(verify)
  expect(pub).toContain("needs.package.outputs.hashes")
  // Значення виходів потрапляють у скрипт лише через env
  expect(pub).not.toMatch(/run:[^\n]*\$\{\{/)
})

it("passes --ignore-scripts to npm publish", async () => {
  const script = await readFile(
    resolve(import.meta.dirname, "../../../scripts/release/publish.mts"),
    "utf8"
  )
  expect(script).toContain('"--ignore-scripts"')
})
