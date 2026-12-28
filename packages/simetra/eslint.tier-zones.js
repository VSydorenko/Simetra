// Лінт-зони ярусів T0–T6 і межа з фреймворками (платформна спека §3.1, Р16).
//
// Обмеження механізму: `no-restricted-imports` звіряє рядок специфікатора, а не
// резолвлений модуль, і не бачить динамічного `import()` та типового
// `import("../compiler").X`. Це межа механізму, а не дірка, яку треба
// закривати переліком.

import { simetraInterface } from "simetra/eslint"
import { STANDARD_COLUMN_SELECTORS } from "./eslint.standard-columns.js"
import { IDENTITY_SELECTORS } from "./eslint.identity.js"

// Порядок = номер ярусу: імпортувати дозволено лише нижчі яруси.
const TIERS = ["model", "compiler", "schema", "server", "data", "ui", "shell"]

// Один regex на зону покриває і bare-субшлях (`simetra/<ярус>`), і будь-яку
// кількість `../` (зокрема через корінь пакета `src/`). Після імені яруса
// вимагаємо `/` або кінець рядка, щоб реальна тека `schemas` у T0 не
// збігалася з ярусом `schema`.
function tierPattern(tiers) {
  const alt = tiers.join("|")
  return `^(?:simetra/(?:${alt})|(?:\\./)?(?:\\.\\./)+(?:src/)?(?:${alt}))(?:/|$)`
}

// Роутер, host-фреймворк і бібліотеки рушія даних заборонені в T5 ui.
const FRAMEWORK_PATTERN =
  "^(?:@tanstack/(?:react-)?(?:router|start|db|query)(?:[-/].*)?|react-router(?:[-/].*)?|next(?:/.*)?|@supabase/.*)$"

const FRAMEWORK_MESSAGE =
  "t5.framework-import: this module is a router, a data-fetching library or the host framework. Rule (Framework boundary, platform spec §3.1): T5 ui imports only React, T4 contracts, the navigation adapter interface and the headless UI libraries the spec names (virtualisation). Fix: navigate through useNavigation of src/ui, read and write through simetra/data/react; code that needs the framework belongs to T6 src/shell or the host."

const SERVER_MESSAGE =
  "Tier zone: src/data and src/ui must not import simetra/server; they depend on T4 contracts and T0 metadata only (ADR-0065)."

// Ярусний regex бачить лише `..` на початку шляху, тож `./a/../../server`
// обходив би його. Нормалізований шлях — без `..` після звичайного сегмента.
// Три гілки: `..` після звичайного сегмента; порожній сегмент (`//`); сегмент
// `.` будь-де, крім єдиного початкового `./` (`.././model`, `../../src/./model`).
const NORMALIZED_PATTERN =
  "^\\.\\.?/(?:[^/]+/)*?(?!\\.\\.?/)[^/]+/\\.\\.(?:/|$)|^\\.\\.?/(?:.*/)?/|^\\.\\.?/(?:.*/)?\\.(?:/|$)"

const NORMALIZED_MESSAGE =
  "Tier zone: use a normalized relative path (no `..` after a regular segment, no `.` segment after the start, no empty segment); a non-normalized path bypasses the tier check."

function tierMessage(tier, index) {
  return (
    `Tier zone: src/${tier} is T${index}; import only lower tiers (platform spec §3.1). ` +
    "Moving an import upward is an architectural decision that changes the tier table in eslint.tier-zones.js."
  )
}

