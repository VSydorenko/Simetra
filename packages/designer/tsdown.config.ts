import { defineConfig } from "tsdown"

// Пакет — CLI плюс входи `./testing` і `./accounts`. Ліниві `import()` команд CLI лишаються
// окремими чанками, тож `--help` не вантажить компілятор і SDK MCP. `simetra` і решта
// `dependencies` зовнішні — споживач ставить їх поруч.
export default defineConfig({
  entry: {
    main: "src/main.ts",
    "testing/index": "src/testing/index.ts",
    "accounts/index": "src/accounts/index.ts",
  },
  format: "esm",
  platform: "node",
  target: "esnext",
  fixedExtension: false,
  // Типи потрібні лише входам `./testing` і `./accounts`: CLI не імпортують,
  // тож його `.d.ts` не генеруємо
  dts: { entry: ["src/testing/index.ts", "src/accounts/index.ts"] },
  outDir: "dist",
  // `publishConfig.bin` вказує на `dist/main.js`: без shebang npm-симлінк не запуститься
  banner: { js: "#!/usr/bin/env node" },
})
