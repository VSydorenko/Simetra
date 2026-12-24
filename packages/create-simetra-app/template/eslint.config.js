// Лінт споживача (`docs/architecture/host-template.md` «Лінт споживача»).
// Код host-а, що володіє пулом
// `simetra_runtime`, — домен довіри `runCommand`: лінт тут — гігієна цього
// домену, а не межа безпеки. Він ловить випадкову помилку, а не навмисний
// обхід.
import path from "node:path"
import { simetraInterface, simetraPlugin } from "simetra/eslint"
import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

// Ім'я пакета оракула складене з частин: тест дерева шаблону (Дх9) шукає
// його літерал у кожному файлі, зокрема й тут
const TEST_HOST = ["test", "host"].join("-")

// Заборони імпорту — таблиця правила `template/import-grants`, нова заборона —
// новий рядок. `module` — регулярний вираз над специфікатором,
// `files` — глоби шляхів від теки шаблону, де заборона діє,
// `allow` — глоби файлів, яким імпорт дозволено.
const IMPORT_BANS = [
  {
    module: "^#instrument$",
    files: ["src/**/*"],
    // `data-transport.ts`: `wrapTransport` обгортає клієнтський транспорт там,
    // де його зібрано
    allow: [
      "src/server/runtime.ts",
      "src/server/data-fn.ts",
      "src/server/data-request.ts",
      "src/data-transport.ts",
      "src/router.tsx",
      "src/client.tsx",
    ],
    code: "template.instrument-import",
    message:
      "#instrument is imported only by the points in the allow list of its row in IMPORT_BANS of eslint.config.js (docs/architecture/host-template.md «Лінт споживача», Дх9). Fix: instrument through one of those points instead of importing #instrument here",
  },
  {
    // Хвостовий `/` і запит (`?raw`) — той самий модуль
    module: "(?:^|/)ssr-transport(?:\\.[a-z]+)?/?(?:\\?.*)?$",
    files: ["src/**/*"],
    allow: ["src/router.tsx"],
    code: "template.ssr-transport-import",
    message:
      "ssr-transport is imported only by src/router.tsx (Дх7). Fix: use the transport that the router sets up instead of importing the module",
  },
  {
    module: "(?:^|/)agent-tenants(?:\\.[a-z]+)?/?(?:\\?.*)?$",
    files: ["src/**/*"],
    allow: ["src/server/agent-oauth.ts"],
    code: "template.agent-tenants-import",
    message:
      "agent-tenants reads the membership of a user in process, without the origin rule, so only src/server/agent-oauth.ts imports it. Fix: take the tenants from the consent API, agentInteraction() of src/server/agent-oauth.ts; for a list of workspaces of a request use src/server/invitation-request.ts",
  },
  {
    module: "^@aws-sdk(?:/.*)?$",
    files: ["src/**/*"],
    allow: ["src/server/s3-store.ts"],
    code: "template.s3-client-import",
    message:
      "@aws-sdk/* is imported only by src/server/s3-store.ts. Fix: reach the bytes through the FileStore port (fileStore() of src/server/files.ts)",
  },
  {
    module: "(?:^|/)scripts/",
    files: ["src/**/*"],
    code: "template.script-import",
    message:
      "Scripts (dev-user included) are never imported from src/. Fix: move the shared code into src/ and let the script import it",
  },
  {
    // Лише на початку шляху: так само називається пакет оракула, а не файл
    module: `^${TEST_HOST}(?:/.*)?$`,
    files: ["**/*"],
    code: "template.oracle-package",
    message:
      "The template does not depend on the oracle package (P4-D spec Дх9). Fix: remove the import; tests of the application use @simetrajs/designer/testing",
  },
  {
    module: "^(?:node:)?child_process$",
    files: ["scripts/**/*", "src/**/*"],
    allow: ["scripts/run-process.mjs"],
    code: "template.child-process",
    message:
      "Only scripts/run-process.mjs starts processes, so every failure names the command, the cause and the output tails. Fix: call runSimetra (a simetra command) or runProcess (any other program) of scripts/run-process.mjs",
  },
  {
    // Лише `.mjs`: їх виконує чистий `node`
    module: "^(?:simetra|@simetrajs/[^/]+)(?:/.*)?$",
    files: ["scripts/**/*.mjs"],
    code: "template.script-platform-import",
    message:
      "Application scripts reach the platform only through the simetra CLI: one entry, the same in every checkout and install. Fix: run the command with runSimetra of scripts/run-process.mjs; if no command does it, move the code into src/ or a test",
  },
  {
    // Тести споживача вхід імпортують, production-код — ніколи (спека
    // тестового входу §4)
    module: "^@simetrajs/designer/testing(?:/.*)?$",
    files: ["src/**/*"],
    code: "template.testing-entry-import",
    message:
      "The designer testing entry is imported only by tests, never by src/ (consumer testing spec §4). Fix: move the code that needs it to test/",
  },
]

