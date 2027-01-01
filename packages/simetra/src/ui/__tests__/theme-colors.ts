/*
 * Колір токена теми числом. Рахує лише те, з чого складено токени кольору:
 * `oklch()`, `light-dark()`, `var()` і `color-mix(in oklab, …)`; інше — помилка,
 * а не тихий пропуск.
 */

/** Oklab and the opacity. */
type Color = readonly [l: number, a: number, b: number, alpha: number]

/** Аргументи функції за комами свого рівня. */
function parts(text: string): string[] {
  const found = [""]
  let depth = 0
  for (const sign of text) {
    if (sign === "(") depth++
    if (sign === ")") depth--
    if (sign === "," && depth === 0) found.push("")
    else found[found.length - 1] += sign
  }
  return found.map((one) => one.trim())
}

const call = (text: string, name: string): string | undefined =>
  text.startsWith(`${name}(`) && text.endsWith(")")
    ? text.slice(name.length + 1, -1).trim()
    : undefined

/** Reads the colors of a theme; `value` is a token or any expression of them. */
export function themeColors(
  css: string,
  scheme: "light" | "dark"
): (value: string) => Color {
  // Перше оголошення — у `:root`; решта міняє його для теми чи аркуша.
  const token = (name: string) =>
    new RegExp(`(?<=[{;]\\s*)${name}:\\s*([^;]+);`).exec(css)?.[1]
  const colorOf = (raw: string): Color => {
    const value = raw.replace(/\s+/g, " ").trim()
    if (value === "transparent") return [0, 0, 0, 0]
    const name = call(value, "var")
    if (name !== undefined) {
      const found = token(name)
      if (found === undefined) throw new Error(`the theme has no ${name}`)
      return colorOf(found)
    }
    const pair = call(value, "light-dark")
    if (pair !== undefined)
      return colorOf(parts(pair)[scheme === "light" ? 0 : 1]!)
    const oklch = call(value, "oklch")
    if (oklch !== undefined) {
      const [l, c, h, , alpha] = oklch.split(" ")
      const angle = (Number(h) * Math.PI) / 180
      return [
        Number.parseFloat(l!) / 100,
        Number(c) * Math.cos(angle),
        Number(c) * Math.sin(angle),
        alpha === undefined ? 1 : Number(alpha),
      ]
    }
    const mix = call(value, "color-mix")
    if (mix?.startsWith("in oklab,") === true) {
      const [, first, second] = parts(mix)
      const share = /^(.*) ([\d.]+)%$/.exec(first!)
      if (share === null) throw new Error(`a mix without a share: ${value}`)
      const p = Number(share[2]) / 100
      const [x, y] = [colorOf(share[1]!), colorOf(second!)]
      const alpha = x[3] * p + y[3] * (1 - p)
      const at = (i: 0 | 1 | 2) =>
        alpha === 0 ? 0 : (x[i] * x[3] * p + y[i] * y[3] * (1 - p)) / alpha
      return [at(0), at(1), at(2), alpha]
    }
    throw new Error(`not a color of the theme: ${value}`)
  }
  return colorOf
}

/** Відносна яскравість WCAG. */
function luminance([l, a, b]: Color): number {
  const cone = (x: number, y: number) => (l + x * a + y * b) ** 3
  const [p, q, r] = [
    cone(0.3963377774, 0.2158037573),
    cone(-0.1055613458, -0.0638541728),
    cone(-0.0894841775, -1.291485548),
  ]
  const light = (x: number, y: number, z: number) =>
    Math.min(1, Math.max(0, x * p + y * q + z * r))
  return (
    0.2126 * light(4.0767416621, -3.3077115913, 0.2309699292) +
    0.7152 * light(-1.2684380046, 2.6097574011, -0.3413193965) +
    0.0722 * light(-0.0041960863, -0.7034186147, 1.707614701)
  )
}

/** The contrast of two opaque colors by WCAG. */
export function contrast(one: Color, other: Color): number {
  const [x, y] = [luminance(one) + 0.05, luminance(other) + 0.05]
  return Math.max(x, y) / Math.min(x, y)
}
