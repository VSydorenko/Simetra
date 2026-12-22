import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    globals: true,
    // `pnpm test` (turbo) запускає юніт-тести обох пакетів одночасно: з
    // типовою кількістю воркерів на пакет їх удвічі більше за ядра, і тест із
    // кількома компіляціями впирається в 5-секундний таймаут не через себе.
    // Половина ядер на пакет — без переплати, таймаут лишається типовим.
    maxWorkers: "50%",
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["**/*.test.ts"],
          // DB-тести потребують локального стеку — вони окремий проєкт `db`
          exclude: ["**/node_modules/**", "**/dist/**", "**/*.db.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          // DB-проєкт — стек профілю postgres
          name: "db",
          include: ["**/*.db.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          // Усі тести б'ють в одну базу стеку
          fileParallelism: false,
          // Стеків postgres на машині кілька (ADR-0124): один прогін на стек, сторож
          // бере вільний, а стек після прогону такий самий, як до нього
          globalSetup: ["./test/db/stack-guard.postgres.ts"],
          // Дрейф ролі між тестами файлу (спека профілю §10.3, запобіжник 3)
          setupFiles: ["./test/db/db-setup.ts"],
        },
      },
    ],
  },
})
