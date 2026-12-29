import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { STORE, dataProgram, inlineProgram } from "./guard-program"

/*
 * Страж виходу з журналу й осідання спроби (`docs/architecture/client-write.md`
 * «Черга ключа запису й доказ бази»). Запис, знятий з черги повз `leave`,
 * лишився б без виду виходу й збив би лічильник; спроба, осіла повз `settle`,
 * лишила б стан запису, `settled` і вигляди врозбіж. Правила — за символами type checker-а:
 *
 * (exit) Масив `WriteQueue.entries` міняє лише `leave`. Поза ним дозволено
 *     читання: члени `ReadonlyArray`, індекс, `...`, `for…of`, `yield*` — і
 *     `push`, вхід у чергу. Решта — червоне, зокрема псевдонім,
 *     деструктуризація, аргумент і повернення масиву: далі за ними страж уже
 *     не бачить, хто його змінить.
 * (index) З мапи, чиї значення (також через вкладену мапу) — `WriteQueue`,
 *     знімають лише `tidy` і `close`. Поза ними дозволено члени `ReadonlyMap`
 *     і `set`. Мапу впізнаємо за типом, тож псевдонім правила не обходить, а
 *     аргументом чужої функції вона не йде: там тип значення губиться.
 * (resolve) `Attempt.resolve` беруть лише `settle` і `close`.
 *
 * Межа гарантії — випадкова регресія, не навмисний обхід. Не ловить:
 * приведення черги, мапи чи спроби до іншого типу, `Array.prototype.….call`,
 * обчислене ім'я члена, копію `{ ...queue }`, `set`, що кладе порожню чергу на
 * місце наявної.
 */

type Rule = "exit" | "index" | "resolve"

/** Єдині власники дії. Вони живуть у замиканні `createOverlay`. */
const OWNERS: Readonly<Record<Rule, readonly string[]>> = {
  exit: ["leave"],
  index: ["tidy", "close"],
  resolve: ["settle", "close"],
}

const HINT = `Журнал змінено повз єдиного власника. Правило й заміна:
exit — запис із черги знімає лише leave(entry, kind); читай чергу на місці, без псевдоніма, копія — [...queue.entries];
index — чергу з індексу знімає лише tidy(object, key);
resolve — спробу осідає лише settle(entry, attempt, outcome).`

interface Result {
  /** `<файл>:<рядок> <функція> <правило> <форма>`. */
  readonly findings: readonly string[]
  /** Дозволені дії: `<правило> <власник>` → скільки місць. */
  readonly allowed: ReadonlyMap<string, number>
  /** Якорі, що не розв'язались: правило без якоря мовчало б. */
  readonly unresolved: readonly string[]
}

const isNamedFn = (n: ts.Node): n is ts.NamedDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  (ts.isVariableDeclaration(n) &&
    n.initializer !== undefined &&
    (ts.isArrowFunction(n.initializer) ||
      ts.isFunctionExpression(n.initializer))) ||
  (ts.isPropertyAssignment(n) &&
    (ts.isArrowFunction(n.initializer) ||
      ts.isFunctionExpression(n.initializer)))

