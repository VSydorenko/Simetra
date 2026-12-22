// Пакет правил лінту коду інтерфейсу (спека моделі інтерфейсу §5.12, ADR-0165).
//
// Один файл без відносних імпортів і без жодного імпорту під час виконання:
// ESLint вантажить його сирим TS через dev-`exports`, а споживач дістає з
// пакета лише поруч із `eslint`.
//
// Власні ідентифікатори правил, а не опції `no-restricted-*`: flat config
// замінює опції правила цілком, і блок споживача затирав би заборони пакета.
//
// Межа гарантії: форма коду в межах одного файлу без аналізу потоку даних —
// ловить випадкову помилку, а не навмисний обхід.
import type { ESLint, Linter, Rule, Scope } from "eslint"

/** Options of {@link simetraInterface}. */
export type SimetraInterfaceOptions = {
  /** Globs of the client interface code the rules apply to. */
  files: string[]
  /** Globs excluded from `files`, for example tests. */
  ignores?: string[]
  /**
   * Glob of the list component folder, for example `src/ui/list/**`. Scrolling
   * and virtualization are allowed only there; without it they are refused
   * everywhere.
   */
  list?: string
}

// Структурний зріз вузла AST: типи ESTree й TypeScript-ESTree прийшли б із
// пакетів, яких цей вхід не тягне
type AstNode = {
  type: string
  parent: AstNode
  name?: string
  value?: unknown
  computed?: boolean
  importKind?: string
  exportKind?: string
  object?: AstNode
  property?: AstNode
  key?: AstNode
  id?: AstNode
  init?: AstNode | null
  left?: AstNode
  right?: AstNode
  source?: AstNode | null
  imported?: AstNode
  local?: AstNode
  specifiers?: AstNode[]
  properties?: AstNode[]
  quasis?: { value: { cooked?: string } }[]
  expressions?: AstNode[]
  expression?: AstNode
  moduleReference?: AstNode
}

type Visitors = Record<string, (node: AstNode) => void>
type Report = (
  node: AstNode,
  messageId: string,
  data?: Record<string, string>
) => void

function rule(
  messages: Record<string, string>,
  visitors: (report: Report, context: Rule.RuleContext) => Visitors
): Rule.RuleModule {
  return {
    meta: { type: "problem", schema: [], messages },
    create(context) {
      const report: Report = (node, messageId, data) =>
        context.report({
          node: node as unknown as Rule.Node,
          messageId,
          data,
        })
      return visitors(report, context) as unknown as Rule.RuleListener
    },
  }
}

/** Ім'я члена, відоме статично: `a.x`, `a["x"]`, ``a[`x`]``. */
function staticName(key: AstNode | undefined, computed: boolean | undefined) {
  if (!key) return undefined
  if (!computed && key.type === "Identifier") return key.name
  if (key.type === "Literal" && typeof key.value === "string") return key.value
  if (key.type === "TemplateLiteral" && key.expressions?.length === 0)
    return key.quasis?.[0]?.value.cooked
  return undefined
}

const memberName = (node: AstNode) => staticName(node.property, node.computed)

/**
 * `const { member } = object` і його форми присвоєння — той самий доступ до
 * члена. Лише з названого об'єкта: проп чи параметр з тим самим ім'ям законні.
 */
function destructuredMember(
  object: string,
  member: string,
  onProperty: (node: AstNode) => void
): Visitors {
  const check = (
    pattern: AstNode | undefined,
    from: AstNode | null | undefined
  ) => {
    if (pattern?.type !== "ObjectPattern" || from?.name !== object) return
    for (const p of pattern.properties ?? [])
      if (staticName(p.key, p.computed) === member) onProperty(p)
  }
  return {
    VariableDeclarator: (node) => check(node.id, node.init),
    AssignmentExpression: (node) => check(node.left, node.right),
    AssignmentPattern: (node) => check(node.left, node.right),
  }
}

// Мережа

const NETWORK_NAMES = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
])
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"])
// `typeof fetch` у типі мережі не викликає
const TYPE_PARENTS = new Set([
  "TSTypeReference",
  "TSInterfaceHeritage",
  "TSClassImplements",
  "TSTypeQuery",
  "TSQualifiedName",
])

/**
 * Посилання на глобали з `names`. Дві гілки: глобал без оголошення
 * (`through`) і глобал, оголошений `languageOptions.globals` чи lib (змінна
 * без `defs`). Локальна змінна чи параметр з тим самим ім'ям сюди не входять.
 */
function globalReferences(scope: Scope.Scope, names: Set<string>) {
  return [
    ...scope.variables
      .filter((v) => v.defs.length === 0 && names.has(v.name))
      .flatMap((v) => v.references),
    ...scope.through.filter((r) => names.has(r.identifier.name)),
  ]
    .map((r) => r.identifier as unknown as AstNode)
    .filter((identifier) => !TYPE_PARENTS.has(identifier.parent.type))
}

