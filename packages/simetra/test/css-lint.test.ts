import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint, type Linter } from "eslint"
import { beforeAll, describe, expect, it } from "vitest"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
const STYLES = join(PKG, "src/ui/styles/styles.css")
const THEME = join(PKG, "src/ui/styles/theme.css")
const eslint = new ESLint({ cwd: PKG })

// Перший виклик вантажить конфіг пакета з typescript-eslint — разова ціна
// процесу, тож вона в хуку зі своїм запасом, а не в тайм-ауті кейса
beforeAll(async () => {
  await eslint.calculateConfigForFile(STYLES)
}, 60_000)

/** Коди відмов фікстури за конфігом справжнього шляху. */
async function codes(source: string, filePath = STYLES) {
  const [result] = await eslint.lintText(source, { filePath })
  const messages = result!.messages
  // Помилка розбору чи файл поза конфігом не сміють виглядати як «дозволено»
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return messages.map((m) => {
    expect(m.ruleId).toBe("no-restricted-syntax")
    return m.message.split(":")[0]
  })
}

/** Коди заборон чинного конфіга файлу. */
async function banned(filePath: string) {
  const config = (await eslint.calculateConfigForFile(
    filePath
  )) as Linter.Config
  const [, ...bans] = config.rules!["no-restricted-syntax"] as [
    unknown,
    ...{ message: string }[],
  ]
  return [...new Set(bans.map((b) => b.message.split(":")[0]))].sort()
}

const rule = (body: string) => `.simetra-x {\n  ${body};\n}\n`

describe("лінт CSS", () => {
  it.each([
    ["t5.css-color-hex", rule("color: #fff")],
    ["t5.css-color-name", rule("border: 1px solid RebeccaPurple")],
    ["t5.css-color-function", rule("color: oklch(50% 0.1 200)")],
    [
      "t5.css-color-function",
      rule("color: light-dark(var(--color-text), var(--color-line))"),
    ],
    ["t5.css-size", rule("font-size: 13px")],
    ["t5.css-size", rule("font-size: 90%")],
    ["t5.css-size", rule("min-height: calc(var(--spacing) + 2rem)")],
    ["t5.css-size", rule("font-size: large")],
    ["t5.css-size", rule("font-size: xx-small")],
    ["t5.css-size", rule("font-size: smaller")],
    ["t5.css-size", rule("font: medium serif")],
    ["t5.css-size", rule("font-size: 2vw")],
    ["t5.css-size", rule("font-size: calc(var(--text-base) + 1cqi)")],
    ["t5.css-size", rule("font: 90% serif")],
    [
      "t5.css-theme-media",
      "@media (prefers-color-scheme: dark) {\n  .simetra-x {\n    margin: 0;\n  }\n}\n",
    ],
    ["t5.css-radius", rule("border-top-left-radius: 4px")],
    ["t5.css-radius", rule("border-radius: 50%")],
    ["t5.css-duration", rule("transition: opacity 120ms var(--ease-out)")],
    ["t5.css-duration", rule("animation-delay: 1s")],
    ["t5.css-var-fallback", rule("color: var(--color-text, #000)")],
    [
      "t5.css-var-fallback",
      rule("height: var(--spacing-row, var(--spacing-card, 40px))"),
    ],
    ["t5.css-local-value", rule("--simetra-gap: 4px")],
    ["t5.css-selector", "div {\n  margin: 0;\n}\n"],
    ["t5.css-selector", "[data-state] .simetra-x {\n  margin: 0;\n}\n"],
    ["t5.css-selector", ".app-x {\n  margin: 0;\n}\n"],
    [
      "t5.css-selector",
      "@layer simetra {\n  .simetra-x,\n  button {\n    margin: 0;\n  }\n}\n",
    ],
    ["t5.css-selector", "& .simetra-x {\n  margin: 0;\n}\n"],
    ["t5.css-selector", "> .simetra-x {\n  margin: 0;\n}\n"],
    ["t5.css-selector", ":root button {\n  margin: 0;\n}\n"],
    ["t5.css-selector", ":root > .simetra-x {\n  margin: 0;\n}\n"],
    ["t5.css-selector", ":root {\n  & button {\n    margin: 0;\n  }\n}\n"],
    ["t5.css-selector", ":root {\n  > button {\n    margin: 0;\n  }\n}\n"],
  ])("%s: %s", async (code, source) => {
    expect(await codes(source)).toEqual([code])
  })

  it("пускає токени, вкладені правила, кадри й :root", async () => {
    const source = `@layer simetra {
  :root[data-theme="dark"]:where([data-density]) {
    --simetra-row: var(--spacing-row, var(--spacing-card));
  }
  .simetra-x[data-state="saving"]:not(.simetra-y) span {
    height: var(--spacing-control-md);
    max-height: 100%;
    border-radius: var(--radius-md);
    padding: 0 7px;
    color: currentColor;
    transition: color var(--duration) ease;
    &:hover {
      background: transparent;
    }
    > span {
      margin: 0;
    }
    + .simetra-y {
      margin: 0;
    }
  }
  @keyframes simetra-pulse {
    from {
      opacity: 1;
    }
    50% {
      opacity: 0;
    }
  }
}
`
    expect(await codes(source)).toEqual([])
  })

  it("у theme.css пускає літерали, але не чужий селектор", async () => {
    expect(await codes(rule("color: #fff"), THEME)).toEqual([])
    expect(await codes("body {\n  margin: 0;\n}\n", THEME)).toEqual([
      "t5.css-selector",
    ])
  })

  it("помилка розбору не виглядає як «дозволено»", async () => {
    await expect(codes(".simetra-x { color }")).rejects.toThrow("did not run")
  })

  it("styles.css несе всі заборони, theme.css — лише селектор", async () => {
    expect(await banned(STYLES)).toEqual([
      "t5.css-color-function",
      "t5.css-color-hex",
      "t5.css-color-name",
      "t5.css-duration",
      "t5.css-local-value",
      "t5.css-radius",
      "t5.css-selector",
      "t5.css-size",
      "t5.css-theme-media",
      "t5.css-var-fallback",
    ])
    expect(await banned(THEME)).toEqual(["t5.css-selector"])
  })

  it("обидва справжні файли чисті", async () => {
    const results = await eslint.lintFiles([STYLES, THEME])
    expect(results.flatMap((r) => r.messages)).toEqual([])
    expect(results).toHaveLength(2)
  })
})