/** Обгортки, що віддають те саме значення: судимо місце над ними. */
function isSameValue(p: ts.Node, n: ts.Node): boolean {
  if (
    ts.isParenthesizedExpression(p) ||
    ts.isNonNullExpression(p) ||
    ts.isAsExpression(p) ||
    ts.isSatisfiesExpression(p)
  )
    return true
  if (ts.isConditionalExpression(p)) return p.condition !== n
  return (
    ts.isBinaryExpression(p) &&
    (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      p.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
}

/** Чи пише код у це місце: присвоєння, `++`, `delete`, ціль деструктуризації. */
function isWriteTarget(n: ts.Node): boolean {
  const p = n.parent
  if (ts.isBinaryExpression(p))
    return (
      p.left === n &&
      p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
    return (
      p.operator === ts.SyntaxKind.PlusPlusToken ||
      p.operator === ts.SyntaxKind.MinusMinusToken
    )
  if (ts.isDeleteExpression(p)) return true
  if (ts.isForOfStatement(p) || ts.isForInStatement(p))
    return p.initializer === n
  if (
    ts.isParenthesizedExpression(p) ||
    ts.isNonNullExpression(p) ||
    ts.isArrayLiteralExpression(p) ||
    ts.isSpreadElement(p) ||
    ts.isObjectLiteralExpression(p) ||
    (ts.isPropertyAssignment(p) && p.initializer === n)
  )
    return isWriteTarget(p)
  return false
}

function analyze(
  program: ts.Program,
  files: readonly string[],
  overlay: string,
  label: (file: string) => string
): Result {
  const checker = program.getTypeChecker()
  const sf = program.getSourceFile(overlay)
  const statements: readonly ts.Statement[] = sf?.statements ?? []
  const unresolved: string[] = []
  const anchor = <T>(what: string, found: readonly T[]): T | undefined => {
    // Два однойменні якорі — теж не якір: незрозуміло, котрий власник.
    if (found.length !== 1) unresolved.push(`${what} ×${found.length}`)
    return found[0]
  }

  // ------------------------------------------------------------- якорі
  const interfaceOf = (name: string) =>
    statements.filter(
      (s): s is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(s) && s.name.text === name
    )
  const queueType = anchor("WriteQueue", interfaceOf("WriteQueue"))
  const attemptType = anchor("Attempt", interfaceOf("Attempt"))
  const memberOf = (owner: ts.InterfaceDeclaration | undefined, name: string) =>
    anchor(
      `.${name}`,
      (owner?.members ?? []).filter(
        (m) =>
          m.name !== undefined &&
          ts.isIdentifier(m.name) &&
          m.name.text === name
      )
    )
  const entriesDecl = memberOf(queueType, "entries")
  const resolveDecl = memberOf(attemptType, "resolve")

  const factory = anchor(
    "createOverlay",
    statements.filter(
      (s): s is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(s) && s.name?.text === "createOverlay"
    )
  )
  // Лише верхній рівень фабрики й літерал, який вона повертає: однойменна
  // функція глибше чи в іншому файлі власником не стає.
  const members = (factory?.body?.statements ?? []).flatMap(
    (s): readonly ts.Node[] =>
      ts.isVariableStatement(s)
        ? s.declarationList.declarations
        : ts.isReturnStatement(s) &&
            s.expression !== undefined &&
            ts.isObjectLiteralExpression(s.expression)
          ? s.expression.properties
          : [s]
  )
  const ownerNodes = new Map<ts.Node, string>()
  for (const name of new Set(Object.values(OWNERS).flat())) {
    const node = anchor(
      name,
      members.filter((m) => isNamedFn(m) && m.name?.getText() === name)
    )
    if (node !== undefined) ownerNodes.set(node, name)
  }

  // Дозволені читання — з типів мови, не з власного переліку.
  const readsOf = (name: string): ReadonlySet<string> => {
    const symbol = anchor(
      name,
      sf === undefined
        ? []
        : checker
            .getSymbolsInScope(sf, ts.SymbolFlags.Interface)
            .filter((s) => s.name === name)
    )
    return new Set(
      symbol === undefined
        ? []
        : checker
            .getDeclaredTypeOfSymbol(symbol)
            .getProperties()
            .map((p) => p.name)
    )
  }
  const arrayReads = readsOf("ReadonlyArray")
  const mapReads = readsOf("ReadonlyMap")

  // ------------------------------------------------------------ знахідки
  const findings: string[] = []
  const allowed = new Map<string, number>()
  const report = (node: ts.Node, rule: Rule, form: string) => {
    let place = ""
    for (let n = node.parent; !ts.isSourceFile(n); n = n.parent) {
      const owner = ownerNodes.get(n)
      if (owner !== undefined && OWNERS[rule].includes(owner)) {
        const key = `${rule} ${owner}`
        allowed.set(key, (allowed.get(key) ?? 0) + 1)
        return
      }
      if (place === "" && isNamedFn(n)) place = n.name?.getText() ?? ""
    }
    const file = node.getSourceFile()
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1
    findings.push(`${label(file.fileName)}:${line} ${place} ${rule} ${form}`)
  }

  const declares = (s: ts.Symbol | undefined, decl: ts.Node | undefined) =>
    decl !== undefined && (s?.declarations?.includes(decl as never) ?? false)

  /** Мапа черг ключів: `Map<…, WriteQueue>`, також вкладена. */
  const isIndex = (type: ts.Type): boolean => {
    if (type.isUnion()) return type.types.some(isIndex)
    if (type.symbol?.name !== "Map") return false
    const value = checker.getTypeArguments(type as ts.TypeReference)[1]
    if (value === undefined) return false
    const holdsQueue = (t: ts.Type): boolean =>
      t.isUnion() ? t.types.some(holdsQueue) : declares(t.symbol, queueType)
    return holdsQueue(value) || isIndex(value)
  }
  const isIndexNode = (n: ts.Node) => isIndex(checker.getTypeAtLocation(n))

  /** Місце, де опинився живий масив черги; `undefined` — читання чи `push`. */
  const escape = (n: ts.Node): string | undefined => {
    if (isWriteTarget(n)) return "replaced"
    const p = n.parent
    if (isSameValue(p, n)) return escape(p)
    if (ts.isPropertyAccessExpression(p) && p.expression === n)
      return memberUse(p, p.name.text)
    if (ts.isElementAccessExpression(p) && p.expression === n)
      return ts.isStringLiteralLike(p.argumentExpression)
        ? memberUse(p, p.argumentExpression.text)
        : isWriteTarget(p)
          ? "[…] ="
          : undefined
    if (ts.isSpreadElement(p)) return undefined
    if (ts.isForOfStatement(p) && p.expression === n) return undefined
    if (ts.isYieldExpression(p) && p.asteriskToken !== undefined)
      return undefined
    return "alias"
  }
  const memberUse = (access: ts.Node, name: string): string | undefined => {
    if (name === "push") return undefined
    if (!arrayReads.has(name)) return `.${name}`
    return isWriteTarget(access) ? `.${name} =` : undefined
  }

  /** Член `name`, узятий у значення `owner` (вузол звіту — `node`). */
  const takesMember = (
    node: ts.Node,
    name: string,
    owner: ts.Node,
    symbol: ts.Symbol | undefined
  ) => {
    if (name === "entries" && declares(symbol, entriesDecl)) {
      const form = ts.isExpression(node) ? escape(node) : "alias"
      if (form !== undefined) report(node, "exit", form)
    }
    if (name === "resolve" && declares(symbol, resolveDecl))
      report(node, "resolve", ".resolve")
    if (!mapReads.has(name) && name !== "set" && isIndexNode(owner))
      report(node, "index", `.${name}`)
  }

  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n))
      takesMember(
        n,
        n.name.text,
        n.expression,
        checker.getSymbolAtLocation(n.name)
      )
    else if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression)
    )
      takesMember(
        n,
        n.argumentExpression.text,
        n.expression,
        checker.getSymbolAtLocation(n.argumentExpression)
      )
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const name = n.propertyName ?? n.name
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
        takesMember(
          n,
          name.text,
          n.parent,
          checker.getTypeAtLocation(n.parent).getProperty(name.text)
        )
    } else if (
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      ts.isIdentifier(n.name) &&
      n.name.text === "entries"
    ) {
      // Літерал черги: нова черга порожня; готовий масив — заміна чи друге
      // посилання на живий. Скорочений запис завжди несе готовий масив.
      const queue = checker.getContextualType(n.parent)
      const isEmpty =
        ts.isPropertyAssignment(n) &&
        ts.isArrayLiteralExpression(n.initializer) &&
        n.initializer.elements.length === 0
      if (
        !isEmpty &&
        queue !== undefined &&
        declares(
          checker.getNonNullableType(queue).getProperty("entries"),
          entriesDecl
        )
      )
        report(n, "exit", "replaced")
    } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const callee = n.expression
      const isOwnMember =
        ts.isPropertyAccessExpression(callee) && isIndexNode(callee.expression)
      if (!isOwnMember)
        for (const arg of n.arguments ?? [])
          if (isIndexNode(arg)) report(arg, "index", "argument")
    }
    ts.forEachChild(n, visit)
  }
  for (const file of files) visit(program.getSourceFile(file)!)
  return { findings, allowed, unresolved }
}

