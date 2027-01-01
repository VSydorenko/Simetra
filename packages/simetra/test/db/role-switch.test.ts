// Статичний тест моделі з'єднання тестів (спека профілю §10.3, запобіжники
// 1–3). Перемикання ролі сесії, `session authorization` і `set_config` — лише
// в дозволених формах і в місцях, названих поіменно нижче: дозволений
// перелік, а не чорний список, тож нова форма чи нове місце — збій, доки його
// не названо з причиною. Так само тримаються літерал ролі `postgres` у SQL
// файлів `db` і параметр `options` адреси тестів.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  ALLOWED_SETTINGS,
  ROLE_FORM as ROLE_FORM_RULE,
  SETTING_CONSTANTS,
  SET_CONFIG as SET_CONFIG_RULE,
  SHELL_FILE,
  allowedSettingArg,
} from "../../src/server/session-rules"

const REPO = fileURLToPath(new URL("../../../../", import.meta.url))

// DB-тести, помічники, unit-тести й продовий код обох пакетів
const ROOTS = [
  "packages/simetra/src",
  "packages/simetra/test",
  "packages/designer/src",
  "packages/designer/test",
]

// Сталі налаштувань, дозволені підстановкою першим аргументом `set_config`,
// — `SETTING_CONSTANTS` таблиці правил `src/server/session-rules.ts`; тут їх
// закріплює літерал (тест «the rule table» нижче).

/** Файли, де `set_config($1` — форма помічника, а не обхід переліку. */
const PARAMETER_SETTING_FILES = [
  "packages/simetra/test/db/connection.ts",
  "packages/simetra/test/db/rights-seed.ts",
]

