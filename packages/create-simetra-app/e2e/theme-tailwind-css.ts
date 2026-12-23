// Мінімальна збірка застосунку з Tailwind 4 і стилями платформи (ADR-0196):
// компілятор Tailwind у процесі Node, без Vite й без застосунку.
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { compile } from "tailwindcss"

/** Перший рядок стилів застосунку з Tailwind. */
export const LAYERS = "@layer theme, base, simetra, components, utilities;"

export const TAILWIND = [
  '@import "tailwindcss/theme.css" layer(theme);',
  '@import "tailwindcss/preflight.css" layer(base);',
  '@import "tailwindcss/utilities.css" layer(utilities);',
  // Так компоненти shadcn називають кольори своїми утилітами
  "@theme inline {",
  "  --color-primary: var(--primary);",
  "  --color-primary-foreground: var(--primary-foreground);",
  "  --color-accent: var(--accent);",
  "}",
].join("\n")

export const PLATFORM = '@import "simetra/ui/styles.css";'

/** Класи, які вживає розмітка тесту: сканера файлів тут немає. */
const CANDIDATES = [
  "h-10",
  "bg-primary",
  "text-primary-foreground",
  "bg-accent",
]

export async function compileCss(...entry: string[]): Promise<string> {
  const require = createRequire(import.meta.url)
  const compiler = await compile(entry.join("\n"), {
    base: import.meta.dirname,
    loadStylesheet: async (id, base) => {
      const path = id.startsWith(".") ? resolve(base, id) : require.resolve(id)
      return {
        path,
        base: dirname(path),
        content: await readFile(path, "utf8"),
      }
    },
  })
  return compiler.build(CANDIDATES)
}
