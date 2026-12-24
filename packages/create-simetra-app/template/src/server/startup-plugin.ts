import { appOrigin, authSecret, fileLimits, signalsConfig } from "./config"
import { journal } from "./journal"
import { assertAuthStartable } from "./start-checks"
import { fileStorageConfig } from "simetra/server"
import { agentOauthKeys } from "simetra/shell/agent-oauth"
import { signingKeyProblem } from "simetra/server/signals"

// Відмова старту (`docs/architecture/host-template.md` «Будова»). У
// production Nitro не імпортує SSR-entry при запуску:
// сервіс вантажиться лінивим `import()` на першому запиті, тож перевірка в
// `src/server.ts` сама процес не зупинить. Плагін Nitro виконується в
// `useNitroApp()` на завантаженні `node-server`: синхронний виняток тут —
// необроблена помилка імпорту entry, процес виходить з ненульовим кодом і не
// слухає порт. Плагін має бути синхронним: Nitro не чекає проміс плагіна, а
// відхилення проміса процес не зупиняє.
export default function startupPlugin(): void {
  // Журнал процесу створюється тут, поза областю виклику: недійсний рівень —
  // відмова старту, а `journal.full-mode` видається на старті, не з першою подією
  const log = journal()
  appOrigin()
  authSecret()
  agentOauthKeys(process.env)
  assertAuthStartable()
  // Файли — опційні: часткова множина змінних S3 чи хибний ліміт зупиняють старт
  fileStorageConfig(process.env)
  fileLimits()
  const signals = signalsConfig()
  if (signals === undefined) return
  // Штатна фаза ротації — не помилка конфігу, а попередження
  // (`docs/architecture/realtime.md` «Токени»)
  const problem = signingKeyProblem(signals.keys)
  if (problem !== undefined) {
    // Перелічення без значень; що маршрути токенів відповідають 503, оператор
    // бачить з розділу журналу host-template (Р-Ж4-6)
    log.host("host.signals-key", "warn", { attributes: { problem } })
  }
}
