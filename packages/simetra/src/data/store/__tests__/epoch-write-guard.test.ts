import { readdirSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const STORE = join(import.meta.dirname, "..")

// Виробничі джерела сховищ; `__tests__` не входить (фікстури будують рядки
// будь-якої епохи напряму).
const files = readdirSync(STORE, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith(".ts"))
  .map((e) => join(e.parentPath, e.name))
  .filter((path) => !path.includes("__tests__"))

/**
 * A form of writing an epoch into store state. Every form is pinned by a
 * negative self-test below, so the guard's own coverage cannot shrink.
 */
type Form =
  /** `versionEpoch: v` in an object literal. */
  | "epoch-property"
  /** `{ versionEpoch }`. */
  | "epoch-shorthand"
  /** `x.versionEpoch = v` (any assignment operator). */
  | "epoch-assignment"
  /** `x["versionEpoch"]`, `x["lazyEpochs"]`, `x["row"]` — forbidden outright. */
  | "element-access"
  /** `x.lazyEpochs.set(field, v)`. */
  | "lazy-set"
  /** Any other use of `lazyEpochs` (an alias, an argument) — forbidden. */
  | "lazy-alias"
  /** `lazyEpochs: <anything but new Map()>`. */
  | "lazy-initializer"
  /** `Object.assign` — forbidden outright in store sources. */
  | "object-assign"
  /** An epoch-carrying value (a row, an entry) put into a slot or a map. */
  | "row-value"
  /** `...row` not followed by `versionEpoch: effectiveEpoch(…)`. */
  | "row-spread"
  /** `heldEpoch(<row>.versionEpoch)` over a row (it has `values`), not a held entry. */
  | "held-epoch-row"

// Місце, де запис епохи поза `effectiveEpoch` правильний, — з причиною.
// Ключ — `файл функція форма стік`: виняток покриває один стік, а не все тіло
// функції. Стік називає `sinkOf`: ліва частина присвоєння (`attempt.result`),
// `<мапа>.set`, а для літерала — куди він іде: змінна, `return` чи виклик
// (`cache.set()`), з шляхом властивостей (`attempt.result.versionEpoch`).
const ALLOWED: Record<string, string> = {
  // Вхідний рядок з відповіді джерела — ще не стан: епоху несе відповідь,
  // а правило застосовує запис у сховище.
  "source.ts serverRow epoch-shorthand return.versionEpoch":
    "builds the incoming row",
  // Елемент `operations` результату `run` — відповідь, а не стан: рядок із
  // нього в сховище пише `writeBack` за правилом епох.
  "source.ts ran row-value return.operations.row":
    "an element of the run answer, not a state write",
  // Запит `run` несе епоху номера на дріт, а не в сховище.
  "source.ts request row-spread server.run()": "the epoch of the request",
  "source.ts request epoch-property server.run().versionEpoch":
    "the epoch of the request",
  "testing/fake-source.ts runWrite row-spread dataRequestSchema.shape.request.safeParse()":
    "the fake parses the request of a run",
  // Маркер підтверджує збережений рядок як є: сервер шле його лише в епосі,
  // рівній епосі `known`, тож епоха збереженого рядка — епоха відповіді.
  "source.ts rowFromMarker row-spread return": "a marker confirms the held row",
  // Рядок-маркер лише вказує на утримуваний рядок, з якого збудовано
  // `known`: у сховище він не йде, його застосовує `ObjectStore.applyMarker`.
  "source.ts markedRow row-value return.marker":
    "a marked row only points at the held row",
  // Копія запису з власною епохою без змін — лише `complete` скидається.
  "section-store.ts resetCompleteness row-spread sections.set()":
    "copies its own epoch",
  "section-store.ts resetCompleteness row-value sections.set":
    "copies its own epoch",
  // Наслідок запитувачу `write-confirm`: рядок ключа вже записав `patchRows`
  // за правилом епох, а в наслідок він лягає з епохою через `heldEpoch`.
  "sync/flight.ts rereadOutcomeOf row-value return.row":
    "the requester's copy of an already written row",
  // Вхід переходу `settleFlight` — доказ `session-start`, не запис стану:
  // `Evidence` несе `versionEpoch` лише варіантом `row-version`, а страж
  // ловить літерал через контекстний тип-об'єднання (рішення архітекторки
  // 27.11).
  "subsets.ts settle row-value return.evidence":
    "a transition input, not a state write",
  // Дефект самотесту: рядок читається з власного запису сховища (`e.row`),
  // його епоха — власна епоха запису.
  "overlay.ts proceed held-epoch-row e.row.versionEpoch":
    "reads the stored row's own epoch",
  // `found` — вхідний рядок повторного читання: `heldEpoch` лише зводить
  // `undefined` до `null` для відповіді запитувачу; у сховище цей рядок не
  // йде (його вже записав `patchRows` за правилом епох).
  "writer.ts  held-epoch-row answer.versionEpoch":
    "normalises the requester's reply, no store write",
  // Відновлення знімка SSR: `own` — епоха, прочитана зі знімка й перевірена
  // `isEpoch`, а не епоха відповіді сервера; тут сховище ще порожнє.
  "ssr.ts parseSlot held-epoch-row restored.row.versionEpoch":
    "restores the epoch read from a snapshot",
  "ssr.ts parseSlot held-epoch-row restored.versionEpoch":
    "restores the epoch read from a snapshot",
  "ssr.ts parseSnapshot held-epoch-row sections.push().entry.versionEpoch":
    "restores the epoch read from a snapshot",
  // Локальна мапа рядків відповіді, не стан: у сховище вони йдуть через `put`.
  "writer.ts readFullAgain row-value got.set": "a local map of answer rows",
  // Рядок шапки з відповіді `run` дельти чекає `commit` її осідання на
  // спробі, не в сховищі: туди його пише `finishDelta` через `writeBack` за
  // правилом епох (`client-write.md` «Спроба й write-back», «Правило епохи write-back»).
  "overlay.ts ranDelta row-value answer.row":
    "the run's answer row held on the attempt until its settle writeBack",
  // Ціль `perform` — вхід викликача на шляху до журналу, а не рядок сховища.
  "perform.ts  epoch-shorthand context.overlay.update().versionEpoch":
    "passes the caller's epoch to the journal",
  "perform.ts  epoch-shorthand context.overlay.markDeletion().versionEpoch":
    "passes the caller's epoch to the journal",
  "perform.ts build row-value commandPackage().target":
    "passes the caller's target to its package",
  // `MutationResult` — відповідь хосту: епоху версій власного запису він
  // називає, а в сховище її пише `writeBack` за правилом епох.
  "overlay.ts resolve row-value attempt.result":
    "the result of a mutation, not state",
  "overlay.ts resolve epoch-property attempt.result.versionEpoch":
    "the epoch the run answered in",
  "perform.ts  epoch-property settledMutation().versionEpoch":
    "a local noop wrote nothing",
  "overlay.ts update epoch-property settledMutation().versionEpoch":
    "a local noop wrote nothing",
  "mutation-status.ts build row-value return.result":
    "the result of a mutation, not state",
  // `RowView` — заморожений показ рядка хосту, а не стан: епоху він бере з
  // утримуваного запису, у сховище з нього нічого не пишеться, а рядок без
  // епохи поля не має, тож `heldEpoch` з його `null` тут не підходить.
  "snapshot.ts computeRowView epoch-shorthand return.versionEpoch":
    "shows the held epoch",
  "snapshot.ts computeRowView row-spread return": "builds a view, not state",
  "snapshot.ts withRefs row-spread return":
    "a view with refs keeps its own epoch",
  "snapshot.ts get row-value cache.set().view": "the cache of row views",
  "include.ts refsOf row-value refs[step.attribute]":
    "the target views of one row view",
  "subsets.ts computeSnapshot row-value base":
    "a self-test defect keeps a view",
  "subsets.ts computeSnapshot row-value kept.set":
    "a self-test defect keeps a view",
  "subsets.ts computeSnapshot row-value refViews.set":
    "the views with refs of a subset",
}

const BASE_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
}

