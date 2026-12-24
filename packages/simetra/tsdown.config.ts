import { defineConfig } from "tsdown"

// Пакет іде з `dist`, розробка — на сирому TS через dev-`exports`. Ярус — окремий
// entry; публічна поверхня пакета — лише ці яруси (заглушки решти ярусів у
// `publishConfig.exports` не входять, щоб не обіцяти неіснуючого API).
export default defineConfig({
  entry: {
    "model/index": "src/model/index.ts",
    "compiler/index": "src/compiler/index.ts",
    "schema/index": "src/schema/index.ts",
    "server/index": "src/server/index.ts",
    "server/signals/index": "src/server/signals/index.ts",
    "data/index": "src/data/index.ts",
    "data/react/index": "src/data/react/index.ts",
    "data/centrifugo/index": "src/data/centrifugo/index.ts",
    "ui/index": "src/ui/index.ts",
    "ui/model/index": "src/ui/model/index.ts",
    "shell/index": "src/shell/index.ts",
    "shell/mcp/index": "src/shell/mcp/index.ts",
    "shell/agent-oauth/index": "src/shell/agent-oauth/index.ts",
    // Не ярус: правила лінту для коду застосунку (спека інтерфейсу §5.12)
    "eslint/index": "src/eslint/index.ts",
  },
  format: "esm",
  platform: "node",
  target: "esnext",
  // `.js`/`.d.ts` за `"type": "module"`, а не `.mjs`: субшляхи `publishConfig`
  // пишуться один раз і не залежать від дефолту платформи
  fixedExtension: false,
  // Типи — dts-плагіном по файлу на entry, не `tsc`: `tsc` лишає відносні
  // імпорти без розширень, і споживач із `nodenext` типів не резолвить
  dts: true,
  outDir: "dist",
  // Стилі T5 їдуть як є (ADR-0196). Обидва файли в одній теці, щоб
  // `@import "./theme.css"` резолвився і в `src`, і в `dist`
  copy: [
    { from: "src/ui/styles/*.css", to: "dist/ui" },
    // DDL сервера авторизації агентів: `db-setup` host-а читає файл звичайним
    // `node`, тож це файл входу, а не константа TS
    { from: "src/shell/agent-oauth/*.sql", to: "dist/shell/agent-oauth" },
  ],
  outputOptions: {
    codeSplitting: {
      // Спільний чанк двох входів `simetra/data` і `simetra/data/react` — лише
      // спільний стан-одинак: `WeakMap` хендлів рантайму, лічильник id
      // мутацій і `WeakMap` джерел стану мутацій (`mutation-status.ts`: пише
      // журнал, читає `useMutation`; його тягне `closed-mutation.ts`). Явна
      // група дає чанку стале ім'я `handle`; решта модулів ярусу в спільний
      // чанк не йде (тест пакування).
      groups: [
        {
          name: "handle",
          test: /[\\/]src[\\/]data[\\/](?:runtime[\\/]handle|store[\\/]closed-mutation)\.ts$/,
        },
        // Клеймо гранту каналів — приватний `WeakSet`, спільний для входів
        // `simetra/server` (його дає `authorizeChannels`) і
        // `simetra/server/signals` (його перевіряє порт токенів): копія на
        // вхід відхилила б справжній грант як підробку.
        {
          name: "channel-grant",
          test: /[\\/]src[\\/]server[\\/]signals[\\/]grant\.ts$/,
        },
        // Важкі модулі входу `simetra/shell/agent-oauth`: вхід бере їх лише
        // динамічним `import()`, тож `oidc-provider` і `srvx` не вантажаться
        // з самим входом. Без групи чанк ліг би в корінь `dist`; із
        // залежностями групи туди пішли б і `paths`, і легкий вхід статично
        // тягнув би `oidc-provider`. Тому модуль, що збігається з `test`,
        // входу статично імпортувати не можна
        {
          name: "shell/agent-oauth/core",
          test: /[\\/]src[\\/]shell[\\/]agent-oauth[\\/](?:core|provider|store|interaction|verify-token|safe-fetch|keys)\.ts$/,
          includeDependenciesRecursively: false,
        },
      ],
    },
  },
  deps: {
    // `react` і `@tanstack/react-virtual` — необов'язкові peer-залежності (T4 / T5): tsdown не вбудовує
    // peer (`getProductionDeps` її враховує), тож клієнтський host тримає
    // одну копію бібліотеки зі станом на рівні модуля
    // Ярус імпортує інший ярус лише через `simetra/<ярус>`; вбудований, він
    // дав би споживачу другу копію яруса (реєстр видів, схеми Zod)
    neverBundle: [/^simetra(\/|$)/],
  },
})
