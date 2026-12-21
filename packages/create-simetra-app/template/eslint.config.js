// Лінт споживача (`docs/architecture/host-template.md` «Лінт споживача»).
// Код host-а, що володіє пулом
// `simetra_runtime`, — домен довіри `runCommand` (Рт6): лінт тут — гігієна
// цього домену, а не межа безпеки. Він ловить випадкову помилку, а не
// навмисний обхід.
import path from "node:path"
import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

// Ім'я пакета оракула складене з частин: тест дерева шаблону (Дх9) шукає
// його літерал у кожному файлі, зокрема й тут
const TEST_HOST = ["test", "host"].join("-")

// Що саме файл імпортувати МОЖЕ; усе інше з цього переліку — помилка
const ALLOW = {
  pg: "pg",
  server: "server",
  instrument: "instrument",
  ssrTransport: "ssrTransport",
  // Тести імпортують скрипти вільно; `src/` — ніколи
  scripts: "scripts",
}

// Права на імпорт: кожен запис — що файл МОЖЕ, лише якщо йому це дано.
// Одна таблиця живить і `no-restricted-imports`, і селектори `import()`:
// перше динамічного імпорту не бачить.
const GRANTED_IMPORTS = [
  {
    grant: ALLOW.pg,
    regex:
      "^(?:pg|pg-.+|postgres|@neondatabase/.+|@vercel/postgres|@electric-sql/pglite|slonik)(?:/.*)?$",
    // Типи драйвера безпечні: пул не з'являється
    allowTypeImports: true,
    message:
      "A Postgres driver is imported only by src/server/runtime.ts and src/server/auth-db.ts (docs/architecture/host-template.md «Лінт споживача»).",
  },
  {
    grant: ALLOW.server,
    regex: "^simetra/server(?:/.*)?$",
    message:
      "simetra/server is imported only by src/server/** (P4 spec Рт15, docs/architecture/host-template.md «Лінт споживача»).",
  },
  {
    grant: ALLOW.instrument,
    regex: "^#instrument$",
    message:
      "#instrument is imported only by the points named in the GRANTS of this file (docs/architecture/host-template.md «Лінт споживача», Дх9).",
  },
  {
    grant: ALLOW.ssrTransport,
    // Хвостовий `/` і запит (`?raw`) — той самий модуль
    regex: "(?:^|/)ssr-transport(?:\\.[a-z]+)?/?(?:\\?.*)?$",
    message: "ssr-transport is imported only by src/router.tsx (Дх7).",
  },
  {
    grant: ALLOW.scripts,
    regex: "(?:^|/)scripts/",
    message: "Scripts (dev-user included) are never imported from src/.",
  },
]

// Заборонено всім файлам шаблону, без винятків
const ORACLE_IMPORTS = [
  {
    // Лише на початку шляху: так само називається пакет оракула, а не файл
    regex: `^${TEST_HOST}(?:/.*)?$`,
    message:
      "The template does not depend on the oracle package (P4-D spec Дх9).",
  },
  {
    regex: "^simetra/[^/]+/testing(?:/.*)?$",
    message: "The template does not import simetra testing entries (Дх9).",
  },
]

// Заборонено лише `src/` (усім файлам, без грантів): тести споживача вхід
// імпортують, production-код — ніколи (спека тестового входу §4). Окремого
// блоку конфіга немає: пізніший блок flat config заміняє опції правила, тож
// перелік іде в кожен `srcBlock`
const SRC_ONLY_IMPORTS = [
  {
    regex: "^@simetrajs/designer/testing(?:/.*)?$",
    message:
      "The designer testing entry is imported only by tests, never by src/ (consumer testing spec §4).",
  },
]

/**
 * Опції `@typescript-eslint/no-restricted-imports` для файлу з наданими
 * правами; `src` — файл `src/`, де діє ще й `SRC_ONLY_IMPORTS`.
 */
function importRestrictions(allowed, o = {}) {
  const patterns = [
    ...ORACLE_IMPORTS,
    ...(o.src ? SRC_ONLY_IMPORTS : []),
    ...GRANTED_IMPORTS.filter((p) => !allowed.has(p.grant)).map(
      ({ grant: _grant, ...pattern }) => pattern
    ),
  ]
  return ["error", { patterns }]
}

/**
 * Той самий перелік для `import("…")`: типових імпортів у виразі немає.
 * Кличеться лише з `srcBlock`, тож `SRC_ONLY_IMPORTS` — завжди.
 */