const tierConfigs = TIERS.flatMap((tier, index) => {
  const higher = TIERS.slice(index + 1)
  // Нормалізований шлях — у кожному ярусі, зокрема shell: опції правила flat
  // config заміняються цілком, тож шаблон живе в тому самому блоці.
  const patterns = [{ regex: NORMALIZED_PATTERN, message: NORMALIZED_MESSAGE }]
  if (higher.length > 0) {
    patterns.push({
      regex: tierPattern(higher),
      message: tierMessage(tier, index),
    })
  }
  // Ярусна й фреймворкова групи мусять жити в одному правилі ui: flat config
  // замінює опції правила цілком, тож окремий блок затер би ярусну групу.
  if (tier === "ui") {
    patterns.push({ regex: FRAMEWORK_PATTERN, message: FRAMEWORK_MESSAGE })
  }
  // data і ui читають лише контракти T0: серверний рантайм (з'єднання,
  // транзакції) — не їхня залежність, хоч ярус server нижчий.
  if (tier === "data" || tier === "ui") {
    patterns.push({ regex: tierPattern(["server"]), message: SERVER_MESSAGE })
  }
  // Бібліотек рушія даних у T4 немає зовсім (власне ядро); правило ярусу, а не
  // чистоти, бо чистота пропускає `__tests__`, а тест теж не тягне TanStack.
  if (tier === "data") {
    patterns.push({
      regex: "^@tanstack(?:/|$)",
      message:
        "T4 purity: src/data imports no @tanstack/* library (own data core, `docs/architecture/client-data.md` «Шари»).",
    })
  }
  return [
    {
      files: [`src/${tier}/**/*.{ts,tsx,mts,cts}`],
      rules: {
        "no-restricted-imports": ["error", { patterns }],
      },
    },
  ]
})

// Правила форми коду інтерфейсу (спека моделі інтерфейсу §5.12) — з пакета
// `simetra/eslint`, тими самими, що й у застосунків. Тести виключено, як і в
// блоках чистоти.
const UI_FILES = ["src/ui/**/*.{ts,tsx,mts,cts}"]
const UI_IGNORES = ["**/__tests__/**"]

const interfaceConfigs = simetraInterface({
  files: UI_FILES,
  ignores: UI_IGNORES,
  list: "src/ui/list/**",
})

// Версій рядків T5 не порівнює ніде, також у модулі чернетки (Р-1176-6): номер
// порівнянний лише в межах епохи, і пару судить одна функція ядра
// `rowNewerThanBase`. Порівняння самого номера не помітило б рядка іншої
// епохи, і чужу зміну перезаписало б мовчки. Відмова — на
// порівняння, у стороні якого `version` стоїть будь-де: `(a.version ?? 0) > b`,
// `Number(a.version) > b`, `a.version - b > 0`. Перевірка на `undefined` і
// `null` — не порівняння версій. Свідома ціна: `version` у тілі функції
// всередині сторони теж дає відмову. Поза гарантією лишається версія під
// іншим ім'ям (`const v = row.version`, `{ version: v }`).
// Ключ літерала (`{ version: 1 }`) версії не читає.
const HAS_VERSION =
  ":has(:not(Property) > Identifier[name='version'], MemberExpression[property.value='version'])"
// `type` — бо esquery порівнює рядками: у вузла без `name` шлях дає `undefined`.
const NO_VALUE = ["left", "right"].flatMap((side) => [
  `:not([${side}.type='Identifier'][${side}.name='undefined'])`,
  `:not([${side}.raw='null'])`,
])
const ROW_VERSION_SELECTOR = {
  selector: `BinaryExpression[operator=/^(?:[<>]=?|[!=]==?)$/]${NO_VALUE.join("")}${HAS_VERSION}`,
  message:
    "t5.row-version: a row version is compared by its number. Rule: src/ui never compares row versions itself, a number is comparable only within its version epoch and the data core judges the pair. Fix: in a screen read storeAhead, serverRead or canOverwrite of the draft view (DraftView of simetra/ui/model); in a draft call rowNewerThanBase(row, base) of simetra/data.",
}

// Дату з часом T5 показує й приймає в поясі проєкту, а методи `Date` місцевого
// часу й `toLocale*` беруть пояс (і мову) середовища: сервер і браузер
// намалювали б різне, а введене потрапило б у чужий день. Свідома ціна:
// відмову дає ім'я, хоч чий це метод. Поза гарантією — `new Date` з місцевого
// тексту й `Intl` без `timeZone`.
const LOCAL_DATE_NAMES =
  "/^(?:[gs]et(?:FullYear|Year|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)|getTimezoneOffset|to(?:Date|Time)String|toLocale\\w*)$/"