// Цілі `SET LOCAL ROLE ${…}`, дозволені без винятку в тестах і помічниках:
// роль платформи, роль запиту, власник чи тегована роль прогону. Ні роль
// Supabase, ні роль входу ціллю не бувають
const ALLOWED_TARGET =
  /^(PLATFORM_ROLES\.|testRoleFor\(|PROVIDER_API_ROLES\.(?:user|anonymous)\b|PROVIDER_API_ROLES\[(?!["'`])[^\]]+\]|PROVIDER_OWNER_ROLES(?![.[\w])|readRoleOf\(|testRoleName\()/

interface Exception {
  file: string
  reason: string
  /** Лише в тілах цих функцій файла; без поля — у всьому файлі. */
  within?: string[]
}

const EXPECTED_SQL = "expected SQL or data of the compiler or vet checks"

const ROLE_SWITCH_EXCEPTIONS: Exception[] = [
  // Місця, які модель з'єднання вводить сама
  {
    file: "packages/simetra/test/db/connection.ts",
    reason:
      "the helpers of the connection model: the escape to the superuser, another login in the transaction, the return to the start role, the request and command roles, the named settings",
    within: [
      "asStackSuperuser",
      "asSessionLogin",
      "restoreOwnerRole",
      "superuserClient",
      "asRole",
      "commandAs",
      "commandSteps",
      "setLocalSetting",
    ],
  },
  {
    file: "packages/simetra/test/db/connection.test.ts",
    reason: "the statement order of the connection-model helpers",
  },
  {
    file: "packages/simetra/test/db/role-switch.test.ts",
    reason: "this test: the reasons of its exceptions name the forms",
  },
  {
    file: "packages/simetra/test/db/profile.ts",
    reason:
      "SUPERUSER_PRELUDE: the one form the superuser connections of the guard and the sweep take",
  },
  {
    file: "packages/simetra/test/db/profile.test.ts",
    reason: "the statements of SUPERUSER_PRELUDE",
  },
  {
    file: "packages/simetra/test/db/auth.ts",
    reason:
      "signUp on postgres: the insert of the auth login role from the login superuser, and the return to the caller's session_user and current_user",
    within: ["signUp"],
  },
  {
    file: "packages/simetra/test/db/pgtap.ts",
    reason:
      "the runner's own marker and claims set_config($1, SET LOCAL ROLE of the suite's request role, and the forms it refuses inside a suite",
  },
  {
    file: "packages/simetra/test/db/pgtap.test.ts",
    reason:
      "the statement order of the runner and the role switches it refuses inside a suite",
  },
  // Продовий SQL з власних спек
  {
    file: "packages/simetra/src/schema/apply/postgres-cluster.ts",
    reason: "the superuser prelude of `roles` (ПГ-2a)",
  },
  {
    file: "packages/simetra/src/schema/apply/platform-roles.ts",
    reason:
      "ALTER ROLE … SET role of a login role from LOGIN_ROLE_SETTINGS: the signals consumer cannot SET ROLE (ПГ-4)",
    within: ["loginSettingSql"],
  },
  {
    file: "packages/simetra/src/schema/apply/foreign-execute.ts",
    reason:
      "the REVOKE the refusal prints for a grant by another role than the owner: the text is never executed by the platform",
    within: ["revokeSql"],
  },
  {
    file: "packages/designer/src/schema-engine/apply-database.ts",
    reason: "ApplyDatabase.statement runs without a start role (ПГ-2a)",
  },
  {
    file: "packages/designer/src/copy/snapshot.ts",
    reason:
      "the temporary copy only: replays the whitelisted database and role settings of the target with ALTER … SET … FROM CURRENT; the connection is the copy's own superuser",
    within: ["copySettings"],
  },
  ...["snapshot.db.test.ts", "snapshot-cluster.db.test.ts"].map((file) => ({
    file: `packages/designer/src/copy/__tests__/${file}`,
    reason:
      "reads and writes on the temporary copy under each role of the target, and a target whose objects belong to the role of the plan",
  })),
  {
    file: "packages/designer/src/io/report.ts",
    reason:
      "text for a person: the settings printed above the queries of the row checks, which the person runs; the tool itself executes none of it",
    within: ["settingsLines"],
  },
  {
    file: "packages/designer/src/__tests__/cli.test.ts",
    reason: "the expected text of those printed settings",
  },
  {
    file: "packages/simetra/src/compiler/messages.ts",
    reason: "the text of the diagnostic that names the forbidden forms",
  },
  {
    file: "packages/simetra/src/model/schemas/project.ts",
    reason: "the list of forbidden settings (role, session_authorization)",
  },
  {
    // Місце ролі в `src/server` — з таблиці правил, не з другої копії.
    file: `packages/simetra/src/server/${SHELL_FILE}`,
    reason:
      "the transaction shell: SET LOCAL ROLE of the command role, the settings of the mode rows",
  },
  {
    file: "packages/simetra/src/schema/apply/settings.ts",
    reason: "set_config of the settings list of the project",
  },
  {
    file: "packages/simetra/src/schema/apply/function-checks.ts",
    reason: "set_config from proconfig",
  },
  {
    file: "packages/simetra/src/schema/apply/rights-maintenance.ts",
    reason: "MAINTENANCE_ON, its parameter is RIGHTS_MAINTENANCE_SETTING",
  },
  {
    file: "packages/simetra/src/compiler/mechanics-units.ts",
    reason:
      "the row-version setting per relation and synchronous_commit of the mechanics units",
  },
  // Unit-тести: форми — очікуваний SQL чи дані перевірок компілятора й `vet`
  ...[
    "packages/simetra/src/compiler/__tests__/closed-forms.test.ts",
    "packages/simetra/src/compiler/__tests__/function-body.test.ts",
    "packages/simetra/src/compiler/__tests__/event-subscriptions.test.ts",
    "packages/simetra/src/compiler/__tests__/heads.test.ts",
    "packages/simetra/src/compiler/__tests__/stage-integrity.test.ts",
    "packages/simetra/src/compiler/__tests__/storage-units.test.ts",
    "packages/simetra/src/compiler/__tests__/mechanics-units.test.ts",
    "packages/simetra/src/compiler/__tests__/fixtures/platform-catalog-forms.ts",
    "packages/simetra/src/schema/apply/__tests__/execute.test.ts",
    "packages/simetra/src/schema/apply/__tests__/foreign-execute.test.ts",
    "packages/simetra/src/schema/apply/__tests__/platform-roles.test.ts",
    "packages/simetra/src/schema/apply/__tests__/postgres-cluster.test.ts",
    "packages/simetra/src/schema/apply/__tests__/state.test.ts",
    "packages/simetra/src/server/__tests__/db-transaction-oracle.test.ts",
    "packages/simetra/src/server/__tests__/db-transaction-paths.test.ts",
    "packages/simetra/src/server/__tests__/db-transaction.test.ts",
    "packages/simetra/src/server/__tests__/harness.ts",
    "packages/simetra/src/server/__tests__/runtime.test.ts",
    "packages/designer/src/schema-engine/__tests__/read-only.test.ts",
    "packages/simetra/test/server-sources.test.ts",
  ].map((file) => ({ file, reason: EXPECTED_SQL })),
  // DB-тести, прив'язані до стека
  {
    file: "packages/designer/src/__tests__/roles-tool.postgres.db.test.ts",
    reason:
      "the roles tool on a tagged cluster (ПГ-2a): its check reads as the superuser, a database-level SET role is the case under test, and a login role reaches a request role only by SET ROLE",
  },
]

// Літерал ролі `postgres` у SQL файлів `db`: ім'я — дані T0
// (`PROVIDER_OWNER_ROLES`). Тимчасові — до задачі-власника
const POSTGRES_LITERAL_EXCEPTIONS: Exception[] = [
  {
    file: "packages/designer/src/copy/__tests__/snapshot-cluster.db.test.ts",
    reason:
      "a target in its own container whose role postgres is an ordinary one: the copy must not make it a superuser",
  },
]

// `options` адреси тестів дописує лише `withSessionOptions`, DSN ролі входу
// будує лише `loginUrl`
const OPTIONS_EXCEPTIONS: Exception[] = [
  ...[
    "snapshot.db.test.ts",
    "snapshot-cluster.db.test.ts",
    "snapshot.test.ts",
  ].map((file) => ({
    file: `packages/designer/src/copy/__tests__/${file}`,
    reason:
      "the address of the temporary copy or of a made-up target, not of the stack: the start role is taken off or read there",
  })),
  {
    file: "packages/simetra/test/db/connection.ts",
    reason: "the two helpers that own the options parameter and the login",
    within: ["loginUrl", "withSessionOptions"],
  },
  {
    file: "packages/simetra/test/db/profile.ts",
    reason: "the profile data that defines the start role of the test URL",
  },
  ...[
    "packages/simetra/test/db/connection.test.ts",
    "packages/simetra/test/db/profile.test.ts",
    "packages/simetra/test/db/stack-guard.test.ts",
    "packages/simetra/test/db/role-switch.test.ts",
  ].map((file) => ({
    file,
    reason: "asserts the shape of the test URL or names the forms",
  })),
]

function sources(dir: string): string[] {
  return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory())
        return entry.name === "node_modules" || entry.name === "dist"
          ? []
          : sources(path)
      return /\.tsx?$/.test(entry.name) ? [path] : []
    }
  )
}

interface Source {
  file: string
  /** Текст з коментарями, заміненими пробілами: позиції ті самі, що в AST. */
  code: string
  ast: ts.SourceFile
}

// AST, а не regex: шаблон `/*` у рядку (glob) інакше «відкрив» би коментар
function parse(
  file: string,
  text: string = readFileSync(join(REPO, file), "utf8")
): Source {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  // Одиниці UTF-16, як і позиції AST
  const units = text.split("")
  const visit = (node: ts.Node): void => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? []),
    ])
      for (let i = range.pos; i < range.end; i++)
        if (units[i] !== "\n") units[i] = " "
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return { file, code: units.join(""), ast }
}

