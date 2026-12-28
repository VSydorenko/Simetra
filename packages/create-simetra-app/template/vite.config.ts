import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { nitro } from "nitro/vite"
import {
  defaultClientConditions,
  defaultServerConditions,
  defineConfig,
  type Plugin,
} from "vite"

// Умова підшляху `#mail` (package.json `imports`): файловий транспорт пошти
// e2e. Вмикає її лише режим Vite `e2e` (`build:e2e`), а не змінна оточення:
// успадкована змінна потрапила б і у звичайний `build`.
const E2E_CONDITION = "simetra-e2e"

/**
 * Збірка e2e = production + рівно `simetra-e2e` у КОЖНОМУ середовищі Vite:
 * граф плагіна Nitro (`startup-plugin` → `start-checks`) збирається в
 * середовищі `nitro`, а не `ssr`, тож перелік середовищ розійшовся б із
 * Start/Nitro. `enforce: "post"` — щоб бачити умови, які Nitro вже поставив:
 * масиви `mergeConfig` дописує. Типові умови Vite підставляються лише там, де
 * явних немає: часткове `["simetra-e2e"]` замінило б їх (`mergeWithDefaults`).
 */
function e2eConditions(): Plugin {
  return {
    name: "simetra-e2e-conditions",
    enforce: "post",
    configEnvironment(name, config, env) {
      if (config.resolve?.conditions !== undefined)
        return { resolve: { conditions: [E2E_CONDITION] } }
      // Той самий вибір типових, що `resolveEnvironmentOptions` Vite
      const consumer =
        config.consumer ?? (name === "client" ? "client" : "server")
      const defaults =
        consumer === "client" || env.isSsrTargetWebworker === true
          ? defaultClientConditions
          : defaultServerConditions.filter((c) => c !== "browser")
      return { resolve: { conditions: [...defaults, E2E_CONDITION] } }
    },
  }
}

// Обхід TanStack Start #8139 — нижня межа Rolldown в `pnpm-workspace.yaml`;
// `dedupe` — для пакета під `link:` (звіт П0 (а)): стан на рівні модуля мусить
// мати один фізичний екземпляр.
export default defineConfig(({ mode }) => ({
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "@tanstack/react-router",
      "@tanstack/react-start",
      "zod",
    ],
  },
  plugins: [
    // Типово захист судить лише імпорти з `src/` і файли `*.server.*`: код форми
    // лежить у `metadata/`, а поруч з ним — серверний модуль того самого об'єкта
    tanstackStart({
      importProtection: {
        include: ["src/**", "metadata/**", "generated/**"],
        client: { files: ["**/*.server.*", "**/*.module.ts"] },
      },
    }),
    nitro({
      preset: "node-server",
      // Перевірка оточення на старті сервера (src/server/startup-plugin.ts)
      plugins: [
        fileURLToPath(
          new URL("./src/server/startup-plugin.ts", import.meta.url)
        ),
      ],
      // `useRequest()` в `defer` (runtime.ts) працює лише з асинхронним контекстом
      experimental: { asyncContext: true },
    }),
    viteReact(),
    ...(mode === "e2e" ? [e2eConditions()] : []),
  ],
}))
