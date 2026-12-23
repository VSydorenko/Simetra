import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

/*
 * Зона «позначки» (спека вердикту §6.4): з епохою читання позначки свіжості
 * порівнює лише `verdict.ts`. Межа гарантії — форма коду: значення, що пройшло
 * непрямим потоком, тримає оракул вердикту. Рядки А.7, де порівнюють епохи
 * польоту, вимоги чи прийнятих значень (`hideNarrowed`, `invalidateLoads`,
 * довіра після гідратації, `liftRoots`, `withRetry`), полів позначок не
 * читають, тож зона їх не бачить.
 */

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
// Конфіг — JS без декларацій типів: читаємо його динамічно.
const { STORE_VERDICT_PENDING: PENDING, STORE_VERDICT_SELECTORS: SELECTORS } =
  (await import(join(PKG, "eslint.store-verdict.js"))) as {
    STORE_VERDICT_PENDING: string[]
    STORE_VERDICT_SELECTORS: { selector: string; message: string }[]
  }

const FIXTURE = "src/data/store/__fixture.ts"
const eslint = new ESLint({ cwd: PKG })

/** The messages of the rule; a file that was not linted is an error. */
function syntaxOf(result: ESLint.LintResult | undefined) {
  if (result === undefined) throw new Error("the file was not linted")
  const broken = result.messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return result.messages.filter((m) => m.ruleId === "no-restricted-syntax")
}
const lint = async (code: string, file = FIXTURE) =>
  syntaxOf(
    (
      await eslint.lintText(code, {
        filePath: join(PKG, file),
        warnIgnored: true,
      })
    )[0]
  )
const own = (messages: ReturnType<typeof syntaxOf>) =>
  messages.filter((m) => m.message.startsWith("store-verdict/"))

// Холодний старт конфігу — разова ціна процесу, не перевірки.
beforeAll(async () => {
  await lint("")
}, 60_000)

const MARKED = "e: Entry, epochs: Epochs, read: number, id: string"
const TYPES = `
interface Mark { epoch: number }
interface Entry { hiddenAt?: number; removed?: Mark; stale: { hidden?: Mark; minVersion?: Mark; epoch?: true } }
interface Epochs { buriedSince(id: string, at: number): boolean; [name: string]: unknown }
`
const body = (code: string) =>
  `${TYPES}export function f(${MARKED}) {\n  ${code}\n}\nexport const used: Entry | undefined = undefined\n`

describe("a comparison of a mark outside the verdict", () => {
  it.each<[string, string]>([
    ["a direct read", "return e.removed!.epoch > read"],
    [
      "an optional chain with ??",
      "return (e.stale.hidden?.epoch ?? -1) > read",
    ],
    [
      "the lower bound of a version",
      "return read >= e.stale.minVersion!.epoch",
    ],
    ["`hiddenAt` of the entry", "return (e.hiddenAt ?? -1) > read"],
    ["a bracket key", 'return e["hiddenAt"]! > read'],
    ["a bracket epoch", 'return e.removed!["epoch"] > read'],
    [
      "the barrier",
      "const r = { appliedEpoch: 1 }\n  return r.appliedEpoch > read",
    ],
    ["an alias of the mark", "const m = e.removed!\n  return m.epoch > read"],
    [
      "an alias of the epoch",
      "const at = e.removed!.epoch\n  return at > read",
    ],
    // Дозволене ім'я не ховає позначки; порушення — саме зв'язування.
    [
      "a mark under the name of another epoch",
      "const state = e.removed\n  return state !== undefined && state.epoch > read",
    ],
    [
      "the same through `!`",
      "const answer = e.stale.hidden!\n  return answer.epoch > read",
    ],
    [
      "the same through `?.` and a bracket key",
      'const page = e?.stale["minVersion"]\n  return page !== undefined && page.epoch > read',
    ],
    [
      "a destructured mark",
      "const { epoch } = e.removed!\n  return epoch > read",
    ],
    [
      "a nested pattern",
      "const { hidden: { epoch } = { epoch: 0 } } = e.stale\n  return epoch > read",
    ],
    [
      "a destructured `hiddenAt`",
      "const { hiddenAt: at = 0 } = e\n  return at > read",
    ],
    [
      "a pattern of a helper",
      "const newer = ({ epoch }: Mark) => epoch > read\n  return newer(e.removed!)",
    ],
    ["an argument of a helper", "return Math.max(e.removed!.epoch, read)"],
    ["arithmetic", "return e.removed!.epoch - read"],
    ["a compound assignment", "e.removed!.epoch += read"],
    ["a reader with a computed key", "return epochs[id]"],
    ["a reader taken, not called", "return epochs.buriedSince"],
    ["a reader in brackets", 'return epochs["buriedSince"](id, read)'],
    [
      "a destructured reader",
      "const { buriedSince: since } = epochs\n  return since(id, read)",
    ],
  ])("%s is refused once", async (_, code) => {
    const messages = await lint(body(code))
    expect(messages).toHaveLength(1)
    // Чотири частини повідомлення: що, правило, виправлення, код.
    expect(messages[0]!.message).toMatch(/^store-verdict\/[a-z-]+: /)
    expect(messages[0]!.message).toMatch(/ Rule: .* Fix: call session\.verdict/)
  })

  // Перелік читачів не росте сам: новий читач позначок `Epochs` додають сюди.
  it.each([
    ...["buriedSince", "evictedSince", "buriedOrEvictedSince", "hiddenSince"],
    ...["lastPairBurial", "tombstoneAt", "hiddenMarkAt", "denied"],
  ])("the reader `%s` is refused through any object", async (name) => {
    const code = `const ctx = { session: { epochs } }\n  return ctx.session.epochs.${name}`
    expect(await lint(body(code))).toHaveLength(1)
  })

  it.each([
    [
      "markedSince",
      'import { markedSince } from "./epoch"\nexport const f = () => markedSince()\n',
    ],
    [
      "an alias of it",
      'export { }\nimport { markedSince as m } from "./epoch"\nexport const f = () => m()\n',
    ],
    [
      "a namespace",
      'import * as marks from "./epoch"\nexport const f = () => marks.markedSince()\n',
    ],
  ])("the helper: %s", async (_, code) => {
    expect(own(await lint(code))).toHaveLength(1)
  })
})