const LOCAL_DATE_SELECTOR = {
  selector: [
    `MemberExpression[property.name=${LOCAL_DATE_NAMES}]`,
    `MemberExpression[property.value=${LOCAL_DATE_NAMES}]`,
    `ObjectPattern > Property[key.name=${LOCAL_DATE_NAMES}]`,
  ].join(", "),
  message:
    "t5.local-date: a date is read or printed in the time zone or the language of the environment. Rule: src/ui shows and takes a moment only in the time zone of the project, so the server and any browser give the same text. Fix: momentToZonedTime(moment, zone) and zonedTimeToMoment(local, zone) of simetra/model with the zone of useTimeZone, or show the value with FieldView.",
}

// `src/ui` виключено з блоків стандартних колонок та ідентичності, тож їхні
// селектори T5 бере тут одними опціями `no-restricted-syntax`.
const UI_SYNTAX = [...STANDARD_COLUMN_SELECTORS, ...IDENTITY_SELECTORS]
const uiSyntaxConfigs = [
  {
    files: UI_FILES,
    ignores: UI_IGNORES,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...UI_SYNTAX,
        ROW_VERSION_SELECTOR,
        LOCAL_DATE_SELECTOR,
      ],
    },
  },
]

// Межі чистоти ярусів T0, T1, T3, T4, T5 і заборона рушія бази в усьому `src`.
// Окреме правило `@typescript-eslint/no-restricted-imports`, а не
// `no-restricted-imports`: flat config замінює опції правила цілком, тож ті
// самі опції в ярусному блоці затерли б ярусну зону (і навпаки). Тести
// виключено: за правилом AGENTS.md тести можуть читати фікстури через Node API.
const PURITY_FILES = (tier) => [`src/${tier}/**/*.{ts,tsx,mts,cts}`]
const PURITY_IGNORES = ["**/__tests__/**"]

// Драйвер бази й двигун схеми — у @simetrajs/designer (рішення Д5): рантайм-пакет
// не тягне їх навіть `import type`. Тести виключено — DB-тести T2 говорять із
// базою напряму. Патерн живе в кожному блоці правила, бо блок ярусу замінює
// опції загального блоку цілком.
const DB_ENGINE_PATTERN = {
  regex: "^(?:pg|@supabase/pg-delta)(?:/|$)",
  message:
    "Runtime boundary: simetra production sources import neither pg nor @supabase/pg-delta; the schema engine and database readers live in @simetrajs/designer (designer plan, decision 4).",
}

// Better Auth і kysely — лише тестова залежність `simetra`: міграція
// схеми `better_auth` потрібна DB-тестам, а не споживачеві пакета.
const TEST_ONLY_AUTH_PATTERN = {
  regex: "^(?:better-auth|kysely)(?:/|$)",
  message:
    "Test-only dependency: better-auth and kysely are devDependencies of simetra for DB tests; production sources must not import them (postgres profile plan 2a, decision R2).",
}

// SDK MCP — необов'язковий peer (спека П4-F §5.4): його імпортує лише
// `src/shell/mcp`, тож решта `simetra` працює без нього. Відносний `./mcp` чи
// `../mcp` з іншої теки тягнув би SDK у свій вхід так само.
const MCP_RELATIVE =
  "(?:\\./(?:\\.\\./)*|(?:\\.\\./)+)(?:(?:src/)?shell/)?mcp(?:/|$)"
const MCP_MESSAGE =
  "MCP zone: only src/shell/mcp imports @modelcontextprotocol/server or the mcp folder; the SDK is an optional peer of simetra (P4-F spec §5.4)."
const MCP_SDK_PATTERN = {
  regex: `^(?:@modelcontextprotocol/server(?:/|$)|${MCP_RELATIVE})`,
  message: MCP_MESSAGE,
}

// `oidc-provider` і `srvx` — необов'язкові peer входу `simetra/shell/agent-oauth`
// (спека П4-F §5.4): їх і саму теку імпортує лише `src/shell/agent-oauth`, тож
// решта `simetra` працює без них. Один шаблон на пакет і на обхід: на імпорт —
// одне повідомлення.
const AGENT_OAUTH_RELATIVE =
  "(?:\\./(?:\\.\\./)*|(?:\\.\\./)+)(?:(?:src/)?shell/)?agent-oauth(?:/|$)"
const AGENT_OAUTH_MESSAGE =
  "t6.agent-oauth-zone: this module imports oidc-provider, srvx or the agent-oauth folder. Rule (P4-F spec §5.4): only src/shell/agent-oauth imports them; both libraries are optional peers of simetra. Fix: move the code into src/shell/agent-oauth, or take what you need through the entry simetra/shell/agent-oauth."
