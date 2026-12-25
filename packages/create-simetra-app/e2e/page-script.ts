// Сценарій однієї сторінки з компонентами `simetra/ui`: для того, чого немає
// жоден маршрут шаблону, а демо ради тесту не росте.
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { TEMPLATE } from "../scripts/lib/app-database.mts"

interface Vite {
  build(config: object): Promise<unknown>
}

/**
 * Вихідний код як віртуальний модуль, який бандлить `vite` шаблону з його ж
 * `react`; наслідок — текст для `page.addScriptTag`.
 */
export async function pageScript(source: string): Promise<string> {
  const require = createRequire(join(TEMPLATE, "package.json"))
  const home = (name: string) =>
    dirname(require.resolve(`${name}/package.json`))
  const vite = (await import(
    pathToFileURL(join(home("vite"), "dist/node/index.js")).href
  )) as Vite
  const entry = "virtual:page-script"
  const built = (await vite.build({
    configFile: false,
    root: TEMPLATE,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    resolve: {
      alias: { react: home("react"), "react-dom": home("react-dom") },
    },
    plugins: [
      {
        name: "page-script",
        // `lib.entry` Vite розв'язує як шлях від `root`
        resolveId: (id: string) =>
          id.endsWith(entry) ? `\0${entry}` : undefined,
        load: (id: string) => (id === `\0${entry}` ? source : undefined),
      },
    ],
    build: {
      write: false,
      lib: { entry, formats: ["iife"], name: "PageScript" },
    },
  })) as Array<{ output: Array<{ type: string; code?: string }> }>
  const chunk = built[0]?.output.find((item) => item.type === "chunk")
  if (chunk?.code === undefined) throw new Error("the entry built no script")
  return chunk.code
}