function stripped(n: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isSatisfiesExpression(n)
  )
    n = n.expression
  return n
}

function callOf(n: ts.Expression | undefined, name: string): boolean {
  if (n === undefined) return false
  const c = stripped(n)
  return (
    ts.isCallExpression(c) &&
    ts.isIdentifier(c.expression) &&
    c.expression.text === name
  )
}

// Літерал `null` чи `undefined` на місці утримуваної епохи стер би її:
// копія власної епохи запису — `heldEpoch`, окрема функція з іншим іменем.
const noHeld = (n: ts.Expression | undefined) => {
  if (n === undefined) return true
  const a = stripped(n)
  return (
    a.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(a) && a.text === "undefined") ||
    ts.isVoidExpression(a)
  )
}

const isEffectiveEpoch = (n: ts.Expression | undefined) => {
  if (callOf(n, "heldEpoch")) return true
  if (!callOf(n, "effectiveEpoch")) return false
  return !noHeld((stripped(n!) as ts.CallExpression).arguments[1])
}

const propName = (n: ts.ObjectLiteralElementLike) =>
  n.name !== undefined && ts.isIdentifier(n.name) ? n.name.text : undefined

const setsEpoch = (p: ts.ObjectLiteralElementLike) =>
  ts.isPropertyAssignment(p) &&
  propName(p) === "versionEpoch" &&
  isEffectiveEpoch(p.initializer)

