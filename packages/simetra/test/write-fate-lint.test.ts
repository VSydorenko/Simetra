import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { beforeAll, describe, expect, it } from "vitest"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
const eslint = new ESLint({ cwd: PKG })

// Холодний старт конфігу — разова ціна процесу, не перевірки.
beforeAll(async () => {
  await eslint.lintText("", {
    filePath: join(PKG, "src/server/__fixture.ts"),
    warnIgnored: true,
  })
}, 60_000)

// Фатальна помилка парсингу не має мовчки давати «нуль порушень».
async function narrowing(code: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, {
    filePath: join(PKG, file),
    warnIgnored: true,
  })
  const messages = result?.messages ?? []
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return messages
    .filter((m) => m.ruleId === "no-restricted-syntax")
    .map((m) => m.message)
}

const SERVER = "src/server/__fixture.ts"

// Копія звуження `thrownFate` під новим іменем — форма, яку правило мусить
// бачити незалежно від імені.
const COPY_OF_THROWN_FATE = `import { CommandFailure, WRITE_FATES, type WriteFate } from "simetra/model"
export function fateOfRefusal(error: unknown): WriteFate {
  const fate: unknown = error instanceof CommandFailure ? error.error.fate : undefined
  return (WRITE_FATES as readonly unknown[]).includes(fate) ? (fate as WriteFate) : "unknown"
}
`

/**
 * Поле `fate` помилки звужує лише `thrownFate` T0 (спека журналу «Сервер»
 * §5.3): власна копія в `src/server` пропустила б чуже значення як `retry`.
 */
describe("own fate narrowing in src/server", () => {
  it.each([
    ["a copy of thrownFate under a new name", COPY_OF_THROWN_FATE],
    [
      "a fallback to unknown on the fate field",
      `export const f = (e: { error: { fate?: string } }) => e.error.fate ?? "unknown"\n`,
    ],
    [
      "a fallback to unknown on an optional chain",
      `export const f = (e?: { fate?: string }) => e?.fate ?? "unknown"\n`,
    ],
    [
      "a fallback to unknown on a destructured fate",
      `export const f = (e: { error: { fate?: string } }) => {\n  const { fate } = e.error\n  return fate ?? "unknown"\n}\n`,
    ],
    [
      "an || fallback to unknown on the fate field",
      `export const f = (e: { error: { fate?: string } }) => e.error.fate || "unknown"\n`,
    ],
    [
      "a fallback to unknown on a bracket access",
      `export const f = (e: { error: Record<string, string | undefined> }) => e.error["fate"] ?? "unknown"\n`,
    ],
    [
      "a fallback to unknown under a cast",
      `export const f = (e: { error: { fate?: unknown } }) => (e.error.fate as string | undefined) ?? "unknown"\n`,
    ],
    [
      "an own switch over the fates",
      `export const f = (v: string) => {\n  switch (v) {\n    case "not_applied":\n      return v\n    default:\n      return "unknown"\n  }\n}\n`,
    ],
    [
      "an own membership check of the fate field",
      `const known = new Set(["a"])\nexport const f = (e: { fate?: string }) => known.has(e.fate ?? "")\nexport const g = (e: { fate: string }) => ["x"].includes(e.fate)\n`,
    ],
    [
      "an own list of write fates",
      `export const f = (v: string) => ["applied", "not_applied", "unknown"].includes(v)\n`,
    ],
  ])("rejects %s", async (_, code) => {
    const messages = await narrowing(code, SERVER)
    expect(messages.length).toBeGreaterThan(0)
    expect(messages[0]).toMatch(/^write-fate\/own-narrowing: /)
    expect(messages[0]).toMatch(/thrownFate\(error\) from simetra\/model/)
  })

  it("allows a call of thrownFate and a plain comparison of the field", async () => {
    expect(
      await narrowing(
        `import { thrownFate } from "simetra/model"\nexport const f = (e: unknown) => thrownFate(e)\nexport const g = (e: { fate?: string }) => e.fate === "unknown"\n`,
        SERVER
      )
    ).toEqual([])
  })

  it("leaves T0 and tests alone", async () => {
    expect(
      await narrowing(COPY_OF_THROWN_FATE, "src/model/runtime/__fixture.ts")
    ).toEqual([])
    expect(
      await narrowing(COPY_OF_THROWN_FATE, "src/server/__tests__/__fixture.ts")
    ).toEqual([])
  })

  it("keeps the standard column and identity selectors in src/server", async () => {
    expect(
      await narrowing(
        "export const id = (t: string) => `trigger:${t}`\n",
        SERVER
      )
    ).toHaveLength(1)
  })
})

// Зона охоплює й оболонку (MCP-вхід ставить долю агентських помилок запису):
// той самий блок, селектори ідентичності не губляться.
describe("own fate narrowing in src/shell", () => {
  const SHELL = "src/shell/__fixture.ts"

  it("rejects a copy of thrownFate", async () => {
    const messages = await narrowing(COPY_OF_THROWN_FATE, SHELL)
    expect(messages.length).toBeGreaterThan(0)
    expect(messages[0]).toMatch(/^write-fate\/own-narrowing: /)
  })

  it("keeps the standard column and identity selectors", async () => {
    expect(
      await narrowing(
        "export const id = (t: string) => `trigger:${t}`\n",
        SHELL
      )
    ).toHaveLength(1)
  })
})
