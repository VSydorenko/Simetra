import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { outlivesTransaction } from "../src/compiler/sql/builtin-exclusions"
import {
  PORT_FILE,
  ALLOWED_SETTINGS,
  ROLE_FORM,
  RULES_FILE,
  SESSION_HEAD,
  SETTING_CONSTANTS,
  SHELL_FILE,
  SHELL_ONLY_SETTINGS,
  SUBSTITUTION_CLOSE,
  SUBSTITUTION_OPEN,
  TEST_ONLY_NAMES,
  TX_HEAD,
  headsOf as tableHeadsOf,
  setConfigCalls,
  sessionDefects,
} from "../src/server/session-rules"
import {
  DATABASE_PROVIDERS,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
} from "simetra/model"

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, "../src/server")
const REPO = join(HERE, "../../..")

// Production-код T3 — уся тека `src/server` рекурсивно (`signals/` уже є);
// `__tests__` не входить (фікстури можуть називати провайдера). Шляхи —
// відносні до SERVER.
function collect(dir: string): string[] {
  return readdirSync(join(SERVER, dir), { withFileTypes: true }).flatMap(
    (e) => {
      const rel = dir === "" ? e.name : join(dir, e.name)
      if (e.isDirectory()) return e.name === "__tests__" ? [] : collect(rel)
      return e.name.endsWith(".ts") ? [rel] : []
    }
  )
}
const files = collect("")

// Заборонені значення виводяться з T0, а не переписуються: нове значення
// провайдера потрапляє під заборону без правки тесту.
const FORBIDDEN = new Set<string>([
  ...DATABASE_PROVIDERS,
  ...Object.values(PROVIDER_API_ROLES).flatMap((r) => Object.values(r)),
  ...Object.values(PROVIDER_LOGIN_ROLES).flat(),
])

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(join(SERVER, file), "utf8"),
    ts.ScriptTarget.Latest,
    true
  )
}

// AST, а не regex: коментарі в аналіз не потрапляють.
function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (c) => walk(c, visit))
}