describe("what the zone allows", () => {
  it.each<[string, string]>([
    ["placing `hiddenAt`", "e.hiddenAt = read"],
    ["lifting `hiddenAt`", "delete e.hiddenAt"],
    ["placing the epoch of a slot", "e.removed!.epoch = read"],
    [
      "placing a mark",
      "e.stale.hidden = { epoch: read }\n  return { appliedEpoch: read, hiddenAt: read }",
    ],
    ["the abandoned epoch of a row", "return e.stale.epoch !== undefined"],
    [
      "the epoch of an answer",
      "const answer = { epoch: read }\n  const { epoch } = answer\n  return epoch === answer.epoch",
    ],
    [
      "a call that gives the version epoch",
      "const versions = { epoch: () => id }\n  return versions.epoch()",
    ],
    ["whether a mark stands", "return e.removed !== undefined"],
  ])("%s", async (_, code) => {
    expect(await lint(body(code))).toEqual([])
  })

  it("an exception with its reason", async () => {
    const reason =
      "// eslint-disable-next-line no-restricted-syntax -- the report of marks"
    expect(await lint(body(`${reason}\n  return e.removed!.epoch`))).toEqual([])
  })
})

describe("the effective config", () => {
  const TEMPLATE = "export const id = (t: string) => `trigger:${t}`\n"
  const STANDARD = `export const r = (o: { standard: string }) => o.standard === "x"\n`
  const MARK = "export const m = (e: { hiddenAt: number }) => e.hiddenAt > 1\n"

  it("in the store all three sets act together", async () => {
    const messages = await lint(TEMPLATE + STANDARD + MARK)
    expect(messages.map((m) => m.line)).toEqual([1, 2, 3])
    expect(own(messages).map((m) => m.line)).toEqual([3])
  })

  const selectorsOf = async (file: string) => {
    const config = (await eslint.calculateConfigForFile(join(PKG, file))) as {
      rules: Record<string, [number, ...{ selector: string }[]]>
    }
    const [, ...options] = config.rules["no-restricted-syntax"]!
    return options.map(({ selector }) => selector)
  }

  it("the owners of the marks and the pending files keep the other two", async () => {
    const zone = SELECTORS.map(({ selector }) => selector)
    const others = await selectorsOf("src/data/runtime/__fixture.ts")
    expect(others.length).toBeGreaterThan(0)
    expect(await selectorsOf("src/data/store/subsets.ts")).toEqual([
      ...others,
      ...zone,
    ])
    for (const file of ["verdict.ts", "epoch.ts", "testing/fake-source.ts"])
      expect(await selectorsOf(`src/data/store/${file}`)).toEqual(others)
    for (const file of PENDING) expect(await selectorsOf(file)).toEqual(others)
  })
})

/**
 * А.7: the file, the nearest named function, the field or the reader, and how
 * many times. A new place is a row for the architect, not an edit here.
 */