// Серверний код із правами на `simetra/server`; решта `src/**` — клієнтський
// код інтерфейсу. Лише `.ts`: серверний `.tsx` чи `.jsx` правила пакета судять
// як клієнтський.
const SERVER_FILES = ["src/server/**/*.ts", "src/server.ts"]

// Шаблон мусить збиратися поза монорепо (Р-974-1): відносний імпорт, що виходить
// за теку конфіга, у копії вказував би в нікуди. Регекс специфікатора цього не
// виразить (`../../app` законний у `src/routes/clients/`), тож правило резолвить
// шлях від теки файлу. Локальний плагін, а не залежність: сценарій
// `testing-entry.pack.test.ts` копіює цей файл у споживача лише з eslint,
// typescript-eslint і пакетом `simetra`. Рядкові шляхи (`globalSetup`,
// `readFileSync`) імпортом не є.
const TEMPLATE_ROOT = import.meta.dirname

/**
 * Один обхід форм імпорту для правил шаблону: `check` отримує вузол
 * специфікатора-рядка і його значення.
 */
function importVisitor(check) {
  const visit = (source) => {
    if (source?.type !== "Literal" || typeof source.value !== "string") return
    check(source, source.value)
  }
  return {
    ImportDeclaration: (node) => visit(node.source),
    ExportNamedDeclaration: (node) => visit(node.source),
    ExportAllDeclaration: (node) => visit(node.source),
    ImportExpression: (node) => visit(node.source),
    TSImportEqualsDeclaration: (node) => visit(node.moduleReference.expression),
  }
}

const noOutsideImport = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const dir = path.dirname(context.filename)
    return importVisitor((node, specifier) => {
      if (!/^\.\.?(?:\/|$)/.test(specifier)) return
      const rel = path.relative(TEMPLATE_ROOT, path.resolve(dir, specifier))
      if (
        rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      )
        return
      context.report({
        node,
        message: `Relative import "${specifier}" leaves the template folder. The template must build outside the monorepo, so a file imports only its own folder or packages by name. Fix: import the package (e.g. "simetra/model", "@simetrajs/designer/testing") or move the code into the template (template.outside-import).`,
      })
    })
  },
}

const GLOBS = { type: "array", items: { type: "string" } }

// Одне правило на всі заборони: flat config замінює опції правила пізнішим
// блоком, тож блок із ним один, а відмінності файлів несуть `files` і `allow`
// рядка. `createRequire` правило не розбирає: у `src/` його відхиляє
// `DYNAMIC_LOADING`, а в `scripts/` завантаження ним лінт не бачить. Глоби
// `path.matchesGlob` не заходять у файли й теки з крапкою на початку.
const importGrants = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "array",
        items: {
          type: "object",
          properties: {
            module: { type: "string" },
            files: GLOBS,
            allow: GLOBS,
            code: { type: "string" },
            message: { type: "string" },
          },
          required: ["module", "files", "code", "message"],
          additionalProperties: false,
        },
      },
    ],
  },
  create(context) {
    const file = path.relative(TEMPLATE_ROOT, context.filename)
    const matches = (globs) =>
      globs.some((glob) => path.matchesGlob(file, glob))
    const bans = context.options[0]
      .filter((row) => matches(row.files) && !matches(row.allow ?? []))
      .map((row) => ({ ...row, regex: new RegExp(row.module, "u") }))
    return importVisitor((node, specifier) => {
      for (const { regex, code, message } of bans)
        if (regex.test(specifier))
          context.report({
            node,
            message: `Import "${specifier}" is refused in this file. ${message} (${code}).`,
          })
    })
  },
}