const SOURCES = ROOTS.flatMap(sources)
  .sort()
  .map((file) => parse(file))
const BY_FILE = new Map(SOURCES.map((s) => [s.file, s]))

/** Файли тестів і помічників: дозволені форми діють лише в них. */
function isTestSource(file: string): boolean {
  return (
    file.includes("/__tests__/") ||
    file.startsWith("packages/simetra/test/") ||
    file.startsWith("packages/designer/test/")
  )
}

/** Файли проєкту `db`: без `.postgres.` у назві. */
function isDbFile(file: string): boolean {
  return file.endsWith(".db.test.ts") && !file.includes(".postgres.")
}

interface Hit {
  file: string
  line: number
  index: number
  text: string
}

function hitsOf(source: Source, pattern: RegExp): Hit[] {
  return [...source.code.matchAll(pattern)].map((match) => ({
    file: source.file,
    line: source.code.slice(0, match.index).split("\n").length,
    index: match.index,
    text: source.code
      .slice(match.index, match.index + 90)
      .split("\n")[0]!
      .trim(),
  }))
}

// Діапазони тіл названих функцій файла: оголошення функції чи стала з
// функцією
function functionRanges(
  source: Source,
  names: readonly string[]
): [number, number][] {
  const ranges: [number, number][] = []
  const visit = (node: ts.Node): void => {
    const name =
      ts.isFunctionDeclaration(node) && node.name !== undefined
        ? node.name.text
        : ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.initializer !== undefined &&
            (ts.isArrowFunction(node.initializer) ||
              ts.isFunctionExpression(node.initializer))
          ? node.name.text
          : undefined
    if (name !== undefined && names.includes(name))
      ranges.push([node.getStart(), node.getEnd()])
    ts.forEachChild(node, visit)
  }
  visit(source.ast)
  return ranges
}