const noDirectNetwork = rule(
  {
    network:
      'The global "{{name}}" is used in interface code. Interface code gets and changes data only through the data core; own loading bypasses it and shows a skeleton after the data. Fix: read with useRow or useRows and write with the writer of useWriter from "simetra/data/react" (simetra/no-direct-network).',
  },
  (report, context) => ({
    Program(program) {
      const scope = context.sourceCode.getScope(program as unknown as Rule.Node)
      for (const identifier of globalReferences(scope, NETWORK_NAMES))
        report(identifier, "network", { name: identifier.name! })
      for (const identifier of globalReferences(scope, GLOBAL_OBJECTS)) {
        let node = identifier
        // `window.self.fetch` — той самий глобальний об'єкт
        while (
          node.parent.type === "MemberExpression" &&
          node.parent.object === node &&
          GLOBAL_OBJECTS.has(memberName(node.parent) ?? "")
        )
          node = node.parent
        const { parent } = node
        if (parent.type !== "MemberExpression" || parent.object !== node)
          continue
        const name = memberName(parent)
        if (name && NETWORK_NAMES.has(name)) report(parent, "network", { name })
      }
    },
  })
)

// Імпорти

/**
 * Усі форми, якими файл тягне модуль за літералом. `allowTypes` — пропускати
 * типові форми: тип пулу не створює.
 */
function moduleImports(
  onSource: (source: string, node: AstNode) => void,
  o: { allowTypes?: boolean } = {}
): Visitors {
  const check = (node: AstNode | null | undefined) => {
    if (node?.type === "Literal" && typeof node.value === "string")
      onSource(node.value.trim(), node)
  }
  const typeOnly = (
    node: AstNode,
    kind: "importKind" | "exportKind"
  ): boolean =>
    o.allowTypes === true &&
    (node[kind] === "type" ||
      (node.specifiers !== undefined &&
        node.specifiers.length > 0 &&
        node.specifiers.every((s) => s[kind] === "type")))
  return {
    ImportDeclaration: (node) => {
      if (!typeOnly(node, "importKind")) check(node.source)
    },
    ExportNamedDeclaration: (node) => {
      if (!typeOnly(node, "exportKind")) check(node.source)
    },
    ExportAllDeclaration: (node) => check(node.source),
    ImportExpression: (node) => check(node.source),
    TSImportEqualsDeclaration: (node) => {
      if (!(o.allowTypes && node.importKind === "type"))
        check(node.moduleReference?.expression)
    },
  }
}

const forbiddenImport = (
  pattern: RegExp,
  message: string,
  o: { allowTypes?: boolean } = {}
) =>
  rule({ import: message }, (report) =>
    moduleImports((source, node) => {
      if (pattern.test(source)) report(node, "import", { source })
    }, o)
  )

const noDbDriver = forbiddenImport(
  /^(?:pg|pg-.+|postgres|@neondatabase\/.+|@vercel\/postgres|@electric-sql\/pglite|slonik)(?:\/.*)?$/u,
  '"{{source}}" is a database driver. Only the server code that owns the connection pool imports a driver; `import type` is allowed. Fix: remove the import and reach the database through the server runtime that owns the pool; interface code uses the hooks of "simetra/data/react" (simetra/no-db-driver).',
  { allowTypes: true }
)

const noServerEntry = forbiddenImport(
  /^simetra\/server(?:\/.*)?$/u,
  '"{{source}}" is a server entry. Client interface code never imports simetra/server, types included. Fix: use "simetra/data" or "simetra/data/react", and take shared types from "simetra/model" (simetra/no-server-entry).'
)

const noTestingEntry = forbiddenImport(
  /^simetra\/[^/]+\/testing(?:\/.*)?$/u,
  '"{{source}}" is a testing entry. Application code never imports simetra/*/testing. Fix: import the production entry of the same tier, for example "simetra/data" instead of "simetra/data/testing" (simetra/no-testing-entry).'
)

// Форми коду

// Атрибут — і `JSXAttribute`, і ключ у props `createElement`: код без JSX
// пише `createElement(type, { onScroll })`
const CREATE_ELEMENT =
  ":matches(CallExpression[callee.name='createElement'], CallExpression[callee.property.name='createElement'])"
const attributeSelector = (name: string) =>
  `JSXAttribute[name.name='${name}'], ${CREATE_ELEMENT} > ObjectExpression > Property:matches([key.name='${name}'], [key.value='${name}'])`