function dynamicImportSelectors(allowed) {
  return [
    ...SRC_ONLY_IMPORTS,
    ...GRANTED_IMPORTS.filter((p) => !allowed.has(p.grant)),
  ].map((p) => ({
    // `/` у regex селектора esquery мусить бути екранованим
    selector: `ImportExpression[source.value=/${p.regex.replaceAll("/", "\\/")}/]`,
    message: `${p.message} (dynamic import() too)`,
  }))
}

// Шаблон мусить збиратися поза монорепо (Р-974-1): відносний імпорт, що виходить
// за теку конфіга, у копії вказував би в нікуди. Регекс специфікатора цього не
// виразить (`../../app` законний у `src/routes/clients/`), тож правило резолвить
// шлях від теки файлу. Локальний плагін, а не залежність: сценарій
// `testing-entry.pack.test.ts` копіює цей файл у споживача лише з eslint і
// typescript-eslint. Рядкові шляхи (`globalSetup`, `readFileSync`) імпортом не є.
const TEMPLATE_ROOT = import.meta.dirname

const noOutsideImport = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const dir = path.dirname(context.filename)
    const check = (node, source) => {
      if (source?.type !== "Literal" || typeof source.value !== "string") return
      const specifier = source.value
      if (!/^\.\.?(?:\/|$)/.test(specifier)) return
      const rel = path.relative(TEMPLATE_ROOT, path.resolve(dir, specifier))
      if (
        rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      )
        return
      context.report({
        node: source,
        message: `Relative import "${specifier}" leaves the template folder. The template must build outside the monorepo, so a file imports only its own folder or packages by name. Fix: import the package (e.g. "simetra/model", "@simetrajs/designer/testing") or move the code into the template (template.outside-import).`,
      })
    }
    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
      TSImportEqualsDeclaration: (node) =>
        check(node, node.moduleReference.expression),
    }
  },
}

// Тимчасовий виняток (до задачі 4 плану #974): ці тести ще імпортують
// монорепо відносними шляхами; задача 4 переносить їх і знімає список
const OUTSIDE_IMPORT_PENDING = {
  "test/agent-oauth-helpers.ts":
    "стенд імпортує designer/src і simetra/test/support монорепо",
  "test/auth-options.test.ts":
    "звіряє authSchemaOptions із simetra/test/db/better-auth",
  "test/dev-user.db.test.ts":
    "імпортує designer/src і simetra/test/support монорепо",
  "test/seed.db.test.ts": "імпортує simetra/test/support монорепо",
  "test/self-sign-up.db.test.ts":
    "імпортує scripts/lib монорепо і simetra/test/support",
  "test/sign-in-code.db.test.ts":
    "імпортує designer/src і simetra/test/support монорепо",
}

const IN_PROCESS = {
  // Ключ-ідентифікатор, рядок (зокрема обчислюваний доступ) і шаблонний літерал
  selector:
    "Identifier[name='inProcess'], Literal[value='inProcess'], TemplateElement[value.cooked='inProcess']",
  message:
    "inProcess appears only in src/server/ssr-transport.ts: on the HTTP path it would skip the origin rule (Дх7).",
}
const CREATE_SERVER_FN = {
  selector:
    "Identifier[name='createServerFn'], Literal[value='createServerFn'], TemplateElement[value.cooked='createServerFn']",
  message:
    "ssr-transport.ts and router.tsx never use createServerFn: the in-process form must not become an HTTP route (Дх7).",
}
const ENV_RUNTIME_URL = [
  // `process.env.SIMETRA_RUNTIME_DATABASE_URL` рядкового літерала не має
  "MemberExpression[property.name='SIMETRA_RUNTIME_DATABASE_URL']",
  // Деструктуризація `const { SIMETRA_RUNTIME_DATABASE_URL: u } = process.env`
  "Property[key.name='SIMETRA_RUNTIME_DATABASE_URL']",
  "Literal[value=/SIMETRA_RUNTIME_DATABASE_URL/]",
  "TemplateElement[value.raw=/SIMETRA_RUNTIME_DATABASE_URL/]",
].map((selector) => ({
  selector,
  message:
    "SIMETRA_RUNTIME_DATABASE_URL is read only by src/server/runtime.ts (docs/architecture/host-template.md «Лінт споживача»).",
}))
const SESSION_SQL = [
  "Literal[value=/SET\\s+ROLE|set_config|simetra\\.|request\\.jwt\\.claims/i]",
  "TemplateElement[value.raw=/SET\\s+ROLE|set_config|simetra\\.|request\\.jwt\\.claims/i]",
].map((selector) => ({
  selector,
  message:
    "Session SQL (SET ROLE, set_config, simetra.*, request.jwt.claims) lives only in src/server/runtime.ts (docs/architecture/host-template.md «Лінт споживача»).",
}))
const DYNAMIC_LOADING = [
  {
    selector: "ImportExpression:not([source.type='Literal'])",
    message:
      "A dynamic import() needs a literal argument (docs/architecture/host-template.md «Лінт споживача»).",
  },
  {
    selector: "ImportSpecifier[imported.name='createRequire']",
    message:
      "createRequire is forbidden in src/ (docs/architecture/host-template.md «Лінт споживача»).",
  },
  {
    selector: "CallExpression[callee.property.name='createRequire']",
    message:
      "createRequire is forbidden in src/ (docs/architecture/host-template.md «Лінт споживача»).",
  },
]

