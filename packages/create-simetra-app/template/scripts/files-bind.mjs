// `pnpm files:bind`: перша прив'язка бакета S3 до цієї бази — команда CLI
// `simetra files-bind` (`bindFileStore`): маркер пишеться лише в цілком
// порожній бакет. Без неї завантаження дають `no-binding`. Повтор безпечний:
// той самий маркер — нічого не змінює. Команда працює роллю рантайму, як сервер.
import { RUNTIME_CATALOG } from "./db-setup-steps.mjs"
import { runSimetra } from "./run-process.mjs"

process.exitCode = await runSimetra(
  ["files-bind", RUNTIME_CATALOG],
  process.env.SIMETRA_RUNTIME_DATABASE_URL ?? "",
  { output: "inherit" }
)
