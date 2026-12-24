import { parseTopic } from "simetra/model"
import type { FakeSignalTransport } from "../testing/fake-signal-transport"

/**
 * Миті, коли канал прав чи користувача приєднався повторно без `recovered`:
 * кожна ставить вимогу знімка прав зі строком у `RIGHTS_JITTER_MS`, допущену й
 * на прихованій вкладці (`docs/architecture/client-data.md` «Кеш прав клієнта»,
 * «Свіжість»). Модель бере їх із подій фейкового транспорту, а не з вимоги в
 * `sync()`: інакше ядро виправдовувало б своє читання своєю ж вимогою.
 */
export function trackRightsAsks(
  transport: Pick<FakeSignalTransport, "onSubscribed">,
  now: () => number
): readonly number[] {
  const asks: number[] = []
  const joined = new Set<string>()
  transport.onSubscribed(({ channel, recovered }) => {
    const kind = parseTopic(channel)?.kind
    if (kind !== "rights" && kind !== "user") return
    if (joined.has(channel) && !recovered) asks.push(now())
    joined.add(channel)
  })
  return asks
}