/** Кожен дозволений власник, у порядку `OWNERS`. */
const EVERY_OWNER = Object.entries(OWNERS)
  .flatMap(([rule, names]) => names.map((name) => `${rule} ${name}`))
  .sort()

describe("journal exit guard on the store", () => {
  const { program, files } = dataProgram()
  const result = analyze(program, files, join(STORE, "overlay.ts"), (f) =>
    relative(STORE, f)
  )

  it("resolves every anchor of the rules", () => {
    expect(result.unresolved).toEqual([])
  })

  it("sees every owner do its action, so no rule is vacuous", () => {
    expect([...result.allowed.keys()].sort()).toEqual(EVERY_OWNER)
  })

  it("finds no exit, index removal or settle outside its owner", () => {
    expect(result.findings, HINT).toEqual([])
  })
})

// ----------------------------------------------------------- самотести

// Програма самотесту йде без бібліотеки мови: правилам треба лише ці типи.
const LIB = `interface ReadonlyArray<T> {
  readonly length: number
  readonly [n: number]: T
  indexOf(x: T): number
  filter(f: (x: T) => boolean): T[]
}
interface Array<T> {
  length: number
  [n: number]: T
  indexOf(x: T): number
  filter(f: (x: T) => boolean): T[]
  push(x: T): number
  pop(): T | undefined
  shift(): T | undefined
  splice(at: number, n: number): T[]
}
interface ReadonlyMap<K, V> { get(k: K): V | undefined; readonly size: number }
interface Map<K, V> {
  get(k: K): V | undefined
  readonly size: number
  set(k: K, v: V): this
  delete(k: K): boolean
  clear(): void
}
interface MapConstructor { new <K, V>(): Map<K, V> }
declare var Map: MapConstructor
`