/**
 * Перевірка з дозволеним переліком місць: збіг, якого не покриває виняток, —
 * порушення; виняток без жодного збігу у своєму файлі — застарілий.
 */
function check(
  hits: readonly Hit[],
  exceptions: readonly Exception[]
): { violations: string[]; stale: string[] } {
  const used = new Set<Exception>()
  const violations: string[] = []
  for (const hit of hits) {
    const exception = exceptions.find(
      (e) =>
        e.file === hit.file &&
        (e.within === undefined ||
          functionRanges(BY_FILE.get(e.file)!, e.within).some(
            ([from, to]) => hit.index >= from && hit.index < to
          ))
    )
    if (exception === undefined)
      violations.push(`${hit.file}:${hit.line}: ${hit.text}`)
    else used.add(exception)
  }
  const stale = exceptions
    .filter((e) => !used.has(e))
    .map((e) => `${e.file}: ${e.reason}`)
  return { violations, stale }
}

const targetOf = (text: string): string => text.trim().replace(/!$/, "")

/** Сталі з дозволеною ціллю, які експортує помічник тестів `source`. */
function helperConstantsOf(source: Source): string[] {
  return source.ast.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ? statement.declarationList.declarations.flatMap((d) =>
          ts.isIdentifier(d.name) &&
          d.initializer !== undefined &&
          ALLOWED_TARGET.test(targetOf(d.initializer.getText()))
            ? [d.name.text]
            : []
        )
      : []
  )
}

const HELPER_CONSTANTS = new Set(
  SOURCES.filter(
    (s) =>
      s.file.endsWith(".support.ts") ||
      s.file.includes("/support/") ||
      s.file.startsWith("packages/simetra/test/db/")
  ).flatMap(helperConstantsOf)
)