const AGENT_OAUTH_PATTERN = {
  regex: `^(?:(?:oidc-provider|srvx)(?:/|$)|${AGENT_OAUTH_RELATIVE})`,
  message: AGENT_OAUTH_MESSAGE,
}

// Чистота T4 (`docs/architecture/client-data.md` «Шари»). Allow-list: нерелятивні імпорти — лише
// simetra/model, zod і react; `@tanstack/*` не дозволено ніде в `src/data`
// (власне ядро даних, без бібліотек рушія). Ядро в `src/data/store` ще й без
// `react`: його читає і React-міст, і Node-тести. Відносні імпорти пропущено
// allow-list-ом (`\\.`), а вихід з ярусу ловить окремий
// патерн: `../x` з `src/data/runtime` — легальний шлях усередині T4, тож
// заборона йде за іменем яруса, а не за самим `..`.
// `kind`: "store" — ядро без react; "data" — решта `src/data`; "centrifugo" —
// єдина тека, що імпортує SDK `centrifuge` (необов'язкова peer). Блок
// "centrifugo" іде після "data": у flat-конфігу пізніший блок для того самого
// правила замінює опції раннього цілком, тож усі патерни повторено.
function dataPurity(kind) {
  const store = kind === "store"
  const allowed = [
    "zod",
    "simetra/model",
    ...(store ? [] : ["react"]),
    ...(kind === "centrifugo" ? ["centrifuge"] : []),
  ]
  return {
    files: store
      ? ["src/data/store/**/*.{ts,tsx,mts,cts}"]
      : kind === "centrifugo"
        ? ["src/data/centrifugo/**/*.{ts,tsx,mts,cts}"]
        : PURITY_FILES("data"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            {
              regex: `^(?!\\.|(?:${allowed.join("|")})(?:/|$))`,
              message: store
                ? "T4 purity: src/data/store imports only ./…, simetra/model and zod; no react and no @tanstack/* (`docs/architecture/client-data.md` «Шари»)."
                : kind === "centrifugo"
                  ? "T4 purity: src/data/centrifugo imports only ./…, simetra/model, zod, react and centrifuge; no @tanstack/* (`docs/architecture/realtime.md` «Порт каналу (T0)»)."
                  : "T4 purity: src/data imports only ./…, simetra/model, zod and react; centrifuge only in src/data/centrifugo; no @tanstack/* (`docs/architecture/client-data.md` «Шари»).",
            },
            {
              regex: `^(?:\\./)?(?:\\.\\./)+(?:src/)?(?:${TIERS.filter((t) => t !== "data").join("|")})(?:/|$)`,
              message:
                "T4 purity: a relative path out of src/data embeds a second copy of another tier in dist/data (`docs/architecture/client-data.md` «Шари»).",
            },
            ...(kind === "centrifugo"
              ? []
              : [
                  {
                    // Лише `src/data/centrifugo` імпортує свою теку: відносний
                    // `./centrifugo` чи `../centrifugo` тягнув би `centrifuge` у
                    // `simetra/data`.
                    regex:
                      "^(?:(?:\\./(?:\\.\\./)*|(?:\\.\\./)+)(?:(?:src/)?data/)?centrifugo(?:/|$))",
                    message:
                      "T4 purity: only src/data/centrifugo imports its own folder; a relative centrifugo/… elsewhere pulls centrifuge into simetra/data (`docs/architecture/realtime.md` «Порт каналу (T0)»).",
                  },
                ]),
          ],
        },
      ],
    },
  }
}

// Зовнішні імпорти T5 — дозвільний перелік лише вжитого. Нова бібліотека дістає
// рядок у блоці, що її приносить, і тільки після того, як її назве платформна
// спека §9. Збіг точний: субшлях — це окремий вхід зі своїм вмістом.
const T5_IMPORTS = [
  "react",
  "@tanstack/react-virtual",
  "@base-ui/react/alert-dialog",
  "@base-ui/react/autocomplete",
  "@base-ui/react/button",
  "@base-ui/react/combobox",
  "@base-ui/react/dialog",
  "@base-ui/react/menu",
  "@base-ui/react/popover",
  "@base-ui/react/select",
  "@base-ui/react/tabs",
  "@headless-tree/core",
  "@headless-tree/react",
  "lucide-react",
  "simetra/model",
  "simetra/data",
  "simetra/data/react",
  "simetra/ui/model",
]