/** Світ самотесту: `body` — тіло сторонньої функції `bad` у фабриці. */
const world = (body: string) => `interface Entry { id: string }
interface Attempt { live: boolean; resolve(r: string): void }
interface WriteQueue { readonly entries: Entry[]; busy: Attempt | undefined }
declare function helper(x: unknown): void
export function createOverlay() {
  const journal = new Map<string, Map<string, WriteQueue>>()
  const queueOf = (o: string, k: string) => journal.get(o)?.get(k)
  const tidy = (o: string, k: string) => {
    const byKey = journal.get(o)
    byKey!.delete(k)
    if (byKey!.size === 0) journal.delete(o)
  }
  function leave(queue: WriteQueue, entry: Entry) {
    queue.entries.splice(queue.entries.indexOf(entry), 1)
  }
  function settle(attempt: Attempt) { attempt.resolve("ok") }
  function bad(queue: WriteQueue, attempt: Attempt, entry: Entry) {
    ${body}
  }
  return {
    close(attempt: Attempt) { attempt.resolve("closed"); journal.clear() },
  }
}
`

function selfTest(source: string): Result {
  const sources = { "/v/lib.d.ts": LIB, "/v/overlay.ts": source }
  return analyze(
    inlineProgram(sources),
    Object.keys(sources),
    "/v/overlay.ts",
    (f) => f
  )
}

/** Знахідки у `bad` без файлу й рядка: `<правило> <форма>`. */
const flagged = (body: string) =>
  selfTest(world(body)).findings.map((f) => f.replace(/^\S+ bad /, ""))

