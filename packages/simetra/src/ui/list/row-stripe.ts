/**
 * Whether the first row of a window is striped (1) or not (0): a row keeps the
 * stripe it had, whatever has come or gone above it. Windows with no row in
 * common start from 0.
 */
// Порядкового номера запису ядро не має: вікно знає лише завантажене, і
// дочитане чи обрізане згори зсунуло б парність за місцем.
export function stripeBase(
  before: readonly { readonly key: string }[],
  now: readonly { readonly key: string }[],
  base: number
): number {
  if (before === now) return base
  const places = new Map(before.map(({ key }, at) => [key, at]))
  const at = now.findIndex(({ key }) => places.has(key))
  return at === -1 ? 0 : (base + places.get(now[at]!.key)! - at) & 1
}
