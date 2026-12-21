// `pnpm files:reconcile`: звірка бакета з базою — команда CLI `simetra
// files-reconcile` (`reconcileFiles`), єдина звірка, що видаляє осиротілі
// байти. Звіт (JSON) — у stdout, записи журналу звірки — у stderr. Таймера в
// процесі сервера немає: запуск — cron оператора. `refused` (звірка свідомо
// нічого не видалила) — ненульовий код. Команда працює роллю рантайму, як сервер.
import { RUNTIME_CATALOG, runSimetraStreamed } from "./db-setup-steps.mjs"

process.exitCode = await runSimetraStreamed(
  ["files-reconcile", RUNTIME_CATALOG],
  process.env.SIMETRA_RUNTIME_DATABASE_URL ?? ""
)
