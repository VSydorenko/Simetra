import {
  defineCommand,
  runCommand,
  runMain,
  showUsage,
  type ArgsDef,
  type CommandDef,
} from "citty"
// Версію вбудовує збірка: у пакеті `dist/main.js` не читає маніфест з диска
import pkg from "../package.json" with { type: "json" }
import { withoutRepeatedFlags } from "./cli/repeated-flags"
import { TOOL_NAMES } from "./tools/types"

// Ліниво: `--help` не повинен вантажити компілятор і SDK MCP.
const commands: Record<string, () => Promise<unknown>> = {
  ...Object.fromEntries(
    TOOL_NAMES.map((name) => [
      name,
      () => import("./cli/command").then((m) => m.commandByName(name)),
    ])
  ),
  mcp: () => import("./commands/mcp").then((m) => m.default),
  init: () => import("./commands/init").then((m) => m.default),
  "dev-check": () => import("./commands/dev-check").then((m) => m.default),
  "accounts-import": () =>
    import("./commands/accounts-import").then((m) => m.default),
  "files-bind": () =>
    import("./commands/files").then((m) => m.filesBindCommand),
  "files-reconcile": () =>
    import("./commands/files").then((m) => m.filesReconcileCommand),
}

const main = defineCommand({
  meta: {
    name: "simetra",
    version: pkg.version,
    description: "Simetra metadata tooling",
  },
  // Одне місце для всіх команд: нова команда дістає правило сама
  subCommands: Object.fromEntries(
    Object.entries(commands).map(([name, load]) => [
      name,
      () =>
        load().then((command) =>
          withoutRepeatedFlags(command as CommandDef<ArgsDef>)
        ),
    ])
  ),
})

const rawArgs = process.argv.slice(2)

if (rawArgs.some((a) => a === "--help" || a === "-h" || a === "--version")) {
  // Довідка й версія — штатний шлях citty (вихід 0).
  void runMain(main)
} else {
  // `runMain` завершує будь-яку помилку кодом 1, а помилки
  // використання й введення-виведення — код 2 (1 — лише діагностика,
  // docs/architecture/designer.md).
  try {
    await runCommand(main, { rawArgs })
  } catch (error) {
    // CLIError citty не експортує — розпізнаємо за іменем.
    if (error instanceof Error && error.name === "CLIError") {
      await showUsage(main)
      console.error(error.message)
    } else {
      console.error(error)
    }
    process.exitCode = 2
  }
}