const noUseOptimistic = rule(
  {
    optimistic:
      'useOptimistic is used. Only the data core shows an optimistic value, so it stays consistent with the confirmed data. Fix: write with the writer of useWriter from "simetra/data/react" and show the progress with useMutation or the row state, never an unconfirmed value (simetra/no-use-optimistic).',
  },
  (report) => {
    const hit = (node: AstNode | undefined, computed?: boolean) => {
      if (node && staticName(node, computed) === "useOptimistic")
        report(node, "optimistic")
    }
    return {
      ImportDeclaration: (node) => {
        if (node.source?.value !== "react") return
        for (const s of node.specifiers ?? []) hit(s.imported)
      },
      ExportNamedDeclaration: (node) => {
        if (node.source?.value !== "react") return
        for (const s of node.specifiers ?? []) hit(s.local)
      },
      // Реекспорт усього модуля віддає й `useOptimistic`
      ExportAllDeclaration: (node) => {
        if (node.source?.value === "react") report(node, "optimistic")
      },
      MemberExpression: (node) => hit(node.property, node.computed),
      ...destructuredMember("React", "useOptimistic", (node) =>
        report(node, "optimistic")
      ),
    }
  }
)

const noSuppressHydrationWarning = rule(
  {
    hydration:
      "suppressHydrationWarning is used. It hides a difference between the server and the client render instead of removing it. Fix: delete it and render the same value on both sides; move browser-only values into an effect (simetra/no-suppress-hydration-warning).",
  },
  (report) => ({
    [attributeSelector("suppressHydrationWarning")]: (node) =>
      report(node, "hydration"),
  })
)

const noMathRandom = rule(
  {
    random:
      "Math.random is used in interface code. A random value in render differs between the server and the client. Fix: use useId from React for element ids, or take the value from the data (simetra/no-math-random).",
  },
  (report) => ({
    MemberExpression: (node) => {
      if (node.object?.name === "Math" && memberName(node) === "random")
        report(node, "random")
    },
    ...destructuredMember("Math", "random", (node) => report(node, "random")),
  })
)

const scrollOnlyInList = rule(
  {
    virtual:
      '"{{source}}" is imported outside the list component. Only the list component virtualizes rows, so the scroll anchor lives in one place. Fix: render VirtualList or ListHost from "simetra/ui", or move this code into the folder passed as `list` to simetraInterface (simetra/scroll-only-in-list).',
    attribute:
      'onScroll is used outside the list component. Only the list component handles scrolling, because state changes on scroll make it stutter. Fix: render VirtualList or ListHost from "simetra/ui", or move this code into the folder passed as `list` to simetraInterface (simetra/scroll-only-in-list).',
    listener:
      'addEventListener("scroll") is used outside the list component. Only the list component listens to scrolling. Fix: render VirtualList or ListHost from "simetra/ui", or move this code into the folder passed as `list` to simetraInterface (simetra/scroll-only-in-list).',
  },
  (report) => ({
    ...moduleImports((source, node) => {
      if (/^@tanstack\/react-virtual(?:\/|$)/u.test(source))
        report(node, "virtual", { source })
    }),
    [attributeSelector("onScroll")]: (node) => report(node, "attribute"),
    "CallExpression[callee.property.name='addEventListener'][arguments.0.value='scroll']":
      (node) => report(node, "listener"),
  })
)

const rules = {
  "no-direct-network": noDirectNetwork,
  "no-use-optimistic": noUseOptimistic,
  "no-suppress-hydration-warning": noSuppressHydrationWarning,
  "no-math-random": noMathRandom,
  "scroll-only-in-list": scrollOnlyInList,
  "no-db-driver": noDbDriver,
  "no-server-entry": noServerEntry,
  "no-testing-entry": noTestingEntry,
}

/**
 * ESLint plugin with the interface rules, to enable a single rule on other
 * files: `plugins: { simetra: simetraPlugin }`, then `"simetra/<rule>"`.
 */
export const simetraPlugin: ESLint.Plugin & {
  rules: Record<string, Rule.RuleModule>
} = { meta: { name: "simetra" }, rules }

/**
 * Flat config blocks that enable every interface rule on the client interface
 * code of an application. The blocks set no parser: the config of the
 * application provides the one for TypeScript and JSX.
 */
export function simetraInterface(
  options: SimetraInterfaceOptions
): Linter.Config[] {
  const { files, ignores = [], list } = options
  const all: Linter.Config = {
    name: "simetra/interface",
    files,
    ignores,
    plugins: { simetra: simetraPlugin },
    rules: Object.fromEntries(
      Object.keys(rules).map((id) => [`simetra/${id}`, "error" as const])
    ),
  }
  if (list === undefined) return [all]
  return [
    all,
    {
      name: "simetra/interface-list",
      files: [list],
      rules: { "simetra/scroll-only-in-list": "off" },
    },
  ]
}
