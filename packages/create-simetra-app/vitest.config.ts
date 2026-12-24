import { resolve } from "node:path"
import { defineConfig } from "vitest/config"

const TEMPLATE = resolve(import.meta.dirname, "template")

// Unit-тести скриптів пакета (`scripts/**`): без стека й без збірки шаблону.
// Проєкт `unit` — рівень `run-tests unit` профілю kit. Гейт збірки — окремий
// конфіг `vitest.build.config.ts`.
//
// Проєкт `db` — DB-тести шаблону в монорепо (Р-974-3): ті самі файли, що
// проєкт `db` самого шаблону, але під сторожем пулу. Порядок globalSetup —
// сторож, міст, зв'язка шаблону; teardown іде навпаки, тож бази шаблону
// зникають до звірки стека сторожем. Власний проєкт `db` шаблону лишається
// для споживача, монорепо його не запускає.
export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["scripts/**/*.test.ts"] } },
      {
        test: {
          name: "db",
          root: TEMPLATE,
          globals: true,
          include: [
            "test/**/*.db.test.ts",
            "src/**/*.db.test.ts",
            // Тести пакета над шаблоном: поза його текою, бо її копіює споживач
            "../test/**/*.db.test.ts",
          ],
          exclude: ["**/node_modules/**"],
          globalSetup: [
            resolve(
              import.meta.dirname,
              "../simetra/test/db/stack-guard.postgres.ts"
            ),
            resolve(import.meta.dirname, "scripts/template-db-env.ts"),
            resolve(TEMPLATE, "test/global-setup.ts"),
          ],
          fileParallelism: false,
        },
      },
    ],
  },
})