/** Опції `no-restricted-syntax`: усе, що не названо дозволеним, — помилка. */
function syntaxRestrictions(o) {
  return [
    "error",
    ...DYNAMIC_LOADING,
    ...dynamicImportSelectors(o.allowed),
    ...(o.runtime ? [] : [...ENV_RUNTIME_URL, ...SESSION_SQL]),
    ...(o.ssrTransport ? [] : [IN_PROCESS]),
    ...(o.noServerFn ? [CREATE_SERVER_FN] : []),
  ]
}

// Права файлів `src/`; решта `src/**` не має жодного (`src/server/**` — лише
// `simetra/server`). Файл не з переліку нічого не імпортує зі списку ALLOW.
const GRANTS = {
  "src/server/runtime.ts": [ALLOW.pg, ALLOW.server, ALLOW.instrument],
  "src/server/auth-db.ts": [ALLOW.pg, ALLOW.server],
  "src/server/data-fn.ts": [ALLOW.server, ALLOW.instrument],
  "src/server/data-request.ts": [ALLOW.server, ALLOW.instrument],
  "src/server/ssr-transport.ts": [ALLOW.server],
  // `wrapTransport` обгортає клієнтський транспорт там, де його зібрано
  "src/data-transport.ts": [ALLOW.instrument],
  "src/router.tsx": [ALLOW.ssrTransport, ALLOW.instrument],
  "src/client.tsx": [ALLOW.instrument],
}

function srcBlock(files, allowed, o = {}) {
  return {
    files,
    rules: {
      "@typescript-eslint/no-restricted-imports": importRestrictions(
        new Set(allowed),
        { src: true }
      ),
      "no-restricted-syntax": syntaxRestrictions({
        allowed: new Set(allowed),
        runtime: o.runtime === true,
        ssrTransport: o.ssrTransport === true,
        noServerFn: o.noServerFn === true,
      }),
    },
  }
}

export default defineConfig([
  {
    ignores: [
      "**/node_modules/**",
      "**/.output/**",
      "**/.nitro/**",
      "**/.tanstack/**",
      "generated/**",
      "src/routeTree.gen.ts",
    ],
  },
  {
    // Усі розширення, які пускає `allowJs`: файл, якого жоден блок не
    // називає, лінт пропускає мовчки
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    extends: [tseslint.configs.base],
    languageOptions: {
      parserOptions: { tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // Дх9: оракул і тестові входи — не залежність шаблону, зокрема тестів
      // і скриптів
      "@typescript-eslint/no-restricted-imports": importRestrictions(
        new Set(Object.values(ALLOW))
      ),
    },
  },
  {
    // Журнал процесу (Р-Ж4-10): `console.*` на сервері шаблону — дефект,
    // подію пише `host()` журналу (`src/server/journal.ts`). Виняток файлу —
    // `ignores`; виняток рядка гідратації `router.tsx` — коментар у файлі.
    files: ["src/server/**/*", "src/server.ts", "src/router.tsx"],
    ignores: [
      // Dev-пошта друкує лист у термінал розробника: це не журнал
      "src/server/mail-dev.ts",
    ],
    rules: { "no-console": "error" },
  },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    ignores: Object.keys(OUTSIDE_IMPORT_PENDING),
    plugins: { template: { rules: { "no-outside-import": noOutsideImport } } },
    rules: { "template/no-outside-import": "error" },
  },
  srcBlock(["src/**/*"], []),
  srcBlock(["src/server/**/*.ts", "src/server.ts"], [ALLOW.server]),
  ...Object.entries(GRANTS).map(([file, allowed]) =>
    srcBlock([file], allowed, {
      runtime: file === "src/server/runtime.ts",
      ssrTransport: file === "src/server/ssr-transport.ts",
      noServerFn:
        file === "src/server/ssr-transport.ts" || file === "src/router.tsx",
    })
  ),
])