interface Declaration {
  name: string
  /** Область видимості: блок, файл, цикл чи функція параметра. */
  scope: [number, number]
  at: number
  /** Ініціалізатор сталої; без нього (параметр, `let`, деструктуризація) — будь-яка роль. */
  target?: string
}

function declarationsOf(source: Source): Declaration[] {
  const found: Declaration[] = []
  const scopeOf = (node: ts.Node): [number, number] => {
    let scope: ts.Node = node.parent
    while (
      !ts.isBlock(scope) &&
      !ts.isSourceFile(scope) &&
      !ts.isModuleBlock(scope) &&
      !ts.isCaseBlock(scope) &&
      !ts.isForStatement(scope) &&
      !ts.isForOfStatement(scope) &&
      !ts.isForInStatement(scope) &&
      !ts.isFunctionLike(scope)
    )
      scope = scope.parent
    return [scope.getStart(), scope.getEnd()]
  }
  const bind = (
    name: ts.BindingName,
    scope: [number, number],
    target?: string
  ): void => {
    if (ts.isIdentifier(name))
      found.push({ name: name.text, scope, at: name.getStart(), target })
    else
      for (const element of name.elements)
        if (!ts.isOmittedExpression(element)) bind(element.name, scope)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      const constant =
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0
      bind(
        node.name,
        scopeOf(node),
        constant && ts.isIdentifier(node.name) && node.initializer !== undefined
          ? targetOf(node.initializer.getText())
          : undefined
      )
    } else if (ts.isParameter(node))
      bind(node.name, [node.parent.getStart(), node.parent.getEnd()])
    ts.forEachChild(node, visit)
  }
  visit(source.ast)
  return found
}

/**
 * Чи ім'я `name`, видиме в позиції `at`, — стала з дозволеною ціллю (чи
 * стала від такої сталої), або імпортована стала помічника. Видиме
 * оголошення — найглибше, область якого містить позицію: параметр чи `let`
 * з тим самим ім'ям у тій області дав би будь-яку роль.
 */
function allowedAt(
  source: Source,
  name: string,
  at: number,
  depth = 0
): boolean {
  const visible = declarationsOf(source)
    .filter((d) => d.name === name && d.scope[0] <= at && at < d.scope[1])
    .sort((a, b) => a.scope[1] - a.scope[0] - (b.scope[1] - b.scope[0]))[0]
  if (visible === undefined) return importedHelperConstant(source, name)
  const target = visible.target
  if (target === undefined) return false
  if (ALLOWED_TARGET.test(target)) return true
  return (
    /^\w+$/.test(target) &&
    depth < 8 &&
    allowedAt(source, target, visible.at, depth + 1)
  )
}

function importedHelperConstant(source: Source, name: string): boolean {
  if (!HELPER_CONSTANTS.has(name)) return false
  return source.ast.statements.some((statement) => {
    const bindings = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : undefined
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((e) => e.name.text === name)
    )
  })
}

// Форми ролі й `set_config` — з таблиці правил, одне джерело зі стражем джерел.
const ROLE_FORM = new RegExp(ROLE_FORM_RULE.source, "gi")
const SESSION_AUTH = /session[\s_]+authorization/gi
const SET_CONFIG = new RegExp(SET_CONFIG_RULE.source, "gi")

/** `SET LOCAL ROLE ${ціль}` з дозволеною ціллю, у тесті чи помічнику. */
function allowedRoleSwitch(source: Source, hit: Hit): boolean {
  if (!isTestSource(source.file)) return false
  const rest = source.code.slice(hit.index)
  const form = /^set\s+local\s+role\s+"?\$\{/i.exec(rest)
  if (form === null) return false
  const end = rest.indexOf("}", form[0].length)
  if (end < 0) return false
  const target = targetOf(rest.slice(form[0].length, end))
  return (
    ALLOWED_TARGET.test(target) ||
    (/^\w+$/.test(target) && allowedAt(source, target, hit.index))
  )
}

