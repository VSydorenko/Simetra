import { defineConfig } from "vitest/config"

// Unit-тести скриптів пакета (`scripts/**`): без стека й без збірки шаблону.
// Проєкт `unit` — рівень `run-tests unit` профілю kit. Гейт збірки — окремий
// конфіг `vitest.build.config.ts`.
export default defineConfig({
  test: {
    projects: [{ test: { name: "unit", include: ["scripts/**/*.test.ts"] } }],
  },
})
