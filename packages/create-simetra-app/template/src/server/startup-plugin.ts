import { signalsConfig } from "./config"
import { journal } from "./journal"
import { assertStartable } from "./start-checks"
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
  assertStartable()
  const signals = signalsConfig()
  if (signals === undefined) return
  // Штатна фаза ротації — не помилка конфігу, а попередження
  // (`docs/architecture/realtime.md` «Токени»). Видає його лише плагін:
  // `src/server.ts` кличе ті самі перевірки, і воно йшло б двічі
  const problem = signingKeyProblem(signals.keys)
  if (problem !== undefined) {
    // Перелічення без значень; що маршрути токенів відповідають 503, оператор
    // бачить з розділу журналу host-template (Р-Ж4-6)
    journal().host("host.signals-key", "warn", { attributes: { problem } })
  }
}
