import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  DATABASE_PROVIDERS,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
} from "simetra/model"

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "../src/server")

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

  // Р-368-8: страж оболонки транзакції (db-transaction.ts). Правила (а)–(ґ)
  // дивляться на форму коду; складений під час виконання текст ловить
  // перевірка відправника (`shellDefect`) — літерал-страж його не бачить, а
  // рядок у лапках `$$…$$` не бачать обидва (відома межа `shellDefect`).
  describe("transaction shell (db-transaction.ts)", () => {
    const SHELL = "db-transaction.ts"
    const PORT = "port.ts"
    const outside = files.filter((f) => f !== SHELL && f !== PORT)

    // Текст SQL літерала чи шаблону; підстановка шаблону — \uE000.
    const sqlText = (n: ts.Node): string | undefined => {
      // Літерал у позиції типу (`"abort" | "close"`) — не текст оператора.
      if (n.parent !== undefined && ts.isLiteralTypeNode(n.parent))
        return undefined
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
        return n.text
      if (ts.isTemplateExpression(n))
        return (
          n.head.text +
          n.templateSpans.map((s) => "\uE000" + s.literal.text).join("")
        )
      return undefined
    }
    // Голова тексту й голова після кожного `;` поза лапками.
    const headsOf = (text: string): string[] => {
      const heads: string[] = []
      let quote: string | undefined
      let start = 0
      for (let i = 0; i <= text.length; i++) {
        const ch = text[i]
        if (quote !== undefined) {
          if (ch === quote) quote = undefined
        } else if (ch === "'" || ch === '"') quote = ch
        else if (ch === ";" || i === text.length) {
          heads.push(
            text
              .slice(start, i)
              .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "")
          )
          start = i + 1
        }
      }
      return heads
    }
    const TX_HEAD =
      /^(?:begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i
    const SESSION_HEAD =
      /^(?:set(?!\s+local\b)|reset|discard|listen|prepare|declare|create\s+temp(?:orary)?)\b/i
    // Аргументи першого виклику `set_config(` у тексті: [] — виклику немає,
    // undefined — дужки не закрито в цьому вузлі.
    const setConfigCalls = (text: string): (string[] | undefined)[] => {
      const calls: (string[] | undefined)[] = []
      const re = /set_config\(/gi
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const args: string[] = []
        let depth = 0
        let quote: string | undefined
        let cur = ""
        let closed = false
        for (let i = m.index + m[0].length; i < text.length; i++) {
          const ch = text[i]!
          if (quote !== undefined) {
            if (ch === quote) quote = undefined
          } else if (ch === "'" || ch === '"') quote = ch
          else if (ch === "(") depth++
          else if (ch === ")" && depth === 0) {
            args.push(cur.trim())
            closed = true
            break
          } else if (ch === ")") depth--
          else if (ch === "," && depth === 0) {
            args.push(cur.trim())
            cur = ""
            continue
          }
          cur += ch
        }
        calls.push(closed ? args : undefined)
      }
      return calls
    }
    // Законний виклик: перший аргумент — літерал імені чи підстановка (не
    // `$n`), третій — `true` (дія до кінця транзакції).
    const badSetConfig = (text: string): string[] =>
      setConfigCalls(text).flatMap((args) =>
        args !== undefined &&
        args.length === 3 &&
        /^(?:'[^']*'|\uE000)$/.test(args[0]!) &&
        args[2] === "true"
          ? []
          : [text.slice(0, 80)]
      )
    const shellHits = (text: string): string[] => [
      ...headsOf(text)
        .filter((h) => SESSION_HEAD.test(h))
        .map((h) => `session state: ${h.slice(0, 40)}`),
      ...(/pg_(?:try_)?advisory_(?:lock|unlock)/i.test(text)
        ? [`session advisory lock: ${text.slice(0, 40)}`]
        : []),
      ...badSetConfig(text).map((t) => `set_config: ${t}`),
    ]

    it("knows its anchors: the shell and the port exist, the rules see their legitimate places", () => {
      expect(files).toContain(SHELL)
      expect(files).toContain(PORT)
      expect(outside.length).toBeGreaterThan(5)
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
      ])
        expect(tx(t), t).toBe(true)
      for (const t of [
        "SELECT 'a; COMMIT'",
        "SELECT 1",
        "WITH x AS (SELECT 1) SELECT 1",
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
        "SELECT pg_advisory_lock(1)",
        "SELECT pg_catalog.set_config('a', 'b', false)",
        "SELECT pg_catalog.set_config($1, 'b', true)",
        "SELECT pg_catalog.set_config('a', $1)",
      ])
        expect(shellHits(t), t).not.toEqual([])
      for (const t of [
        "SET LOCAL ROLE x",
        "SELECT pg_advisory_xact_lock(1)",
        "SELECT pg_catalog.set_config('a', $1, true)",
        "SELECT pg_catalog.set_config(\uE000, $1, true)",
      ])
        expect(shellHits(t), t).toEqual([])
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
          if (/set_config\(/i.test(text)) anchor++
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
        walk(parse(f), (n) => {
          const text = sqlText(n)
          const role =
            text !== undefined &&
            /set\s+local\s+role|set_config\(\s*'role'/i.test(text)
          const claims =
            ts.isIdentifier(n) && n.text === "SESSION_CLAIMS_SETTING"
          if (!role && !claims) return
          if (f === SHELL) seen.push(role ? "role" : "claims")
          else hits.push(`${f}: ${n.getText().slice(0, 60)}`)
        })
      }
      expect(hits).toEqual([])
      expect(seen).toContain("role")
      expect(seen).toContain("claims")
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
        walk(parse(f), (n) => {
          if (!ts.isIdentifier(n)) return
          if (n.text === "inStartTransaction" && f !== SHELL) {
            if (ts.isImportSpecifier(n.parent)) return
            if (f === "runtime.ts" && owner(n) === "inspect") startSeen.push(f)
            else hits.push(`${f}: inStartTransaction in ${owner(n)}`)
          }
          if (n.text === "NO_CLAIMS" && f !== SHELL) {
            if (ts.isImportSpecifier(n.parent)) return
            const where = `${f}: ${owner(n)}`
            if (ts.isVariableDeclaration(n.parent) && n.parent.name === n)
              return // оголошення сталої
            if (where in NO_CLAIMS_OWNERS) claimsSeen.add(where)
            else hits.push(where)
          }
        })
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
        Transaction: "тип черги для фаз (hook-context, phase)",
        Outcome: "тип результату `runAttempts`",
        runAttempts:
          "повтор для режиму `write`; рантайм задає дедлайн (Р-368-3)",
        Send: "тип відправника тіла",
        ShellBody: "тип тіла для `inShortWrite` і читань",
        ShellRole: "тип закритого переліку ролей",
        BudgetExpired: "ознака вичерпаного бюджету (runtime.ts)",
        INTERNAL: "відмова `command.internal` для тіла",
        TIMEOUT: "відмова `command.timeout` для тіла",
        statement: "конструктор оператора тіла",
        readSetupStatement:
          "лише тести: DB-тести designer відтворюють налаштування читання",
        endFailed: "лише тести: модульні тести оболонки",
        shellDefect: "лише тести: модульні тести перевірки відправника",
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
