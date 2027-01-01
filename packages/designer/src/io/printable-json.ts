/**
 * `JSON.stringify` без жодного сирого керівного символу: він екранує лише
 * U+0000–U+001F, а DEL, C1 (U+009B починає керівну послідовність), роздільники
 * рядків і знаки напрямку тексту лишає як є.
 */
export function printableJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  )
}
