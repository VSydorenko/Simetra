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