const PLACES: readonly (readonly [string, string, string, number])[] = [
  // Іде у вердикт.
  ["object-store.ts", "buried", "buriedSince", 2],
  ["object-store.ts", "lost", "evictedSince", 2],
  ["object-store.ts", "clearMarks", "epoch", 2],
  ["object-store.ts", "markerPut", "epoch", 1],
  ["object-store.ts", "insert", "evictedSince", 2],
  ["object-store.ts", "insert", "hiddenSince", 1],
  ["object-store.ts", "put", "epoch", 1],
  ["object-store.ts", "put", "evictedSince", 3],
  ["object-store.ts", "writeBack", "markedSince", 2],
  ["object-store.ts", "remove", "epoch", 1],
  ["overlay.ts", "marked", "markedSince", 1],
  ["readers.ts", "rejectedSince", "epoch", 2],
  ["readers.ts", "rejectedSince", "buriedSince", 1],
  ["receiver.ts", "buriedSinceRead", "buriedSince", 2],
  ["receiver.ts", "evictedSinceRead", "evictedSince", 2],
  ["writer.ts", "lostSince", "buriedSince", 1],
  // Винятки: постановка, звітність, порядок доказів, епоха не позначки.
  ["object-store.ts", "disown", "epoch", 1],
  ["subsets.ts", "placeOwnerHeader", "epoch", 2],
  ["core.ts", "barrierOf", "appliedEpoch", 1],
  ["core.ts", "noteAnswered", "appliedEpoch", 2],
  ["core.ts", "hydrateRights", "appliedEpoch", 1],
  ["core.ts", "replaceRights", "appliedEpoch", 3],
  ["core.ts", "putSection", "appliedEpoch", 1],
  ["core.ts", "promised", "epoch", 3],
  ["core.ts", "syncState", "epoch", 2],
]

const nameOf = (node: ts.Node): string | undefined => {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))
    return node.name?.getText()
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node))
    return undefined
  const { parent } = node
  return ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)
    ? parent.name.getText()
    : undefined
}

/** The nearest named function around a message, and what the message is of. */
function placeOf(
  source: ts.SourceFile,
  { line, column, endLine, endColumn }: ESLint.LintResult["messages"][number]
) {
  const start = source.getPositionOfLineAndCharacter(line - 1, column - 1)
  const end = source.getPositionOfLineAndCharacter(endLine! - 1, endColumn! - 1)
  const text = source.text.slice(start, end)
  let name = "module"
  const walk = (node: ts.Node) => {
    if (node.getStart(source) > start || node.end < end) return
    name = nameOf(node) ?? name
    ts.forEachChild(node, walk)
  }
  walk(source)
  const field = /^markedSince/.exec(text)?.[0] ?? /(\w+)\W*$/.exec(text)![1]!
  return [name, field] as const
}

const STORE = "src/data/store"
const root = join(PKG, STORE)

/** The files the zone judges, from the package root. */
const storeFiles = () =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
    .filter((file) => !/^(?:testing\/|(?:verdict|epoch)\.ts$)/.test(file))
    .map((file) => `${STORE}/${file}`)

describe("the tree", () => {
  it("compares marks only in the places of А.7", async () => {
    // Дерево судиться цілком: без вбудованих винятків і без `ignores` зони.
    const whole = new ESLint({
      cwd: PKG,
      allowInlineConfig: false,
      overrideConfig: {
        files: ["src/data/store/**/*.ts"],
        rules: { "no-restricted-syntax": ["error", ...SELECTORS] },
      },
    })
    const files = storeFiles().map((file) => join(PKG, file))
    const results = await whole.lintFiles(files)
    // Пропущений файл мовчки дав би «нуль місць».
    expect(results.map(({ filePath }) => filePath).sort()).toEqual(
      [...files].sort()
    )
    const found = new Map<string, number>()
    for (const result of results) {
      const text = readFileSync(result.filePath, "utf8")
      const source = ts.createSourceFile(
        result.filePath,
        text,
        ts.ScriptTarget.ES2022,
        true
      )
      const file = relative(root, result.filePath)
      for (const message of syntaxOf(result)) {
        const id = [file, ...placeOf(source, message)].join(" ")
        found.set(id, (found.get(id) ?? 0) + 1)
      }
    }
    const listed = PLACES.map(([file, name, field, count]) => [
      [file, name, field].join(" "),
      count,
    ])
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(listed))
    // Файл без жодного місця у `PENDING` лише ховав би нове порівняння.
    const pending = new Set(PLACES.map(([file]) => `src/data/store/${file}`))
    expect(PENDING.filter((file) => !pending.has(file))).toEqual([])
  }, 120_000)

  it("needs a comment only where a place of А.7 stays", async () => {
    // Чинний конфіг, з винятками на місцях: кожен переведений файл чистий.
    const files = storeFiles().filter((file) => !PENDING.includes(file))
    expect(files.length).toBeGreaterThan(0)
    const results = await eslint.lintFiles(files)
    expect(results).toHaveLength(files.length)
    for (const result of results) {
      expect(own(syntaxOf(result))).toEqual([])
      // Зайвий коментар пережив би місце, яке він дозволяв.
      const kept = PLACES.filter(([f]) => result.filePath.endsWith(`/${f}`))
      const suppressed = result.suppressedMessages.filter((m) =>
        m.message.startsWith("store-verdict/")
      )
      expect(suppressed, result.filePath).toHaveLength(
        kept.reduce((sum, [, , , count]) => sum + count, 0)
      )
    }
  }, 120_000)
})