const T5_PATTERNS = [
  {
    regex: `^(?!\\.|(?:${T5_IMPORTS.join("|")})$)`,
    message: `t5.external-import: this module is not on the T5 import list. Rule: src/ui imports only relative paths and ${T5_IMPORTS.join(", ")}. Fix: use an entry of the list (routing, theming and transport belong to T6 or the host); a new library needs platform spec §9 to name it first, then a row in T5_IMPORTS of eslint.tier-zones.js, in the block that brings it.`,
  },
  {
    // Відносний `../data` вбудував би другу копію T4 в `dist/ui`.
    regex: "^(?:\\./)?(?:\\.\\./)+(?:src/)?data(?:/|$)",
    message:
      "t5.relative-data: a relative path from src/ui into src/data. Rule: T5 takes T4 through its package entry, a relative path embeds a second copy of T4 in dist/ui. Fix: import from simetra/data or simetra/data/react.",
  },
  {
    // Відносний `../model` вбудував би другу копію `simetra/ui/model` (чи T0)
    // або дав би спільний чанк.
    regex: "^(?:\\./(?:\\.\\./)*|(?:\\.\\./)+)(?:(?:src/)?ui/)?model(?:/|$)",
    message:
      "t5.relative-model: a relative path into a model folder. Rule: the rest of src/ui takes the form modules through their package entry, a relative path embeds a second copy of them. Fix: import from simetra/ui/model (the metamodel is simetra/model).",
  },
  {
    // Відносний шлях увів би бібліотеку календаря в `dist/ui/index`, і вона
    // стала б потрібна кожному застосунку.
    regex: "^(?:\\./(?:\\.\\./)*|(?:\\.\\./)+)(?:(?:src/)?ui/)?calendar(?:/|$)",
    message:
      "t5.relative-calendar: a relative path into src/ui/calendar. Rule: the calendar is the entry simetra/ui/calendar the application gives, so simetra/ui never needs its library. Fix: take it from useCalendarSource of src/ui/catalog.ts.",
  },
  { regex: `^${MCP_RELATIVE}`, message: MCP_MESSAGE },
  { regex: `^${AGENT_OAUTH_RELATIVE}`, message: AGENT_OAUTH_MESSAGE },
]

// Вхід `simetra/ui/calendar`: єдине місце, де є бібліотека календаря.
const UI_CALENDAR_IMPORTS = [
  "react",
  "react-aria-components",
  "@internationalized/date",
  "simetra/ui",
]
const UI_CALENDAR_PATTERN = {
  regex: `^(?!\\./(?!(?:.*/)?\\.\\.(?:/|$))|(?:${UI_CALENDAR_IMPORTS.join("|")})$)`,
  message: `t5.calendar-import: this module is not on the import list of src/ui/calendar. Rule: src/ui/calendar imports only ./… and ${UI_CALENDAR_IMPORTS.join(", ")}. Fix: pass what the calendar needs through CalendarProps; the field that opens it stands in src/ui/fields.`,
}

// Хости складають примітиви, а не навпаки (ADR-0196).
const UI_PRIMITIVE_PATTERN = {
  regex: "^(?:\\./)?(?:\\.\\./)+(?:(?:src/)?ui/)?(?:list|card)(?:/|$)",
  message:
    "t5.primitive-host: a primitive imports a host. Rule: src/ui/list and src/ui/card are built from src/ui/primitives, never the reverse. Fix: pass the value through a property of the primitive, or move the shared piece into src/ui/primitives.",
}

// Вхід `simetra/ui/model` — модулі форми без React і без записувача
// (UI-3а, Р-475а-1). Перелік дозвільний: з усього, що веде за теку моделі, він
// пускає лише T0 і `simetra/data`, тож заборони решти T5 тут не повторено —
// вони дали б друге повідомлення на той самий імпорт. `./model` чи `./mcp` тут
// — власні файли моделі, а не інша тека.
const UI_MODEL_IMPORT_PATTERN = {
  // `./` — лише без сегмента `..`, як у T3.
  regex: "^(?!\\./(?!(?:.*/)?\\.\\.(?:/|$))|(?:simetra/model|simetra/data)$)",
  message:
    "t5.model-import: this module is not on the import list of src/ui/model. Rule: src/ui/model imports only ./…, simetra/model and simetra/data — no React, no hooks, no other part of src/ui. Fix: keep React code in the rest of src/ui and pass plain values into the model module.",
}