// Найближча функція: безіменна стрілка чи вираз функції без зв'язку з
// іменем — анонімна (""), а не зовнішня функція, тож виняток зовнішньої не
// покриває замикання (на кшталт `apply`, яке вона повертає).
function enclosingFunction(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) &&
      p.name !== undefined &&
      ts.isIdentifier(p.name)
    )
      return p.name.text
    if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      if (ts.isFunctionExpression(p) && p.name !== undefined) return p.name.text
      const bound = p.parent
      return ts.isVariableDeclaration(bound) &&
        bound.initializer === p &&
        ts.isIdentifier(bound.name)
        ? bound.name.text
        : ""
    }
  }
  return ""
}

const textOf = (n: ts.Node) => n.getText().replace(/\s+/g, "")

const isAssignment = (n: ts.Node): n is ts.BinaryExpression =>
  ts.isBinaryExpression(n) &&
  n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  n.operatorToken.kind <= ts.SyntaxKind.LastAssignment

/**
 * Where a write lands: the left side of an assignment, or, for a part of a
 * literal, the place the whole literal goes to with the path of properties.
 * `undefined` — the form is not known: the key of an exception then has no
 * sink, and no exception with a sink covers the write.
 */
function sinkOf(n: ts.Node): string | undefined {
  if (isAssignment(n)) return textOf(n.left)
  let path = ""
  const step = (p: ts.Node) => {
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
      path = `.${textOf(p.name)}${path}`
  }
  step(n)
  for (let p: ts.Node = n.parent; p !== undefined; p = p.parent) {
    if (isAssignment(p)) return `${textOf(p.left)}${path}`
    if (ts.isVariableDeclaration(p)) return `${textOf(p.name)}${path}`
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) return `return${path}`
    if (ts.isCallExpression(p)) {
      const callee = textOf(p.expression)
      // Заморожений літерал іде туди ж, куди й сам літерал.
      if (callee !== "Object.freeze") return `${callee}()${path}`
    } else if (ts.isStatement(p) || ts.isFunctionLike(p)) return undefined
    step(p)
  }
  return undefined
}

interface Scan {
  /** Writes outside the rule: `file:line form`. */
  violations: string[]
  /** Epoch-carrying writes recognised by type that follow the rule. */
  ruled: number
}

/**
 * Epoch writes of one file. AST plus the type checker, not regex: comments
 * and type declarations do not count, and a row is recognised by its type
 * (it carries `versionEpoch`), not by a variable name.
 */
