import js from "@eslint/js"
import tseslint from "typescript-eslint"
import { defineConfig, globalIgnores } from "eslint/config"
import { standardColumnConfigs } from "./eslint.standard-columns.js"
import { identityConfigs } from "./eslint.identity.js"
import { dropDatabaseConfigs } from "./eslint.drop-database.js"
import { cssConfigs } from "./eslint.css.js"
import { storeVerdictConfigs } from "./eslint.store-verdict.js"
import { tierZoneConfigs } from "./eslint.tier-zones.js"
import { writeFateConfigs } from "./eslint.write-fate.js"

export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
  {
    // `no-floating-promises` потребує типів (`docs/architecture/client-data.md` «Шари»); інші яруси
    // лишаються на парсері без типів, бо типізований лінт помітно дорожчий.
    // allowDefaultProject — закритий перелік віртуальних фікстур
    // test/tier-boundary.test.ts: фікстура поза ним дає `Parsing error`, і
    // тестові хелпери кидають, а не мовчки зеленіють. typescript-eslint не
    // приймає `**`, а межа default project (8) рахує відкриті файли.
    files: [
      "src/data/**/*.{ts,tsx,mts,cts}",
      "src/server/**/*.{ts,tsx,mts,cts}",
    ],
    // Тести `src/server` лишаються на парсері без типів: `void` там —
    // навмисний виклик без очікування (хуки, планувальник оракула).
    ignores: ["src/server/__tests__/**"],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            "src/data/__fixture.ts",
            "src/data/a/b/__fixture.ts",
            "src/data/runtime/__fixture.ts",
            "src/data/store/__fixture.ts",
            "src/data/centrifugo/__fixture.ts",
            "src/data/nested/__fixture.ts",
            "src/data/__tests__/__fixture.ts",
            "src/server/__fixture.ts",
            "src/server/x.ts",
            "src/server/signals/__fixture.ts",
            "src/server/a/b/__fixture.ts",
          ],
          // Сім фікстур `src/data` і чотири `src/server`: типовий ліміт (8)
          // тісний, а кожна фікстура відкривається один раз на процес.
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 12,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: { "@typescript-eslint/no-floating-promises": "error" },
  },
  {
    // T3: оператор, поставлений відправником `send`, не плаває — `void` його
    // не ховає (`ignoreVoid: false`): відмова оператора мусить дійти до
    // тіла. Парсер і перелік фікстур — спільні з `src/data` вище:
    // projectService один на процес.
    files: ["src/server/**/*.{ts,tsx,mts,cts}"],
    ignores: ["src/server/__tests__/**"],
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        { ignoreVoid: false },
      ],
    },
  },
  {
    // Файли T4 з DOM-типами не входять у `tsconfig.json` (T0 не бачить DOM) —
    // їх типізований лінт читає `tsconfig.dom.json`.
    files: ["src/data/react/**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ["./tsconfig.dom.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // `oidc-provider` без власних типів: кожен модуль ядра, що його імпортує,
    // сам називає локальний `oidc-provider.d.ts`. Тоді типи бачить будь-який
    // tsconfig, який доходить до модуля, а не лише той, що включає теку
    files: ["src/shell/agent-oauth/*.ts"],
    rules: {
      "@typescript-eslint/triple-slash-reference": [
        "error",
        { lib: "always", path: "always", types: "prefer-import" },
      ],
    },
  },
  {
    // Параметр у звичайних лапках людина побачила б дослівно (`${p.table}`), а
    // тест каталогу вмикає не кожну гілку тексту
    files: ["src/compiler/messages.ts"],
    rules: { "no-template-curly-in-string": "error" },
  },
  ...tierZoneConfigs,
  ...standardColumnConfigs,
  ...identityConfigs,
  ...storeVerdictConfigs,
  ...writeFateConfigs,
  ...cssConfigs,
  ...dropDatabaseConfigs,
])
