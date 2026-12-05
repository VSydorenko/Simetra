import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { nitro } from "nitro/vite"
import {
  defaultClientConditions,
  defaultServerConditions,
  defineConfig,
} from "vite"

// Умова підшляху `#mail` (package.json `imports`): файловий транспорт пошти
// e2e. Вмикає її лише режим Vite `e2e` (`build:e2e`), а не змінна оточення:
// успадкована змінна потрапила б і у звичайний `build`. Сервер бере умови
// свого середовища (`environments.ssr`), верхній `resolve.conditions` до нього
// не доходить — тому обидва місця.
const E2E_CONDITION = "simetra-e2e"

// Обхід TanStack Start #8139 — нижня межа Rolldown в `pnpm-workspace.yaml`;
// `dedupe` — для пакета під `link:` (звіт П0 (а)): стан на рівні модуля мусить
// мати один фізичний екземпляр.
export default defineConfig(({ mode }) => {
  const e2e = mode === "e2e"
  return {
    resolve: {
      dedupe: [
        "react",
        "react-dom",
        "@tanstack/react-router",
        "@tanstack/react-start",
        "zod",
      ],
      ...(e2e
        ? { conditions: [...defaultClientConditions, E2E_CONDITION] }
        : {}),
    },
    ...(e2e
      ? {
          environments: {
            ssr: {
              resolve: {
                conditions: [...defaultServerConditions, E2E_CONDITION],
              },
            },
          },
        }
      : {}),
    plugins: [
      tanstackStart(),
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
    ],
  }
})