const UI_MODEL_WRITER_PATH = {
  name: "simetra/data",
  importNames: ["writerOf", "DataWriter", "createDataRuntime"],
  message:
    "t5.model-writer: src/ui/model reaches the data writer. Rule: the model modules hold form state and never write. Fix: import only the read contracts of simetra/data; the host writes through the hooks of simetra/data/react.",
}

export const purityConfigs = [
  {
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            MCP_SDK_PATTERN,
            AGENT_OAUTH_PATTERN,
          ],
        },
      ],
    },
  },
  {
    // Блок дозволу: пізніший блок замінює опції загального цілком, тож
    // заборони рушія бази й тестових залежностей повторено без SDK MCP.
    files: ["src/shell/mcp/**/*.{ts,tsx,mts,cts}"],
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            AGENT_OAUTH_PATTERN,
          ],
        },
      ],
    },
  },
  {
    // Такий самий блок дозволу для `oidc-provider` і `srvx`
    files: ["src/shell/agent-oauth/**/*.{ts,tsx,mts,cts}"],
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            MCP_SDK_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: PURITY_FILES("model"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            {
              regex: "^(?!zod(?:/|$)|\\.|simetra/model(?:/|$))",
              message:
                "T0 purity: src/model imports only zod at runtime (AGENTS.md, metamodel rules).",
            },
          ],
        },
      ],
    },
  },
  {
    // Відносний `../model` вбудував би в dist/server другу копію T0, а
    // `pg`/`node:fs` зробили б рантайм залежним від I/O: порт бази приходить
    // ззовні (ADR-0065, ADR-0061). Дозволено `./…`, simetra/model, zod,
    // node:async_hooks.
    files: PURITY_FILES("server"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            {
              // `./` — лише без сегмента `..`: `./../model` чи `./a/../../model`
              // виходять з теки так само, як `../model`.
              regex:
                "^(?!\\./(?!(?:.*/)?\\.\\.(?:/|$))|zod(?:/|$)|simetra/model(?:/|$)|node:async_hooks$)",
              message:
                "T3 purity: src/server imports only ./…, simetra/model, zod and node:async_hooks.",
            },
          ],
        },
      ],
    },
  },
  dataPurity("data"),
  dataPurity("store"),
  dataPurity("centrifugo"),
  {
    // Перелік сам відмовляє все нерелятивне, тож окремих заборон пакетів тут
    // немає: у межах цього блоку вони дали б друге повідомлення на той самий
    // імпорт (ярусна зона — інше правило, `no-restricted-imports`, і свої
    // повідомлення додає окремо). Відносні шляхи перелік пропускає, тому їхні
    // заборони лишаються.
    files: PURITY_FILES("ui"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: T5_PATTERNS },
      ],
    },
  },
  {
    // Пізніший блок замінює опції правила, тож заборони T5 ідуть і сюди.
    files: PURITY_FILES("ui/primitives"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [...T5_PATTERNS, UI_PRIMITIVE_PATTERN] },
      ],
    },
  },
  {
    files: PURITY_FILES("ui/model"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [UI_MODEL_WRITER_PATH],
          patterns: [UI_MODEL_IMPORT_PATTERN],
        },
      ],
    },
  },
  {
    files: PURITY_FILES("ui/calendar"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [UI_CALENDAR_PATTERN] },
      ],
    },
  },
  {
    files: PURITY_FILES("compiler"),
    ignores: PURITY_IGNORES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            DB_ENGINE_PATTERN,
            TEST_ONLY_AUTH_PATTERN,
            MCP_SDK_PATTERN,
            AGENT_OAUTH_PATTERN,
            {
              regex:
                "^(?:node:|(?:fs|path|os|crypto|url|child_process)(?:/|$))",
              message:
                "T1 purity: the compiler is a pure function over a file map; disk access belongs to @simetrajs/designer (P2 spec §8.2).",
            },
          ],
        },
      ],
    },
  },
]