describe("journal exit guard self-test", () => {
  it("passes the clean world and sees every owner in it", () => {
    const r = selfTest(world(""))
    expect(r.unresolved).toEqual([])
    expect(r.findings).toEqual([])
    expect([...r.allowed.keys()].sort()).toEqual(EVERY_OWNER)
  })

  it.each([
    ["splice", "queue.entries.splice(0, 1)", ["exit .splice"]],
    ["pop", "queue.entries.pop()", ["exit .pop"]],
    ["shift", "queueOf('o', 'k')?.entries.shift()", ["exit .shift"]],
    [
      "a member by string",
      "queue['entries']['splice'](0, 1)",
      ["exit .splice"],
    ],
    ["a method as a value", "const cut = queue.entries.pop", ["exit .pop"]],
    ["length", "queue.entries.length = 0", ["exit .length ="]],
    ["length--", "queue.entries.length--", ["exit .length ="]],
    ["an element", "queue.entries[0] = entry", ["exit […] ="]],
    [
      "a swap by destructuring",
      "[queue.entries[0], queue.entries[1]] = [entry, entry]",
      ["exit […] =", "exit […] ="],
    ],
    [
      "the array replaced",
      "(queue as { entries: Entry[] }).entries = []; queue.entries = []",
      ["exit replaced"],
    ],
    [
      "a queue rebuilt without the entry",
      "const next: WriteQueue = { ...queue, entries: queue.entries.filter((e) => e !== entry) }",
      ["exit replaced"],
    ],
    [
      "a queue rebuilt in shorthand",
      "const entries = queue.entries.filter((e) => e !== entry); const next: WriteQueue = { ...queue, entries }",
      ["exit replaced"],
    ],
    [
      "an alias of the array",
      "const list = queue.entries; list.splice(0, 1)",
      ["exit alias"],
    ],
    [
      "an alias behind a fallback",
      "const list = queueOf('o', 'k')?.entries ?? []; list.splice(0, 1)",
      ["exit alias"],
    ],
    [
      "an alias of the queue",
      "const q = queue; q.entries.splice(0, 1)",
      ["exit .splice"],
    ],
    [
      "destructuring",
      "const { entries } = queue; entries.pop()",
      ["exit alias"],
    ],
    [
      "destructuring under another name",
      "const { entries: list } = queue; list.pop()",
      ["exit alias"],
    ],
    ["the array as an argument", "helper(queue.entries)", ["exit alias"]],
    ["the array returned", "return queue.entries", ["exit alias"]],
    ["delete of the index", "journal.delete('o')", ["index .delete"]],
    ["clear of the index", "journal.clear()", ["index .clear"]],
    ["delete of a key", "journal.get('o')?.delete('k')", ["index .delete"]],
    [
      "delete through an alias",
      "const byKey = journal.get('o')!; byKey.delete('k')",
      ["index .delete"],
    ],
    [
      "delete by destructuring",
      "const { delete: forget } = journal",
      ["index .delete"],
    ],
    ["the index as an argument", "helper(journal)", ["index argument"]],
    ["resolve", "attempt.resolve('x')", ["resolve .resolve"]],
    ["resolve by string", "attempt['resolve']('x')", ["resolve .resolve"]],
    [
      "resolve through the queue",
      "queue.busy?.resolve('x')",
      ["resolve .resolve"],
    ],
    [
      "resolve as a value",
      "const done = attempt.resolve",
      ["resolve .resolve"],
    ],
    [
      "resolve by destructuring",
      "const { resolve } = attempt; resolve('x')",
      ["resolve .resolve"],
    ],
    [
      "a callback inside another function",
      "const go = () => { queue.entries.pop() }",
      ["exit .pop"],
    ],
  ])("flags %s", (_, body, expected) => {
    // Місце останнього випадку — іменована стрілка `go`, не `bad`.
    expect(flagged(body).map((f) => f.replace(/^\S+ go /, ""))).toEqual(
      expected
    )
  })

  it.each([
    ["push", "queue.entries.push(entry)"],
    [
      "reads",
      "queue.entries.length; queue.entries[0]; queue.entries.indexOf(entry)",
    ],
    [
      "a read behind a fallback",
      "(queueOf('o', 'k')?.entries ?? []).filter((e) => e === entry)",
    ],
    ["iteration", "for (const e of queue.entries) helper(e)"],
    ["a change of a copy", "[...queue.entries].splice(0, 1)"],
    [
      "a new empty queue",
      "const q: WriteQueue = { entries: [], busy: undefined }",
    ],
    [
      "entry of a queue into the index",
      "let byKey = journal.get('o'); if (byKey === undefined) journal.set('o', (byKey = new Map())); byKey.set('k', queue)",
    ],
    [
      "namesakes of other types",
      "const box = { entries: [entry], resolve() {} }; box.entries.pop(); box.resolve(); new Map<string, Entry>().delete('k')",
    ],
  ])("passes %s", (_, body) => {
    expect(flagged(body)).toEqual([])
  })

  it("an owner of one rule is no owner of another", () => {
    const source = world("").replace(
      'attempt.resolve("ok")',
      'attempt.resolve("ok"); journal.clear()'
    )
    expect(selfTest(source).findings).toEqual([
      expect.stringMatching(/ settle index \.clear$/),
    ])
  })

  it("a namesake of an owner in another place is no owner", () => {
    expect(flagged("const leave = () => { queue.entries.pop() }")).toEqual([
      expect.stringMatching(/ leave exit \.pop$/),
    ])
  })

  it.each([
    [
      "interface WriteQueue",
      "interface KeyQueue",
      ["WriteQueue ×0", ".entries ×0"],
    ],
    ["resolve(r: string)", "done(r: string)", [".resolve ×0"]],
    ["function leave(", "function exit(", ["leave ×0"]],
    ["const tidy =", "const forget =", ["tidy ×0"]],
    ["function settle(", "function end(", ["settle ×0"]],
    ["close(attempt", "stop(attempt", ["close ×0"]],
  ])("reports the lost anchor «%s»", (from, to, expected) => {
    expect(selfTest(world("").replace(from, to)).unresolved).toEqual(expected)
  })
})