function scan(
  program: ts.Program,
  sf: ts.SourceFile,
  label: string,
  allowed: Record<string, string> = ALLOWED
): Scan {
  const checker = program.getTypeChecker()
  const result: Scan = { violations: [], ruled: 0 }

  const carries = (t: ts.Type | undefined): boolean => {
    if (t === undefined) return false
    const parts = t.isUnion() ? t.types : [t]
    return parts.some(
      (p) => checker.getPropertyOfType(p, "versionEpoch") !== undefined
    )
  }
  const epochCarrying = (value: ts.Expression) =>
    carries(checker.getTypeAtLocation(value)) ||
    carries(checker.getContextualType(value))

  // Значення, що несе епоху, безпечне, коли його епоху вже поставило
  // правило: `mergeVersioned`, літерал з `versionEpoch: effectiveEpoch(…)`,
  // `undefined`, гілки `??`/`||`/`?:` з таких, або `const` з таким значенням.
  function ruledValue(value: ts.Expression, depth = 0): boolean {
    const n = stripped(value)
    if (depth > 8) return false
    if (ts.isIdentifier(n) && n.text === "undefined") return true
    if (callOf(n, "mergeVersioned")) return true
    if (ts.isObjectLiteralExpression(n)) return n.properties.some(setsEpoch)
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    )
      return ruledValue(n.left, depth + 1) && ruledValue(n.right, depth + 1)
    if (ts.isConditionalExpression(n))
      return (
        ruledValue(n.whenTrue, depth + 1) && ruledValue(n.whenFalse, depth + 1)
      )
    if (ts.isIdentifier(n)) {
      const decl = checker.getSymbolAtLocation(n)?.valueDeclaration
      return (
        decl !== undefined &&
        ts.isVariableDeclaration(decl) &&
        (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0 &&
        decl.initializer !== undefined &&
        ruledValue(decl.initializer, depth + 1)
      )
    }
    return false
  }

  function ownEpochArgument(
    arg: ts.Expression | undefined,
    depth = 0
  ): boolean {
    if (arg === undefined || depth > 8) return false
    const a = stripped(arg)
    if (a.kind === ts.SyntaxKind.NullKeyword) return true
    if (ts.isIdentifier(a)) {
      const decl = checker.getSymbolAtLocation(a)?.valueDeclaration
      return (
        decl !== undefined &&
        ts.isVariableDeclaration(decl) &&
        (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0 &&
        decl.initializer !== undefined &&
        ownEpochArgument(decl.initializer, depth + 1)
      )
    }
    if (!ts.isPropertyAccessExpression(a) || a.name.text !== "versionEpoch")
      return false
    const t = checker.getNonNullableType(
      checker.getTypeAtLocation(a.expression)
    )
    const parts = t.isUnion() ? t.types : [t]
    return parts.every(
      (p) =>
        !(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) &&
        checker.getPropertyOfType(p, "values") === undefined
    )
  }

  const flag = (n: ts.Node, form: Form, detail = sinkOf(n)) => {
    const at = `${label} ${enclosingFunction(n)} ${form}`
    if (allowed[detail === undefined ? at : `${at} ${detail}`] !== undefined)
      return
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1
    result.violations.push(
      `${label}:${line} ${form}${detail === undefined ? "" : ` ${detail}`}`
    )
  }
  const sink = (n: ts.Node, value: ts.Expression, detail?: string) => {
    if (!epochCarrying(value)) return
    if (ruledValue(value)) result.ruled++
    else flag(n, "row-value", detail)
  }

  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n)) {
      if (propName(n) === "versionEpoch" && !isEffectiveEpoch(n.initializer))
        flag(n, "epoch-property")
      if (propName(n) === "lazyEpochs") {
        const init = stripped(n.initializer)
        if (
          !ts.isNewExpression(init) ||
          !ts.isIdentifier(init.expression) ||
          init.expression.text !== "Map" ||
          (init.arguments?.length ?? 0) > 0
        )
          flag(n, "lazy-initializer")
      }
      sink(n, n.initializer)
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      if (n.name.text === "versionEpoch") flag(n, "epoch-shorthand")
      sink(n, n.name)
    }
    if (ts.isSpreadAssignment(n) && epochCarrying(n.expression)) {
      const props = n.parent.properties
      if (!props.slice(props.indexOf(n) + 1).some(setsEpoch))
        flag(n, "row-spread")
    }
    if (isAssignment(n)) {
      if (
        ts.isPropertyAccessExpression(n.left) &&
        n.left.name.text === "versionEpoch" &&
        !isEffectiveEpoch(n.right)
      )
        flag(n, "epoch-assignment")
      sink(n, n.right)
    }
    if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      ["versionEpoch", "lazyEpochs", "row"].includes(n.argumentExpression.text)
    )
      flag(n, "element-access")
    if (ts.isPropertyAccessExpression(n) && n.name.text === "lazyEpochs") {
      // Дозволено лише `x.lazyEpochs.get(…)`, `.clear()` і
      // `.set(f, effectiveEpoch(…))`: псевдонім мапи синтаксисом не
      // простежити, тож будь-яке інше вживання заборонено.
      const member = n.parent
      const call = member.parent
      const method =
        ts.isPropertyAccessExpression(member) &&
        member.expression === n &&
        ts.isCallExpression(call) &&
        call.expression === member
          ? member.name.text
          : undefined
      if (method === "set" && ts.isCallExpression(call)) {
        if (!isEffectiveEpoch(call.arguments[1])) flag(n, "lazy-set")
      } else if (method !== "get" && method !== "clear") flag(n, "lazy-alias")
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "set" &&
      n.arguments.length === 2 &&
      !(
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "lazyEpochs"
      )
    )
      sink(n, n.arguments[1]!, textOf(n.expression))
    // `heldEpoch` копіює власну епоху запису сховища. Аргумент — за походженням,
    // а не за формою: лише `null` чи `<запис сховища>.versionEpoch` (тип без
    // `values`, `?.`/`!` знімаються, локальний `const` розкривається до
    // ініціалізатора). Решта — рядок (вхідний чи ні), `any`/`unknown`, голий
    // ідентифікатор — виданий би чужу епоху за власну в обхід `effectiveEpoch`;
    // такі місця перелічені в `ALLOWED`.
    if (ts.isCallExpression(n) && callOf(n, "heldEpoch")) {
      if (!ownEpochArgument(n.arguments[0])) flag(n, "held-epoch-row")
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Object" &&
      n.expression.name.text === "assign"
    )
      flag(n, "object-assign")
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return result
}

