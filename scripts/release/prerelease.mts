/**
 * Версія пререлізу з `main`: `<база>-next.<N>`. База — наступна мінорна після
 * стабільної версії маніфеста (чи ядро самого пререліз-маніфеста), якщо не
 * задана явно. N — на одиницю більший за найбільший `next.N` бази серед
 * опублікованих версій, тож повтор після падіння не бере зайнятий номер.
 */
const STABLE = /^(\d+)\.(\d+)\.(\d+)$/
const CORE = /^(\d+\.\d+\.\d+)(?:-.+)?$/

/** База пререліз-версії: явна чи наступна мінорна від версії маніфеста. */
export function prereleaseBase(manifestVersion: string, explicit?: string) {
  if (explicit !== undefined && explicit !== "") {
    if (!STABLE.test(explicit)) {
      throw new Error(`base must be X.Y.Z, got ${explicit}`)
    }
    return explicit
  }
  const stable = STABLE.exec(manifestVersion)
  if (stable !== null) return `${stable[1]}.${Number(stable[2]) + 1}.0`
  const core = CORE.exec(manifestVersion)
  if (core === null) throw new Error(`unsupported version ${manifestVersion}`)
  return core[1]!
}

/** Наступна версія `<base>-next.<N>` над усіма опублікованими версіями пакетів. */
export function nextPrerelease(
  base: string,
  published: readonly string[]
): string {
  const prefix = `${base}-next.`
  let max = 0
  for (const version of published) {
    if (!version.startsWith(prefix)) continue
    const tail = version.slice(prefix.length)
    if (/^[1-9]\d*$/.test(tail)) max = Math.max(max, Number(tail))
  }
  return `${prefix}${max + 1}`
}

const PACKAGE_DIRS = ["packages/simetra/", "packages/designer/"]
// Не потрапляють у пакет: тести (поряд із кодом чи в `test/`), документи
const NOT_SHIPPED = [
  /(^|\/)__tests__\//,
  /(^|\/)test\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.(spec|bench)\.[cm]?[jt]sx?$/,
  /\.md$/,
]

/**
 * Чи змінює один із шляхів диффу вміст пакета `simetra` чи `@simetrajs/designer`:
 * їхні файли, що йдуть у tarball, без тестів і документів. Зміна лише
 * документації чи інших пакетів нової версії не потребує.
 */
export function changesPackage(path: string): boolean {
  return (
    PACKAGE_DIRS.some((dir) => path.startsWith(dir)) &&
    !NOT_SHIPPED.some((pattern) => pattern.test(path))
  )
}

export type PrereleaseDecision =
  { publish: true; reason: string } | { publish: false; reason: string }

/**
 * Рішення про автоматичний пререліз з `main`. `lastHead` — `gitHead` версії
 * під `next` (порожній, коли такого коміту невідомо); `changed` — шляхи
 * `git diff` від нього до HEAD, `undefined`, коли коміт відсутній у репо.
 * `releasePending` — у HEAD стабільна версія, якої ще немає в реєстрі: її
 * публікує стабільний шлях, пререліз над нею вийшов би зайвим.
 */
export function decidePrerelease(o: {
  releasePending: boolean
  lastHead: string | undefined
  changed: readonly string[] | undefined
}): PrereleaseDecision {
  if (o.releasePending)
    return { publish: false, reason: "a stable release is pending in HEAD" }
  if (o.lastHead === undefined || o.lastHead === "")
    return { publish: true, reason: "the last next version has no gitHead" }
  if (o.changed === undefined)
    return {
      publish: true,
      reason: `gitHead ${o.lastHead} of the last next is not in the history`,
    }
  const hit = o.changed.find(changesPackage)
  return hit === undefined
    ? { publish: false, reason: `no package file changed since ${o.lastHead}` }
    : { publish: true, reason: `${hit} changed since ${o.lastHead}` }
}
