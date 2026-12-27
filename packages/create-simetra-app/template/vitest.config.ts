import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          // Лише unit без бази й збірки: його бере кореневий `pnpm test`
          name: "unit",
          include: [
            "test/**/*.test.ts",
            "src/**/*.test.ts",
            // Тест коду об'єкта лежить поруч із ним: зникає разом з об'єктом
            "metadata/**/*.test.ts",
          ],
          exclude: ["**/node_modules/**", "**/*.db.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: ["test/**/*.db.test.ts", "src/**/*.db.test.ts"],
          exclude: ["**/node_modules/**"],
          // Зв'язка шаблону з базою розробника (`.env.dev`); у монорепо ці
          // файли запускає проєкт `db` пакета create-simetra-app під сторожем пулу
          globalSetup: ["./test/global-setup.ts"],
          fileParallelism: false,
        },
      },
    ],
  },
})