/** `set_config(` з дозволеним першим аргументом. */
function allowedSetConfig(source: Source, hit: Hit): boolean {
  const rest = source.code
    .slice(hit.index)
    .replace(new RegExp(`^${SET_CONFIG_RULE.source}\\s*`, "i"), "")
  if (allowedSettingArg(rest)) return true
  return /^\$1\b/.test(rest) && PARAMETER_SETTING_FILES.includes(source.file)
}

function roleSwitchHitsOf(source: Source): Hit[] {
  return [
    ...hitsOf(source, ROLE_FORM).filter(
      (hit) => !allowedRoleSwitch(source, hit)
    ),
    ...hitsOf(source, SESSION_AUTH),
    ...hitsOf(source, SET_CONFIG).filter(
      (hit) => !allowedSetConfig(source, hit)
    ),
  ]
}

function roleSwitchHits(): Hit[] {
  return SOURCES.flatMap(roleSwitchHitsOf)
}

function postgresLiteralHits(): Hit[] {
  return SOURCES.filter((s) => isDbFile(s.file)).flatMap((source) =>
    hitsOf(source, /\b(role|to|for\s+role)\s+"?postgres\b/gi)
  )
}

function optionsHits(): Hit[] {
  return SOURCES.filter((s) => isTestSource(s.file)).flatMap((source) => {
    const found = [
      ...hitsOf(source, /options=/g),
      ...hitsOf(source, /searchParams\.\w+\(\s*["'`]options["'`]/g),
      ...hitsOf(source, /\.username\s*=(?!=)/g),
    ]
    // Ключ `options:` у конфігу клієнта чи пулу поряд з `connectionString`
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const keys = node.properties.flatMap((p) =>
          p.name !== undefined && ts.isIdentifier(p.name) ? [p.name.text] : []
        )
        if (keys.includes("connectionString") && keys.includes("options"))
          found.push({
            file: source.file,
            line:
              source.ast.getLineAndCharacterOfPosition(node.getStart()).line +
              1,
            index: node.getStart(),
            text: "options: next to connectionString",
          })
      }
      ts.forEachChild(node, visit)
    }
    visit(source.ast)
    return found
  })
}

describe("role switches in the sources", () => {
  const hits = roleSwitchHits()

  it("finds the sources and the forms", () => {
    expect(BY_FILE.has("packages/simetra/test/db/connection.ts")).toBe(true)
    expect(hits.length).toBeGreaterThan(0)
  })

  it("switch the session role only in allowed forms or named places", () => {
    expect(check(hits, ROLE_SWITCH_EXCEPTIONS).violations).toEqual([])
  })

  it("name no exception without a match in its file", () => {
    expect(check(hits, ROLE_SWITCH_EXCEPTIONS).stale).toEqual([])
  })
})

describe("the postgres role literal in the SQL of db files", () => {
  const hits = postgresLiteralHits()

  it("appears only in the named files", () => {
    expect(check(hits, POSTGRES_LITERAL_EXCEPTIONS).violations).toEqual([])
  })

  it("names no exception without a match in its file", () => {
    expect(check(hits, POSTGRES_LITERAL_EXCEPTIONS).stale).toEqual([])
  })
})

describe("the options parameter of the test URL", () => {
  const hits = optionsHits()

  it("is set only by withSessionOptions, a login only by loginUrl", () => {
    expect(check(hits, OPTIONS_EXCEPTIONS).violations).toEqual([])
  })

  it("names no exception without a match in its file", () => {
    expect(check(hits, OPTIONS_EXCEPTIONS).stale).toEqual([])
  })
})

describe("the rule table", () => {
  // Перелік стала з таблиці читає й страж джерел; розширення змінює цей файл.
  it("pins the allowed settings, the setting constants and the place of the role", () => {
    expect(ALLOWED_SETTINGS).toEqual([
      "statement_timeout",
      "lock_timeout",
      "idle_in_transaction_session_timeout",
      "transaction_timeout",
      "search_path",
      "TimeZone",
      "bytea_output",
      "row_security",
      "jit",
      "request.jwt.claims",
      "simetra.command",
      "simetra.number_prefix",
      "simetra.document_day",
      "simetra.rights_maintenance",
      "simetra.signal_mode",
      "simetra.touched_keys",
    ])
    expect(PARAMETER_SETTING_FILES).toEqual([
      "packages/simetra/test/db/connection.ts",
      "packages/simetra/test/db/rights-seed.ts",
    ])
    expect(SETTING_CONSTANTS).toEqual([
      "SESSION_CLAIMS_SETTING",
      "COMMAND_SETTING",
      "NUMBER_PREFIX_SETTING",
      "DOCUMENT_DAY_SETTING",
      "RIGHTS_MAINTENANCE_SETTING",
      "TOUCHED_KEYS_SETTING",
    ])
    expect(SHELL_FILE).toBe("db-transaction.ts")
    expect(
      ROLE_SWITCH_EXCEPTIONS.map((e) => e.file).filter((f) =>
        f.startsWith("packages/simetra/src/server/")
      )
    ).toContain("packages/simetra/src/server/db-transaction.ts")
  })

  it("takes a constant of the table as the first argument of set_config, not another one", () => {
    const sample = (first: string) =>
      parse(
        "packages/simetra/test/db/sample.db.test.ts",
        `await client.query(\`SELECT pg_catalog.set_config (\${${first}}, $1, true)\`)\n`
      )
    expect(roleSwitchHitsOf(sample("literal(COMMAND_SETTING)"))).toEqual([])
    expect(roleSwitchHitsOf(sample("literal(name)"))).toHaveLength(1)
  })
})

describe("the checker", () => {
  // Сам перелік не має ловити все підряд: дозволена форма проходить, інша — ні
  it("tells an allowed target from another one", () => {
    const sample = parse("packages/simetra/test/db/role-switch.test.ts")
    expect(allowedAt(sample, "ALLOWED_TARGET", sample.code.length - 1)).toBe(
      false
    )
    expect(ALLOWED_TARGET.test("PLATFORM_ROLES.command")).toBe(true)
    expect(ALLOWED_TARGET.test("role")).toBe(false)
  })
})

describe("allowed SET LOCAL ROLE targets", () => {
  // Синтетичний DB-тест: ціль — роль з даних T0, і ніколи — роль
  // Supabase чи роль входу
  const sample = (target: string): Source =>
    parse(
      "packages/simetra/test/db/sample.db.test.ts",
      `await client.query(\`SET LOCAL ROLE \${${target}}\`)\n`
    )

  it.each([
    "SUPABASE_NAMES.ownerRole",
    "PROVIDER_LOGIN_ROLES[0]",
    "SUPABASE_NAMES.apiRoles[2]",
    'PROVIDER_API_ROLES["user"]',
  ])("rejects %s", (target) => {
    expect(roleSwitchHitsOf(sample(target))).toHaveLength(1)
  })

  it.each([
    "PLATFORM_ROLES.command",
    "PROVIDER_API_ROLES.user",
    "PROVIDER_API_ROLES.anonymous",
    "PROVIDER_API_ROLES[purpose]",
    "PROVIDER_OWNER_ROLES",
    'testRoleName("x")',
  ])("allows %s", (target) => {
    expect(roleSwitchHitsOf(sample(target))).toEqual([])
  })

  it("does not take a helper constant of a superuser or a login role", () => {
    const helper = parse(
      "packages/simetra/test/db/sample.support.ts",
      [
        "export const OWNER = SUPABASE_NAMES.ownerRole",
        "export const LOGIN = PROVIDER_LOGIN_ROLES[0]",
        "export const USER = PROVIDER_API_ROLES.user",
      ].join("\n")
    )
    expect(helperConstantsOf(helper)).toEqual(["USER"])
  })
})
