import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { expect, it } from "vitest"

/** Умова `if:` job-а `publish`: однорядкова чи згорнута (`>-`), одним рядком. */
async function publishCondition(): Promise<string> {
  const workflow = await readFile(
    resolve(
      import.meta.dirname,
      "../../../.github/workflows/publish-packages.yml"
    ),
    "utf8"
  )
  const lines = workflow.split("\n")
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
  const workflow = await readFile(
    resolve(
      import.meta.dirname,
      "../../../.github/workflows/publish-packages.yml"
    ),
    "utf8"
  )
  const gate = workflow.slice(
    workflow.indexOf("\n  gate:"),
    workflow.indexOf("\n  publish:")
  )
  expect(gate).toContain("prerelease: skip — main moved")
  expect(gate).toContain("commits/main")
  expect(gate).toContain("github.event.workflow_run.head_sha")
  // Рішення — без checkout: дерево старого коміту може не мати скриптів
  expect(gate).not.toContain("actions/checkout")
  expect(gate).not.toContain("node scripts/")
})