// Самотест: кожна форма на вбудованому джерелі — погана червоніє, добра ні.
// Без lib: типи прелюдії самодостатні, а програма будується швидко.
const PRELUDE = `
interface Map<K, V> { set(k: K, v: V): this; get(k: K): V | undefined; clear(): void }
declare var Map: new <K, V>(entries?: [K, V][]) => Map<K, V>
interface Row { key: string; version: number; versionEpoch?: string | null; values: { [k: string]: unknown } }
interface Entry { row: Row | undefined; versionEpoch: string | null; lazyEpochs: Map<string, string | null> }
declare function effectiveEpoch(a: string | null | undefined, b: string | null | undefined): string | null
declare function heldEpoch(a: string | null | undefined): string | null
declare function mergeVersioned(a: Row | undefined, b: Row): Row | undefined
declare const e: Entry
declare const row: Row
declare const f: string
declare const rows: Map<string, Row>
declare const Object: { assign(a: object, b: object): object; freeze<T>(a: T): T }
`

function inlineScan(
  body: string,
  allowed?: Record<string, string>,
  // Файл і функція, чиї винятки судять; `""` — безіменна стрілка.
  { label, name: fn } = { label: "case.ts", name: "write" }
): Scan {
  const name = "/virtual/case.ts"
  const head =
    fn === "" ? "export default () => {" : `export function ${fn}() {`
  const text = `${PRELUDE}\n${head}\n${body}\n}\n`
  const options = { ...BASE_OPTIONS, noLib: true }
  const host = ts.createCompilerHost(options, true)
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true)
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (file, ...rest) =>
    file === name ? sf : original(file, ...rest)
  host.fileExists = (file) => file === name
  host.readFile = (file) => (file === name ? text : undefined)
  const program = ts.createProgram([name], options, host)
  return scan(program, program.getSourceFile(name)!, label, allowed)
}

const sinks = (s: Scan) => s.violations.map((v) => v.slice(v.indexOf(" ") + 1))

const forms = (s: Scan) => s.violations.map((v) => v.split(" ")[1])

const GOOD_ROW = "e.row = mergeVersioned(e.row, row)"
const ENTRY = (row: string, lazy: string) =>
  `const x: Entry = { row: ${row}, versionEpoch: heldEpoch(e.versionEpoch), lazyEpochs: ${lazy} }; rows.get(x.row?.key ?? f)`

