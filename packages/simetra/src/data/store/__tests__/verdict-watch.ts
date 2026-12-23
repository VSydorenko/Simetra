import type { Epochs } from "../epoch"
import type { Key } from "../types"
import type { StoreVerdict, Verdict, VerdictKind } from "../verdict"

/*
 * Спостерігач вердикту: яку відповідь `session.verdict` дав сховищу. Ядро
 * сесії назовні не дає, тож тест, якому потрібна причина, підміняє `../session`
 * (`vi.mock`) і реєструє тут вердикт кожної сесії. Модуль — лише з типами в
 * імпортах: його бере фабрика підміни.
 */

const verdicts = new WeakMap<Epochs, StoreVerdict>()

export function register(session: {
  readonly epochs: Epochs
  readonly verdict: StoreVerdict
}) {
  verdicts.set(session.epochs, session.verdict)
}

/**
 * Watches the answers about the key; the returned function gives the last one.
 * `undefined` — nobody asked, or the sessions of the test are not registered.
 */
export function watchVerdict(epochs: Epochs, kind: VerdictKind, key: Key) {
  let last: Verdict | undefined
  const verdict = verdicts.get(epochs)
  if (verdict !== undefined) {
    const { judge } = verdict
    Object.assign(verdict, {
      judge(...args: Parameters<StoreVerdict["judge"]>) {
        const answer = judge(...args)
        if (args[0] === kind && args[1].key === key) last = answer
        return answer
      },
    })
  }
  return () => last
}