describe("src/server sources", () => {
  it("finds the production files", () => {
    expect(files).toContain("runtime.ts")
    expect(files).toContain(join("signals", "grant.ts"))
    expect(files.some((f) => f.includes("__tests__"))).toBe(false)
    expect(FORBIDDEN.size).toBeGreaterThan(0)
  })

  // Ідентифікатор — теж назва: `.supabase`, ключ `{ supabase: … }`; перелік
  // провайдерів T3 не читає взагалі — гілка за провайдером належить T2.
  it("names no provider or provider role in literals or identifiers", () => {
    const hits: string[] = []
    for (const f of files) {
      const sf = parse(f)
      walk(sf, (n) => {
        if (
          (ts.isStringLiteral(n) ||
            ts.isNoSubstitutionTemplateLiteral(n) ||
            ts.isIdentifier(n)) &&
          FORBIDDEN.has(n.text)
        )
          hits.push(`${f}: ${n.text}`)
        if (ts.isIdentifier(n) && n.text === "DATABASE_PROVIDERS")
          hits.push(`${f}: DATABASE_PROVIDERS`)
      })
    }
    expect(hits).toEqual([])
  })

  it("does not read process.env", () => {
    const hits: string[] = []
    for (const f of files) {
      const sf = parse(f)
      walk(sf, (n) => {
        if (
          ts.isPropertyAccessExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "process" &&
          n.name.text === "env"
        )
          hits.push(f)
      })
    }
    expect(hits).toEqual([])
  })

  // Claims сесії йдуть у базу лише через серіалізатор (спека ключів §5.4).
  // Приймачі claims беруть лише `ClaimsText`, тож обхід серіалізатора — помилка
  // типу; єдиний законний вхід у тип — твердження `as ClaimsText` у самому
  // серіалізаторі (`claimsText`) і в `NO_CLAIMS`.
  it("asserts ClaimsText only in claimsText and NO_CLAIMS", () => {
    const owner = (n: ts.Node): string | undefined => {
      for (let p = n.parent; p !== undefined; p = p.parent) {
        if (ts.isFunctionDeclaration(p)) return p.name?.text
        if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
          return p.name.text
      }
      return undefined
    }
    const hits: string[] = []
    const seen: string[] = []
    for (const f of files) {
      walk(parse(f), (n) => {
        if (
          (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) &&
          n.type.getText().includes("ClaimsText")
        ) {
          const where = `${f}: ${owner(n)}`
          if (
            f === "transaction.ts" &&
            ["claimsText", "NO_CLAIMS"].includes(owner(n) ?? "")
          )
            seen.push(where)
          else hits.push(`${where}: ${n.getText()}`)
        }
      })
    }
    expect(hits).toEqual([])
    // Опора: правило бачить обидва законні місця, тобто справді знаходить
    // твердження типу.
    expect(seen.sort()).toEqual([
      "transaction.ts: NO_CLAIMS",
      "transaction.ts: claimsText",
    ])
  })

  // Друга половина правила: тип на приймачах обходить твердження, що
  // гасить перевірку (`as never`, `as any`, тип із `Parameters<…>`
  // приймача), тож у `src/server` таких тверджень немає зовсім, а сесію
  // серіалізує лише `claimsText`.
  it("has no type assertion that silences the claims type", () => {
    const ESCAPE = /^(never|any)$|Parameters</
    const hits: string[] = []
    for (const f of files) {
      walk(parse(f), (n) => {
        if (
          (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) &&
          ESCAPE.test(n.type.getText())
        )
          hits.push(`${f}: ${n.getText()}`)
      })
    }
    expect(hits).toEqual([])
  })

  it("serializes session claims only in claimsText", () => {
    const SESSION = /session|claims/i
    const enclosing = (n: ts.Node): string | undefined => {
      for (let p = n.parent; p !== undefined; p = p.parent)
        if (ts.isFunctionDeclaration(p)) return p.name?.text
      return undefined
    }
    const hits: string[] = []
    for (const f of files) {
      walk(parse(f), (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          n.expression.expression.text === "JSON" &&
          n.expression.name.text === "stringify" &&
          n.arguments.some((a) => SESSION.test(a.getText())) &&
          !(f === "transaction.ts" && enclosing(n) === "claimsText")
        )
          hits.push(`${f}: ${n.getText()}`)
      })
    }
    expect(hits).toEqual([])
  })

  // Функції сесії — лише `pg_catalog.<fn>`: з `search_path` пулера (його
  // міняє роль чи пулер) безкваліфіковане ім'я могло б розв'язатись у чужий
  // об'єкт. Перевірка — над текстом кожного літерала й шматка шаблону.
  it("qualifies session functions with pg_catalog in SQL text", () => {
    const UNQUALIFIED =
      /(?<!pg_catalog\.)\b(?:set_config|current_setting|pg_has_role)\b/
    const hits: string[] = []
    for (const f of files) {
      walk(parse(f), (n) => {
        if (
          (ts.isStringLiteral(n) ||
            ts.isNoSubstitutionTemplateLiteral(n) ||
            ts.isTemplateHead(n) ||
            ts.isTemplateMiddle(n) ||
            ts.isTemplateTail(n)) &&
          UNQUALIFIED.test(n.text)
        )
          hits.push(`${f}: ${n.text.slice(0, 60)}`)
      })
    }
    expect(hits).toEqual([])
  })

  // Модуль T3 імпортується без побічних ефектів: з'єднання, мережа й таймери
  // стартують лише з виклику. Правило допуску мінімальне: виклик чи `new` на
  // верхньому рівні дозволений, лише коли корінь ланцюга — (1) чиста
  // вбудована конструкція з переліку нижче, (2) функція, оголошена в цьому ж
  // модулі, (3) імпорт із проєкту (відносний шлях, `simetra/…`) чи `zod`,
  // (4) літерал; усе інше (`fetch`, таймери, `process`, імпорт із `node:*`
  // чи стороннього пакета, невідомий глобал) і будь-яке `await` —
  // ввід-вивід. Тіла функцій і класів не перевіряються: вони виконуються
  // лише з виклику.
  it("does no I/O at module top level", () => {
    const PURE_BUILTINS = new Set([
      "Object",
      "Set",
      "Map",
      "WeakSet",
      "WeakMap",
      "Symbol",
      "RegExp",
      "String",
      "TextEncoder",
      "AsyncLocalStorage",
    ])
    const isProjectModule = (spec: string): boolean =>
      spec.startsWith(".") || spec === "zod" || spec.startsWith("simetra")
    const allowedRoots = (sf: ts.SourceFile): Set<string> => {
      const names = new Set<string>(PURE_BUILTINS)
      for (const st of sf.statements) {
        if (ts.isFunctionDeclaration(st) && st.name) names.add(st.name.text)
        if (ts.isVariableStatement(st))
          for (const d of st.declarationList.declarations)
            if (ts.isIdentifier(d.name)) names.add(d.name.text)
        if (
          ts.isImportDeclaration(st) &&
          ts.isStringLiteral(st.moduleSpecifier) &&
          isProjectModule(st.moduleSpecifier.text)
        ) {
          const c = st.importClause
          if (c?.name) names.add(c.name.text)
          const nb = c?.namedBindings
          if (nb && ts.isNamespaceImport(nb)) names.add(nb.name.text)
          if (nb && ts.isNamedImports(nb))
            for (const e of nb.elements) names.add(e.name.text)
        }
      }
      return names
    }
    const rootOf = (e: ts.Expression): string | undefined => {
      let cur: ts.Expression = e
      for (;;) {
        if (ts.isIdentifier(cur)) return cur.text
        if (
          ts.isStringLiteralLike(cur) ||
          ts.isTemplateExpression(cur) ||
          ts.isArrayLiteralExpression(cur)
        )
          return ""
        if (
          ts.isCallExpression(cur) ||
          ts.isPropertyAccessExpression(cur) ||
          ts.isElementAccessExpression(cur) ||
          ts.isNonNullExpression(cur)
        )
          cur = cur.expression
        else return undefined
      }
    }
    const hits: string[] = []
    const visitTop = (f: string, n: ts.Node, ok: Set<string>): void => {
      if (
        ts.isFunctionLike(n) ||
        ts.isClassLike(n) ||
        ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n)
      )
        return
      // Будь-яке `await` верхнього рівня чекає зовнішнього: голий
      // `await <ідентифікатор>` виклику не має, але імпорт модуля чекав би
      // проміса, що вже стартував.
      if (ts.isAwaitExpression(n)) hits.push(`${f}: ${n.getText()}`)
      // `for await` і `await using` чекають так само, але `AwaitExpression`
      // не породжують: перший — це модифікатор циклу, другий — прапор
      // списку оголошень.
      if (ts.isForOfStatement(n) && n.awaitModifier !== undefined)
        hits.push(`${f}: for await`)
      if (
        ts.isVariableDeclarationList(n) &&
        (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing
      )
        hits.push(`${f}: await using`)
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const root = rootOf(n.expression)
        if (root === undefined || (root !== "" && !ok.has(root)))
          hits.push(`${f}: ${n.expression.getText()}`)
      }
      ts.forEachChild(n, (c) => visitTop(f, c, ok))
    }
    for (const f of files) {
      const sf = parse(f)
      const ok = allowedRoots(sf)
      for (const st of sf.statements) visitTop(f, st, ok)
    }
    expect(hits).toEqual([])
  })

  // Р-368-16: приймач діагностики (`DiagnosticSink`) викликає лише область
  // виклику — одне місце доставки пакета, поза транзакцією й кадром команди.
  // Колбека журналу (`log(`, `state.log`) у T3 більше немає: запис іде в буфер
  // виклику. Файли `data-handler.ts` і `reconcile.ts` мають власну опцію `log`
  // (межа Ж2/Ж3), перелік закріплений літералом: розширення змінює цей файл.
  describe("diagnostics sink (call-scope.ts)", () => {
    const CALL_SCOPE_FILE = "call-scope.ts"
    const OWN_LOG_OPTION_FILES = ["data-handler.ts", "reconcile.ts"]
    const fixture = (text: string) =>
      ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true)

    // Імена значень типу `DiagnosticSink`: за анотацією типу, за власною
    // опцією `diagnostics` чи типовим приймачем. Обхід обфускацією
    // (обчислюваний ключ) — не знахідка.
    const sinkNames = (sf: ts.SourceFile): Set<string> => {
      const names = new Set(["diagnostics"])
      const isSinkType = (t: ts.TypeNode | undefined) =>
        t !== undefined && /\bDiagnosticSink\b/.test(t.getText())
      // Перейменований імпорт типового приймача: `import { defaultSink as d }`.
      for (const st of sf.statements) {
        const bindings = ts.isImportDeclaration(st)
          ? st.importClause?.namedBindings
          : undefined
        if (bindings !== undefined && ts.isNamedImports(bindings))
          for (const e of bindings.elements)
            if ((e.propertyName ?? e.name).text === "defaultSink")
              names.add(e.name.text)
      }
      walk(sf, (n) => {
        if (
          (ts.isParameter(n) ||
            ts.isVariableDeclaration(n) ||
            ts.isPropertyDeclaration(n)) &&
          ts.isIdentifier(n.name) &&
          (isSinkType(n.type) ||
            (n.initializer !== undefined &&
              /\b(?:diagnostics|defaultSink)\b/.test(n.initializer.getText())))
        )
          names.add(n.name.text)
        // Деструктуризація: `{ diagnostics: s }`, `{ sink }: { sink: DiagnosticSink }`.
        if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) {
          const key = (n.propertyName ?? n.name).getText()
          const pattern = n.parent.parent
          const declared =
            (ts.isParameter(pattern) || ts.isVariableDeclaration(pattern)) &&
            pattern.type !== undefined &&
            ts.isTypeLiteralNode(pattern.type) &&
            pattern.type.members.some(
              (m) =>
                ts.isPropertySignature(m) &&
                m.name.getText() === key &&
                isSinkType(m.type)
            )
          if (key === "diagnostics" || key === "defaultSink" || declared)
            names.add(n.name.text)
        }
      })
      return names
    }
    // Виклик приймача: `sink(…)`, `this.sink(…)`, `options.diagnostics(…)`.
    const sinkCalls = (sf: ts.SourceFile): string[] => {
      const names = sinkNames(sf)
      const hits: string[] = []
      walk(sf, (n) => {
        if (!ts.isCallExpression(n)) return
        const callee = n.expression
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : undefined
        if (name !== undefined && names.has(name)) hits.push(n.getText())
      })
      return hits
    }
    // Колбек журналу: виклик `log(…)` і доступ `<стан>.log`.
    const logHits = (sf: ts.SourceFile): string[] => {
      const hits: string[] = []
      walk(sf, (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "log"
        )
          hits.push(n.getText())
        if (
          ts.isPropertyAccessExpression(n) &&
          n.name.text === "log" &&
          /^(?:this\.)?state$/.test(n.expression.getText())
        )
          hits.push(n.getText())
      })
      return hits
    }

    it("pins the files by literal", () => {
      expect(CALL_SCOPE_FILE).toBe("call-scope.ts")
      expect(files).toContain(CALL_SCOPE_FILE)
      expect(OWN_LOG_OPTION_FILES).toEqual(["data-handler.ts", "reconcile.ts"])
    })

    it("calls the diagnostics sink only in the call scope", () => {
      const hits = files
        .filter((f) => f !== CALL_SCOPE_FILE)
        .flatMap((f) => sinkCalls(parse(f)).map((h) => `${f}: ${h}`))
      expect(hits).toEqual([])
      // Опора: правило бачить справжній виклик у області виклику.
      expect(sinkCalls(parse(CALL_SCOPE_FILE))).not.toEqual([])
    })

    it("has no log callback in the server", () => {
      const hits = files
        .filter((f) => !OWN_LOG_OPTION_FILES.includes(f))
        .flatMap((f) => logHits(parse(f)).map((h) => `${f}: ${h}`))
      expect(hits).toEqual([])
    })

    it("sees a sink call outside the scope and a log callback in fixtures", () => {
      expect(
        sinkCalls(
          fixture(
            "function f(sink: DiagnosticSink) { sink([]) }\n" +
              "class C { constructor(private readonly out: DiagnosticSink) {} g() { this.out([]) } }\n" +
              "const s = options.diagnostics ?? defaultSink\ns([])\n" +
              "options.diagnostics([])"
          )
        )
      ).toEqual([
        "sink([])",
        "this.out([])",
        "s([])",
        "options.diagnostics([])",
      ])
      expect(
        sinkCalls(
          fixture(
            "const { diagnostics: s } = o\ns([])\n" +
              "function f({ sink }: { sink: DiagnosticSink }) { sink([]) }\n" +
              "function g(q: DiagnosticSink | undefined) { q?.([]) }\n" +
              'import { defaultSink as d } from "./m"\nd([])'
          )
        )
      ).toEqual(["s([])", "sink([])", "q?.([])", "d([])"])
      expect(sinkCalls(fixture("function f(x: Foo) { x([]) }"))).toEqual([])
      expect(
        logHits(fixture("log(entry)\nstate.log(e)\nthis.state.log"))
      ).toEqual(["log(entry)", "state.log", "this.state.log"])
      expect(logHits(fixture("console.error(1)"))).toEqual([])
    })
  })

  // Р-368-8: страж оболонки транзакції (db-transaction.ts). Правила (а)–(ґ)
  // дивляться на форму коду; складений під час виконання текст ловить
  // перевірка відправника (`shellDefect`) — літерал-страж його не бачить, а
  // рядок у лапках `$$…$$` не бачать обидва (відома межа `shellDefect`).
  describe("transaction shell (db-transaction.ts)", () => {
    const SHELL = SHELL_FILE
    const PORT = PORT_FILE
    const outside = files.filter((f) => f !== SHELL && f !== PORT)

    // Текст SQL літерала чи шаблону; підстановка шаблону входить як
    // `\uE000вираз\uE001` (таблиця правил не розбирає її всередині).
    const sqlText = (n: ts.Node): string | undefined => {
      // Літерал у позиції типу (`"abort" | "close"`) — не текст оператора.
      if (n.parent !== undefined && ts.isLiteralTypeNode(n.parent))
        return undefined
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
        return n.text
      if (ts.isTemplateExpression(n))
        return (
          n.head.text +
          n.templateSpans
            .map(
              (s) =>
                SUBSTITUTION_OPEN +
                s.expression.getText() +
                SUBSTITUTION_CLOSE +
                s.literal.text
            )
            .join("")
        )
      return undefined
    }
    // Страж джерел читає текст із маркерами підстановок.
    const headsOf = (text: string) => tableHeadsOf(text, true)
    const shellHits = (text: string): string[] =>
      sessionDefects(text, outlivesTransaction, true)
    const sub = (expression: string) =>
      SUBSTITUTION_OPEN + expression + SUBSTITUTION_CLOSE

    // Імена, під якими файл бере `name` з будь-якого модуля: перейменований
    // імпорт (`import { name as other }`) теж називає його.
    const namesOf = (sf: ts.SourceFile, name: string): Set<string> => {
      const names = new Set([name])
      for (const st of sf.statements) {
        const bindings = ts.isImportDeclaration(st)
          ? st.importClause?.namedBindings
          : undefined
        if (bindings !== undefined && ts.isNamedImports(bindings))
          for (const e of bindings.elements)
            if ((e.propertyName ?? e.name).text === name) names.add(e.name.text)
      }
      return names
    }
    // Вживання `name` (під будь-яким іменем) поза самим імпортом.
    const usesOf = (sf: ts.SourceFile, name: string): ts.Identifier[] => {
      const names = namesOf(sf, name)
      const found: ts.Identifier[] = []
      walk(sf, (n) => {
        if (
          ts.isIdentifier(n) &&
          names.has(n.text) &&
          !ts.isImportSpecifier(n.parent)
        )
          found.push(n)
      })
      return found
    }
    // Роль і налаштування claims — лише в оболонці: форма перемикання ролі в
    // тексті, ім'я сталої claims чи її значення в літералі.
    const SHELL_ONLY_CONSTANTS = ["SESSION_CLAIMS_SETTING"]
    const shellOnlyHits = (sf: ts.SourceFile): ("role" | "claims")[] => {
      const found: ("role" | "claims")[] = []
      walk(sf, (n) => {
        const text = sqlText(n)
        if (
          text !== undefined &&
          (ROLE_FORM.test(text) ||
            setConfigCalls(text, true).some((args) =>
              /^'role'/i.test(args?.[0] ?? "")
            ))
        )
          found.push("role")
        if (
          (ts.isIdentifier(n) && SHELL_ONLY_CONSTANTS.includes(n.text)) ||
          (text !== undefined &&
            SHELL_ONLY_SETTINGS.some((setting) => text.includes(setting)))
        )
          found.push("claims")
      })
      return found
    }
    // Імена «лише тести»: продовий код їх не бере (під жодним іменем).
    const testOnlyHits = (sf: ts.SourceFile): string[] =>
      TEST_ONLY_NAMES.flatMap((name) =>
        usesOf(sf, name).map((n) => n.getText())
      )
    const fixture = (text: string) =>
      ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true)

    it("knows its anchors: the shell and the port exist, the rules see their legitimate places", () => {
      expect(files).toContain(SHELL)
      expect(files).toContain(PORT)
      expect(outside.length).toBeGreaterThan(5)
    })

    it("pins the allowed settings by literal", () => {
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
        "simetra.rights_maintenance",
        "simetra.signal_mode",
        "simetra.touched_keys",
      ])
    })

    it("pins the rule table by literal: widening an exception changes this file", () => {
      expect([SHELL_FILE, PORT_FILE, RULES_FILE]).toEqual([
        "db-transaction.ts",
        "port.ts",
        "session-rules.ts",
      ])
      expect(SHELL_ONLY_SETTINGS).toEqual(["request.jwt.claims"])
      expect(SETTING_CONSTANTS).toEqual([
        "SESSION_CLAIMS_SETTING",
        "COMMAND_SETTING",
        "NUMBER_PREFIX_SETTING",
        "RIGHTS_MAINTENANCE_SETTING",
        "TOUCHED_KEYS_SETTING",
      ])
      expect(TEST_ONLY_NAMES).toEqual(["readSetupStatement"])
    })

    it("classifies statement heads (the rules are not green on an empty set)", () => {
      const tx = (t: string) => headsOf(t).some((h) => TX_HEAD.test(h))
      for (const t of [
        "BEGIN",
        "  commit",
        "-- c\nROLLBACK",
        "SELECT 1; COMMIT",
        "select 1;END",
        "start  transaction read only",
        "PREPARE TRANSACTION 'x'",
        "SAVEPOINT a",
        "RELEASE a",
        "abort",
        // голова після підстановки з лапками всередині
        `SELECT ${sub("a ? 'x;y' : 'z'")}; COMMIT`,
      ])
        expect(tx(t), t).toBe(true)
      for (const t of [
        "SELECT 'a; COMMIT'",
        "SELECT 1",
        "WITH x AS (SELECT 1) SELECT 1",
        `SELECT ${sub("a ? 'x;COMMIT' : 'z'")}`,
        // `;` усередині підстановки поза лапками — не межа оператора
        `SELECT ${sub("f(); COMMIT")}`,
      ])
        expect(tx(t), t).toBe(false)
      for (const t of [
        "SET search_path = x",
        "reset all",
        "DISCARD ALL",
        "LISTEN c",
        "PREPARE p AS SELECT 1",
        "DECLARE c CURSOR FOR SELECT 1",
        "CREATE TEMP TABLE t (a int)",
      ]) {
        expect(
          headsOf(t).some((h) => SESSION_HEAD.test(h)),
          t
        ).toBe(true)
        expect(shellHits(t), t).not.toEqual([])
      }
      for (const t of [
        // сесійні замки й інші функції класу «переживає транзакцію»
        "SELECT pg_advisory_lock(1)",
        "SELECT pg_catalog.pg_try_advisory_lock (1)",
        "SELECT pg_advisory_unlock_all()",
        'SELECT "pg_advisory_lock"(1)',
        'SELECT pg_catalog."pg_advisory_lock"(1)',
        'SELECT "pg_catalog"."pg_advisory_lock" (1)',
        "SELECT setseed(0.5)",
        "SELECT currval('s')",
        "SELECT LASTVAL()",
        // `set_config`: не `true`, `$n` першим, два аргументи, пробіл перед дужкою
        "SELECT pg_catalog.set_config('a', 'b', false)",
        "SELECT pg_catalog.set_config($1, 'b', true)",
        "SELECT pg_catalog.set_config('a', $1)",
        "SELECT pg_catalog.set_config ($1, 'b', false)",
        "SELECT pg_catalog.set_config\n('a', 'b', false)",
        `SELECT pg_catalog.set_config (${sub("x")}, $1, false)`,
      ])
        expect(shellHits(t), t).not.toEqual([])
      for (const t of [
        "SET LOCAL ROLE x",
        "SELECT pg_advisory_xact_lock(1)",
        "SELECT nextval('s')",
        "SELECT 'pg_advisory_lock(1)'",
        'SELECT "pg_advisory_lock" FROM t',
        "SELECT pg_catalog.set_config('a', $1, true)",
        "SELECT pg_catalog.set_config ('a', $1, true)",
        `SELECT pg_catalog.set_config(${sub("literal(name)")}, $1, true)`,
      ])
        expect(shellHits(t), t).toEqual([])
    })

    it("sees a renamed import and a role or claims mention in fixtures", () => {
      const renamed = fixture(
        'import { inStartTransaction as go } from "./db-transaction"\ngo(a)'
      )
      expect(usesOf(renamed, "inStartTransaction").map((n) => n.text)).toEqual([
        "go",
      ])
      expect(
        usesOf(
          fixture('import { x as y } from "./m"\ny()'),
          "inStartTransaction"
        )
      ).toEqual([])
      expect(shellOnlyHits(fixture("q(`SET LOCAL ROLE ${role}`)"))).toEqual([
        "role",
      ])
      expect(
        shellOnlyHits(fixture("q(`SELECT set_config ('role', $1, true)`)"))
      ).toEqual(["role"])
      expect(
        shellOnlyHits(fixture("q(`SELECT set_config('ROLE', $1, true)`)"))
      ).toEqual(["role"])
      expect(shellOnlyHits(fixture("q('request.jwt.claims')"))).toEqual([
        "claims",
      ])
      expect(
        shellOnlyHits(
          fixture("q(`SELECT set_config('request.jwt.claims', $1, true)`)")
        )
      ).toEqual(["claims"])
      expect(shellOnlyHits(fixture("use(SESSION_CLAIMS_SETTING)"))).toEqual([
        "claims",
      ])
      expect(shellOnlyHits(fixture("q('SELECT 1')"))).toEqual([])
      expect(shellOnlyHits(fixture("q(`RESET ROLE`)"))).toEqual(["role"])
      expect(shellOnlyHits(fixture("q(`SET SESSION ROLE x`)"))).toEqual([
        "role",
      ])
      // Маркер підстановки — лише для стража: відправник його не знає.
      expect(tableHeadsOf("SELECT 1;\uE000; COMMIT")).toContain("COMMIT")
      expect(
        testOnlyHits(
          fixture(
            'import { readSetupStatement as r } from "./db-transaction"\nr()'
          )
        )
      ).toEqual(["r"])
      expect(testOnlyHits(fixture("const a = 1"))).toEqual([])
    })

    // (а) Керувати з'єднанням — лише оболонка й порт.
    it("(a) touches connect and release only in the shell and the port", () => {
      const NAMES = new Set(["connect", "release"])
      const hits: string[] = []
      const seen: string[] = []
      for (const f of files) {
        walk(parse(f), (n) => {
          const name =
            ts.isPropertyAccessExpression(n) && !ts.isPrivateIdentifier(n.name)
              ? n.name.text
              : ts.isElementAccessExpression(n) &&
                  ts.isStringLiteralLike(n.argumentExpression)
                ? n.argumentExpression.text
                : ts.isBindingElement(n)
                  ? ts.isIdentifier(n.propertyName ?? n.name)
                    ? (n.propertyName ?? n.name).getText()
                    : undefined
                  : undefined
          if (name === undefined || !NAMES.has(name)) return
          if (f === SHELL || f === PORT) seen.push(`${f}: ${name}`)
          else hits.push(`${f}: ${n.getText().slice(0, 60)}`)
        })
      }
      expect(hits).toEqual([])
      expect(seen).toContain(`${SHELL}: connect`)
      expect(seen).toContain(`${SHELL}: release`)
    })

    // (б) Порт бази — у стані рантайму й в оболонці; з `options.database`
    // його бере лише `createCommandRuntime`.
    it("(b) reads the database property only in the shell, the port and createCommandRuntime", () => {
      const hits: string[] = []
      const seen: string[] = []
      const owner = (n: ts.Node): string | undefined => {
        for (let p = n.parent; p !== undefined; p = p.parent)
          if (ts.isFunctionDeclaration(p)) return p.name?.text
        return undefined
      }
      for (const f of files) {
        walk(parse(f), (n) => {
          const name = ts.isPropertyAccessExpression(n)
            ? n.name.text
            : ts.isElementAccessExpression(n) &&
                ts.isStringLiteralLike(n.argumentExpression)
              ? n.argumentExpression.text
              : ts.isBindingElement(n) &&
                  ts.isIdentifier(n.propertyName ?? n.name)
                ? (n.propertyName ?? n.name).getText()
                : undefined
          if (name !== "database") return
          const where = `${f}: ${owner(n)}`
          if (f === SHELL || f === PORT) seen.push(where)
          else if (f === "runtime.ts" && owner(n) === "createCommandRuntime")
            seen.push(where)
          else hits.push(`${where}: ${n.getText().slice(0, 60)}`)
        })
      }
      expect(hits).toEqual([])
      expect(seen.some((w) => w.startsWith(`${SHELL}: `))).toBe(true)
      expect(seen).toContain("runtime.ts: createCommandRuntime")
    })

    // (в) Керування транзакцією — лише в оболонці й порту.
    it("(c) has no transaction-control statement text outside the shell and the port", () => {
      const hits: string[] = []
      const seen: string[] = []
      for (const f of files) {
        walk(parse(f), (n) => {
          const text = sqlText(n)
          if (text === undefined) return
          const bad = headsOf(text).filter((h) => TX_HEAD.test(h))
          if (bad.length === 0) return
          if (f === SHELL || f === PORT) seen.push(bad[0]!)
          else hits.push(`${f}: ${text.slice(0, 60)}`)
        })
      }
      expect(hits).toEqual([])
      // Опора: страж бачить `BEGIN…` і `ROLLBACK` оболонки.
      expect(seen.some((h) => /^begin/i.test(h))).toBe(true)
      expect(seen.some((h) => /^rollback/i.test(h))).toBe(true)
    })

    // (г) Сесійний стан — ніде в src/server: усе, що тіло ставить, діє до
    // кінця транзакції.
    it("(d) sets no session state anywhere in src/server", () => {
      const hits: string[] = []
      let anchor = 0
      for (const f of files) {
        walk(parse(f), (n) => {
          const text = sqlText(n)
          if (text === undefined) return
          for (const h of shellHits(text)) hits.push(`${f}: ${h}`)
          if (/set_config\s*\(/i.test(text)) anchor++
        })
      }
      expect(hits).toEqual([])
      // Опора: законні `set_config(…, true)` оболонки правило бачить.
      expect(anchor).toBeGreaterThan(3)
    })

    it("(d) names the role switch and the claims setting only in the shell", () => {
      const hits: string[] = []
      const seen: string[] = []
      for (const f of files) {
        const found = shellOnlyHits(parse(f))
        if (f === SHELL) seen.push(...found)
        else if (f !== RULES_FILE)
          hits.push(...found.map((what) => `${f}: ${what}`))
      }
      expect(hits).toEqual([])
      expect(seen).toContain("role")
      expect(seen).toContain("claims")
    })

    it("(d) takes the test-only names only from tests", () => {
      // Продовий код обох пакетів: теки тестів і файли `*.test.*` не входять.
      const production = (dir: string): string[] =>
        readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
          const rel = `${dir}/${e.name}`
          if (e.isDirectory())
            return ["node_modules", "dist", "__tests__", "test"].includes(
              e.name
            )
              ? []
              : production(rel)
          return /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [rel] : []
        })
      const sources = ["packages/simetra/src", "packages/designer/src"].flatMap(
        production
      )
      const owner = `packages/simetra/src/server/${SHELL}`
      const own = `packages/simetra/src/server/${RULES_FILE}`
      const hits: string[] = []
      for (const f of sources) {
        if (f === owner || f === own) continue
        const sf = ts.createSourceFile(
          f,
          readFileSync(join(REPO, f), "utf8"),
          ts.ScriptTarget.Latest,
          true
        )
        hits.push(...testOnlyHits(sf).map((n) => `${f}: ${n}`))
      }
      expect(hits).toEqual([])
      // Опора: назва справді експортується оболонкою й вживається в її тестах.
      expect(sources).toContain(owner)
      expect(
        readFileSync(join(SERVER, SHELL), "utf8").includes(
          `export const ${TEST_ONLY_NAMES[0]}`
        )
      ).toBe(true)
    })

    // (д) Створення рантайму й порожні claims — закритий перелік.
    it("(e) starts the runtime transaction only in inspect and uses NO_CLAIMS only where listed", () => {
      // Службові транзакції без claims користувача: кожна — з причиною.
      const NO_CLAIMS_OWNERS: Record<string, string> = {
        "runtime.ts: principalSession": "ключ входу ще не дав claims",
        "runtime.ts: STORAGE_READ": "читання сховища файлів — без користувача",
        "runtime.ts: inShortWrite": "запис сховища файлів — без користувача",
        "transaction.ts: runEnroll": "вхід за ключем: claims ще немає",
      }
      // Власник — функція чи стала верхнього рівня, не локальна змінна.
      const owner = (n: ts.Node): string | undefined => {
        for (let p = n.parent; p !== undefined; p = p.parent) {
          if (ts.isFunctionDeclaration(p)) return p.name?.text
          if (
            ts.isVariableDeclaration(p) &&
            ts.isIdentifier(p.name) &&
            ts.isSourceFile(p.parent.parent.parent)
          )
            return p.name.text
        }
        return undefined
      }
      const hits: string[] = []
      const startSeen: string[] = []
      const claimsSeen = new Set<string>()
      for (const f of files) {
        if (f === SHELL) continue
        const sf = parse(f)
        // Вживання за ім'ям у модулі-джерелі: `import { x as y }` не ховає.
        for (const n of usesOf(sf, "inStartTransaction")) {
          if (f === "runtime.ts" && owner(n) === "inspect") startSeen.push(f)
          else hits.push(`${f}: inStartTransaction in ${owner(n)}`)
        }
        for (const n of usesOf(sf, "NO_CLAIMS")) {
          const where = `${f}: ${owner(n)}`
          if (ts.isVariableDeclaration(n.parent) && n.parent.name === n)
            continue // оголошення сталої
          if (where in NO_CLAIMS_OWNERS) claimsSeen.add(where)
          else hits.push(where)
        }
      }
      expect(hits).toEqual([])
      expect(startSeen).toHaveLength(1)
      expect([...claimsSeen].sort()).toEqual(
        Object.keys(NO_CLAIMS_OWNERS).sort()
      )
    })

    // (ґ) Вхід у з'єднання вузький: усе, що не в переліку, — внутрішнє.
    it("(g) exports from the shell only the listed names", () => {
      const ALLOWED: Record<string, string> = {
        inTransaction: "єдиний вхід T3 у з'єднання",
        inStartTransaction: "створення рантайму (лише `inspect`)",
        TransactionMode: "тип режиму",
        TransactionHandle:
          "вузький тип черги для тіла `write`, фаз і хуків (Р-368-11)",
        Send: "тип відправника тіла",
        ShellBody: "тип тіла для `inShortWrite` і читань",
        BudgetExpired: "ознака вичерпаного бюджету (runtime.ts)",
        INTERNAL: "відмова `command.internal` для тіла",
        statement: "конструктор оператора тіла",
        valueOrThrow: "розгортання суми: значення чи відмова кидком (Р-368-10)",
        readSetupStatement:
          "лише тести: DB-тести designer відтворюють налаштування читання",
      }
      const sf = parse(SHELL)
      const exported: string[] = []
      for (const st of sf.statements) {
        const isExport = ts.canHaveModifiers(st)
          ? (ts.getModifiers(st) ?? []).some(
              (m) => m.kind === ts.SyntaxKind.ExportKeyword
            )
          : false
        if (isExport) {
          if (ts.isVariableStatement(st))
            for (const d of st.declarationList.declarations)
              exported.push(d.name.getText())
          else if (
            (ts.isFunctionDeclaration(st) ||
              ts.isClassDeclaration(st) ||
              ts.isTypeAliasDeclaration(st) ||
              ts.isInterfaceDeclaration(st)) &&
            st.name !== undefined
          )
            exported.push(st.name.text)
        }
        if (ts.isExportDeclaration(st) && st.exportClause !== undefined) {
          if (ts.isNamedExports(st.exportClause))
            for (const e of st.exportClause.elements) exported.push(e.name.text)
        }
      }
      expect(exported.filter((e) => !(e in ALLOWED))).toEqual([])
      // Опора: кожне ім'я переліку справді експортується (перелік не застарів).
      expect(Object.keys(ALLOWED).filter((e) => !exported.includes(e))).toEqual(
        []
      )
    })
  })
})
