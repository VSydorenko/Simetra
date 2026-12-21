// `pnpm files:bind`: перша прив'язка бакета S3 до цієї бази — команда CLI
// `simetra files-bind` (`bindFileStore`): маркер пишеться лише в цілком
// порожній бакет. Без неї завантаження дають `no-binding`. Повтор безпечний:
// той самий маркер — нічого не змінює. Команда працює роллю рантайму, як сервер.
import { RUNTIME_CATALOG, runSimetraStreamed } from "./db-setup-steps.mjs"

process.exitCode = await runSimetraStreamed(
  ["files-bind", RUNTIME_CATALOG],
  process.env.SIMETRA_RUNTIME_DATABASE_URL ?? ""
)