const CASES: { form: Form; bad: string; good: string }[] = [
  {
    form: "epoch-property",
    bad: `e.row = { key: "k", version: 1, versionEpoch: "x", values: {} }`,
    good: `e.row = { key: "k", version: 1, versionEpoch: effectiveEpoch("x", e.versionEpoch), values: {} }`,
  },
  {
    form: "epoch-property",
    bad: `e.row = { ...row, versionEpoch: effectiveEpoch(row.versionEpoch, null) }`,
    good: `e.row = { ...row, versionEpoch: heldEpoch(e.versionEpoch) }`,
  },
  {
    form: "epoch-property",
    bad: `e.row = { ...row, versionEpoch: effectiveEpoch(row.versionEpoch, undefined) }`,
    good: `e.row = { ...row, versionEpoch: effectiveEpoch(row.versionEpoch, e.versionEpoch) }`,
  },
  {
    form: "epoch-assignment",
    bad: `e.versionEpoch = effectiveEpoch(row.versionEpoch, null)`,
    good: `e.versionEpoch = heldEpoch(e.versionEpoch)`,
  },
  {
    form: "lazy-set",
    bad: `e.lazyEpochs.set(f, effectiveEpoch(row.versionEpoch, null))`,
    good: `e.lazyEpochs.set(f, effectiveEpoch(row.versionEpoch, e.lazyEpochs.get(f)))`,
  },
  {
    form: "epoch-shorthand",
    bad: `const versionEpoch = "x"; e.row = { key: "k", version: 1, versionEpoch, values: {} }`,
    good: GOOD_ROW,
  },
  {
    form: "epoch-assignment",
    bad: `e.versionEpoch = row.versionEpoch ?? null`,
    good: `e.versionEpoch = effectiveEpoch(row.versionEpoch, e.versionEpoch)`,
  },
  {
    form: "element-access",
    bad: `e["versionEpoch"] = effectiveEpoch(null, null)`,
    good: `e.versionEpoch = effectiveEpoch(null, e.versionEpoch)`,
  },
  {
    form: "lazy-set",
    bad: `e.lazyEpochs.set(f, row.versionEpoch ?? null)`,
    good: `e.lazyEpochs.set(f, effectiveEpoch(row.versionEpoch, e.versionEpoch))`,
  },
  {
    form: "lazy-alias",
    bad: `const m = e.lazyEpochs; m.set(f, effectiveEpoch(null, null))`,
    good: `e.lazyEpochs.clear(); e.lazyEpochs.get(f)`,
  },
  {
    form: "lazy-initializer",
    bad: ENTRY("undefined", `new Map([[f, "x"]])`),
    good: ENTRY("undefined", "new Map()"),
  },
  { form: "object-assign", bad: `Object.assign(e, { row })`, good: GOOD_ROW },
  { form: "row-value", bad: `e.row = row`, good: GOOD_ROW },
  {
    form: "row-value",
    bad: `const r = row; e.row = r`,
    good: `const r = mergeVersioned(e.row, row); e.row = r`,
  },
  {
    form: "row-value",
    bad: ENTRY("row", "new Map()"),
    good: ENTRY("mergeVersioned(e.row, row)", "new Map()"),
  },
  {
    form: "row-value",
    bad: `rows.set(f, row)`,
    good: `rows.set(f, { ...row, versionEpoch: effectiveEpoch(row.versionEpoch, e.versionEpoch) })`,
  },
  {
    form: "held-epoch-row",
    bad: `e.row = { ...row, versionEpoch: heldEpoch(row.versionEpoch) }`,
    good: `e.row = { ...row, versionEpoch: heldEpoch(e.versionEpoch) }`,
  },
  {
    form: "held-epoch-row",
    bad: `const mr = f.length > 0 ? row : undefined; e.versionEpoch = heldEpoch(mr?.versionEpoch)`,
    good: `const me = f.length > 0 ? e : undefined; e.versionEpoch = heldEpoch(me?.versionEpoch)`,
  },
  {
    form: "held-epoch-row",
    bad: `const ep = row.versionEpoch; e.versionEpoch = heldEpoch(ep)`,
    good: `const ep = e.versionEpoch; e.versionEpoch = heldEpoch(ep)`,
  },
  {
    form: "held-epoch-row",
    bad: `e.versionEpoch = heldEpoch((row as Row).versionEpoch)`,
    good: `e.versionEpoch = heldEpoch(null)`,
  },
  {
    form: "row-spread",
    bad: `e.row = { ...row, values: {} }`,
    good: `e.row = { ...row, versionEpoch: effectiveEpoch(row.versionEpoch, e.versionEpoch), values: {} }`,
  },
  {
    form: "row-spread",
    bad: `e.row = { versionEpoch: effectiveEpoch(null, e.versionEpoch), ...row }`,
    good: `e.row = { ...row, versionEpoch: effectiveEpoch(null, e.versionEpoch) }`,
  },
]

