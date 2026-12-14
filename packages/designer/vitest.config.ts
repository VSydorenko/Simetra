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
          // DB-тести потребують локального стеку — вони окремий проєкт `db`;
          // гейт пакування потребує свіжого `pnpm build:packages` — проєкт `packaging`
          exclude: [
            "**/node_modules/**",
            "**/dist/**",
            "**/*.db.test.ts",
            "**/*.pack.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: ["**/*.db.test.ts"],
          // Тести, прив'язані до Supabase, — окремий проєкт `db-supabase`
          exclude: [
            "**/node_modules/**",
            "**/dist/**",
            "**/*.supabase.db.test.ts",
          ],
          // Усі тести б'ють в одну базу стеку
          fileParallelism: false,
          // Файл, що пройшов аудит ізоляції, вмикає `describe.concurrent`.
          // Стеля — CPU одного процесу (pg-delta): за заміром 8 тестів разом
          // не швидші за 4, а більше одночасних тестів лише розтягує кожен
          // ближче до тайм-ауту
          maxConcurrency: 4,
          // Стеків postgres на машині кілька (ADR-0124): один прогін на стек,
          // сторож бере вільний, а стек після прогону такий самий, як до нього
          globalSetup: ["../simetra/test/db/stack-guard.postgres.ts"],
          // Тег прогону в іменах тіней двигуна й облік їхніх провізій
          setupFiles: ["./src/__tests__/support/db-setup.ts"],
          // Тінь двигуна — це створення й наповнення окремої бази: на раннері CI
          // це довше за типові 5 с, а перерваний за тайм-аутом тест лишає
          // тінь, яку облік провізій назве лише наприкінці файлу.
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          // Кейси, яким потрібен саме стек Supabase (схеми `auth`, `storage`,
          // `realtime`, ролі провайдера, пулер, пресет): лишаються на ньому, а
          // проєкт `db` іде на стек postgres. Налаштування — ті
          // самі, що в `db`, і з тих самих причин
          name: "db-supabase",
          include: ["**/*.supabase.db.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          fileParallelism: false,
          maxConcurrency: 4,
          globalSetup: ["../simetra/test/db/stack-guard.supabase.ts"],
          setupFiles: ["./src/__tests__/support/db-setup.ts"],
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          // Бенчмарк порогу злиття сигналів (`docs/architecture/realtime.md`
          // «Злиття»): стек postgres і його сторож, як у `db`, але поза
          // `test:db` і CI — результат є замірами машини
          name: "bench",
          include: ["test/bench/**/*.bench.db.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          fileParallelism: false,
          globalSetup: ["../simetra/test/db/stack-guard.postgres.ts"],
          setupFiles: ["./src/__tests__/support/db-setup.ts"],
          testTimeout: 30 * 60_000,
          hookTimeout: 30 * 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "packaging",
          include: ["test/packaging/**/*.pack.test.ts"],
          // Пакування й `npm install` у тимчасовий проєкт — I/O і мережа:
          // паралельні файли лише б'ються за диск
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
    ],
  },
})