// У виробничому коді T4 немає нативного `TypeError`: помилку
// споживача кидає `DataError` з кодом (`data/errors.ts`). Це
// `no-restricted-globals` + `no-restricted-properties`, а не
// `no-restricted-syntax`: `identityConfigs` іде в `eslint.config.js` останнім і
// задає власні опції `no-restricted-syntax` для `src/**/*.ts`, тож затер би
// селектор. Глобаль ловить `new TypeError`, виклик і псевдонім
// (`const T = TypeError`); `globalThis.TypeError` — окремо. Межа гарантії:
// повторний кидок нативного винятку (`throw e` з чужого `catch`) і
// `Reflect.construct(TypeError, …)` правило не бачить.
const TYPE_ERROR_MESSAGE =
  "T4 rule: src/data throws no native TypeError, a caller's mistake is a DataError with a code. Fix: throw new DataError(code, what`…`) with the code's row in src/data/errors.ts (host-states spec §5.6)."
const dataErrorConfig = {
  files: ["src/data/**/*.{ts,tsx,mts,cts}"],
  ignores: ["**/__tests__/**"],
  rules: {
    "no-restricted-globals": [
      "error",
      { name: "TypeError", message: TYPE_ERROR_MESSAGE },
    ],
    "no-restricted-properties": [
      "error",
      {
        object: "globalThis",
        property: "TypeError",
        message: TYPE_ERROR_MESSAGE,
      },
    ],
  },
}

// Журнал T0–T6: `console.*` у production-коді — дефект, подія йде через
// `DiagnosticSink`/`emitDiagnostic` (Р-Ж4-11). Винятки — `ignores`, не
// коментарі: файл-приймач за замовчуванням і рантайм T4 до Ж5 #877.
const noConsoleConfig = {
  files: ["src/**/*.{ts,tsx,mts,cts}"],
  ignores: [
    ...PURITY_IGNORES,
    // Типовий приймач T3: єдине місце, де подію пишуть у `console.error`
    "src/server/default-sink.ts",
    // Ж5 #877: журнал рантайму даних T4 ще пише в `console.warn`
    "src/data/runtime/runtime.ts",
  ],
  rules: {
    "no-console": "error",
  },
}

// Production визначає лише host (ADR-0207, Р-1358-6): збірник підставляє
// `process.env.NODE_ENV` у застосунку, а не в пакеті, тож рішення ядра за цією
// змінною розійшлося б із рішенням host-а. Без `object` правило бачить читання
// з будь-якого об'єкта й деструктуризацію; ключ, зібраний у змінній, — ні.
const agentOauthProductionConfig = {
  files: ["src/shell/agent-oauth/**/*.{ts,tsx,mts,cts}"],
  ignores: PURITY_IGNORES,
  rules: {
    "no-restricted-properties": [
      "error",
      {
        property: "NODE_ENV",
        message:
          "t6.agent-oauth-production-by-host: this module reads NODE_ENV. Rule (ADR-0207): only the host decides what production is, src/shell/agent-oauth never judges it. Fix: take the decision from the host as an option, like processKeys of agentOauthKeys.",
      },
    ],
  },
}

export const tierZoneConfigs = [
  noConsoleConfig,
  ...tierConfigs,
  ...interfaceConfigs,
  ...uiSyntaxConfigs,
  ...purityConfigs,
  dataErrorConfig,
  agentOauthProductionConfig,
]

// Межа фреймворку для пакета `create-simetra-app` (AGENTS.md): TanStack Start —
// лише в застосунку шаблону `template/` і в `e2e/`; `src/` пакета (копіювальник)
// його не імпортує. Конфіг підключає `packages/create-simetra-app/eslint.config.js`,
// файли — відносно теки того пакета, тож `template/**` і `e2e/**` зоною не
// зачеплено.
export const frameworkBoundaryConfigs = [
  {
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@tanstack/(?:react-|solid-)?start(?:[-/].*)?$",
              message:
                "Framework boundary: TanStack Start is imported only by the host template (template/) and its e2e tests (e2e/), never by the package sources (AGENTS.md).",
            },
          ],
        },
      ],
    },
  },
]