describe("epoch write guard self-test", () => {
  it.each(CASES)("$form: flags `$bad`", ({ form, bad }) => {
    expect(forms(inlineScan(bad))).toContain(form)
  })

  it.each(CASES)("$form: passes `$good`", ({ good }) => {
    expect(inlineScan(good).violations).toEqual([])
  })

  // Виняток не покриває решти своєї функції: рядок чи епоха, записані в слот
  // сховища поруч із дозволеним стоком, лишаються порушенням.
  describe("the real exceptions leave every other sink of their function closed", () => {
    const places = [
      ...new Set(
        Object.keys(ALLOWED).map((key) => key.split(" ").slice(0, 2).join(" "))
      ),
    ]
    const SLOT =
      'e.row = row; e.versionEpoch = "x"; e.row = { key: "k", version: 1, versionEpoch: "x", values: {} }'

    it("every exception names its sink", () => {
      expect(
        Object.keys(ALLOWED).filter((key) => key.split(" ").length !== 4)
      ).toEqual([])
    })

    it.each(places)("%s", (place) => {
      const [label, name] = place.split(" ") as [string, string]
      expect(sinks(inlineScan(SLOT, ALLOWED, { label, name }))).toEqual([
        "row-value e.row",
        "epoch-assignment e.versionEpoch",
        "row-value e.row",
        "epoch-property e.row.versionEpoch",
      ])
    })

    it("a frozen literal is named by where it goes, a literal of a variable by the variable", () => {
      const row = '{ key: "k", version: 1, versionEpoch: "x", values: {} }'
      expect(
        sinks(
          inlineScan(
            `e.row = Object.freeze(${row}); const x: Row = ${row}; e.row = x`
          )
        )
      ).toEqual([
        "row-value e.row",
        "epoch-property e.row.versionEpoch",
        "epoch-property x.versionEpoch",
        "row-value e.row",
      ])
    })
  })

  describe("an allowlisted sink", () => {
    const allowed = { "case.ts write row-value got.set": "the one sink" }
    const GOT = "const got = new Map<string, Row>(); got.set(f, row)"

    it("passes itself", () => {
      expect(inlineScan(GOT, allowed).violations).toEqual([])
    })

    it("does not cover another sink of the same function", () => {
      expect(forms(inlineScan(`${GOT}; e.row = row`, allowed))).toEqual([
        "row-value",
      ])
    })

    it("does not cover an anonymous closure of the same function", () => {
      expect(
        forms(
          inlineScan(
            `const got = new Map<string, Row>(); return () => { got.set(f, row) }`,
            allowed
          )
        )
      ).toEqual(["row-value"])
    })
  })
})

describe("epoch writes in src/data/store", () => {
  // Один шлях запису: `null`-відповідь (репліка) не стирає відомої епохи,
  // а нова непорожня її заміняє. Прямий запис поза `effectiveEpoch` уже
  // тричі давав порівняння версій різних епох.
  it("writes an epoch into store state only through effectiveEpoch", () => {
    const labels = files.map((f) => relative(STORE, f))
    expect(labels).toContain("object-store.ts")
    expect(labels).toContain("section-store.ts")
    const program = ts.createProgram(files, {
      ...BASE_OPTIONS,
      lib: ["lib.es2022.d.ts"],
    })
    const scans = new Map(
      files.map((f) => [
        relative(STORE, f),
        scan(program, program.getSourceFile(f)!, relative(STORE, f)),
      ])
    )
    // Записи, визнані за типом рядка, мають знайтись в обох сховищах: інакше
    // типи не розв'язались і гард нічого не доводить.
    expect(scans.get("object-store.ts")!.ruled).toBeGreaterThan(0)
    expect(scans.get("section-store.ts")!.ruled).toBeGreaterThan(0)
    expect([...scans.values()].flatMap((s) => s.violations)).toEqual([])
  }, 60_000)
})
