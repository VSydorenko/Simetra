/** Structural equality of two parsed JSON values. */
// Порядок ключів не важить (застосований каталог приходить із jsonb), порядок
// масивів важить, відсутній ключ дорівнює `undefined`.
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, i) => sameValue(item, right[i]))
    )
  }
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null
  ) {
    return false
  }
  const l = left as Record<string, unknown>
  const r = right as Record<string, unknown>
  const keys = new Set([...Object.keys(l), ...Object.keys(r)])
  // Лише власні ключі: `__proto__` з JSON інакше порівнявся б із прототипом
  // другого об'єкта, і `{"__proto__":{}}` дорівнювало б `{}`.
  const own = (from: Record<string, unknown>, key: string) =>
    Object.hasOwn(from, key) ? from[key] : undefined
  return [...keys].every((key) => sameValue(own(l, key), own(r, key)))
}