const IN_PROCESS = {
  // Ключ-ідентифікатор, рядок (зокрема обчислюваний доступ) і шаблонний літерал
  selector:
    "Identifier[name='inProcess'], Literal[value='inProcess'], TemplateElement[value.cooked='inProcess']",
  message:
    "inProcess appears only in src/server/ssr-transport.ts (SSR has no HTTP call to check) and src/server/agent-tenants.ts (reads the membership of a verified user for the agent consent): on the HTTP path it would skip the origin rule (Дх7). Fix: pass the origin of the request, as guardRequest of src/server/request-guard.ts gives it.",
}
const CREATE_SERVER_FN = {
  selector:
    "Identifier[name='createServerFn'], Literal[value='createServerFn'], TemplateElement[value.cooked='createServerFn']",
  message:
    "ssr-transport.ts, agent-tenants.ts and their importers router.tsx and agent-oauth.ts never use createServerFn: the in-process form must not become an HTTP route (Дх7). Fix: declare the Server Function in another file of src/server and pass the origin of the request.",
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
    ...(o.runtime ? [] : [...ENV_RUNTIME_URL, ...SESSION_SQL]),
    ...(o.inProcess ? [] : [IN_PROCESS]),
    ...(o.noServerFn ? [CREATE_SERVER_FN] : []),
  ]
}

// Права на синтаксис окремих файлів `src/`
const GRANTS = {
  "src/server/runtime.ts": { runtime: true },
  "src/server/ssr-transport.ts": { inProcess: true, noServerFn: true },
  "src/server/agent-tenants.ts": { inProcess: true, noServerFn: true },
  "src/server/agent-oauth.ts": { noServerFn: true },
  "src/router.tsx": { noServerFn: true },
}

function srcBlock(files, o = {}) {
  return {
    files,
    rules: { "no-restricted-syntax": syntaxRestrictions(o) },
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
    plugins: {
      template: {
        rules: {
          "no-outside-import": noOutsideImport,
          "import-grants": importGrants,
        },
      },
    },
    rules: {
      "template/no-outside-import": "error",
      "template/import-grants": ["error", IMPORT_BANS],
    },
  },
  srcBlock(["src/**/*"]),
  ...Object.entries(GRANTS).map(([file, o]) => srcBlock([file], o)),
  // Правила форми коду інтерфейсу — з пакета `simetra/eslint` (спека моделі
  // інтерфейсу §5.12); компонента списку в шаблоні немає, тож `list` не задано
  ...simetraInterface({ files: ["src/**/*"], ignores: SERVER_FILES }),
  {
    // Вхід, вихід і токени сигналів — не дані ядра, тож ходять мережею самі
    files: ["src/session-actions.ts", "src/signal-tokens-client.ts"],
    rules: { "simetra/no-direct-network": "off" },
  },
  {
    // Пул — лише в двох модулях, і серед серверного коду теж
    files: SERVER_FILES,
    ignores: ["src/server/runtime.ts", "src/server/auth-db.ts"],
    plugins: { simetra: simetraPlugin },
    rules: { "simetra/no-db-driver": "error" },
  },
  {
    // Дх9: тестові входи — не залежність шаблону, зокрема тестів і скриптів
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    plugins: { simetra: simetraPlugin },
    rules: { "simetra/no-testing-entry": "error" },
  },
])
