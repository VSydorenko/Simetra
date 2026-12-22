// Правила форми CSS ярусу T5 (ADR-0196): компонент бере колір, радіус, розмір і
// тривалість лише з токена, а селектор правила починається з нашого класу або
// `:root`. Літерали й медіазапити теми має тільки `theme.css`, тож там діє лише
// селектор.
//
// Межа механізму: перевіряється текст оголошень. Значення власної змінної й
// запасне значення `var()` парсер віддає нерозібраним рядком, тому там
// дозволено лише інші `var()`, а не розбір літералів.

import css from "@eslint/css"

/** Префікс класів платформи. */
const CLASS_PREFIX = "simetra-"

const COLOR_NAMES = [
  "aliceblue antiquewhite aqua aquamarine azure beige bisque black",
  "blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse",
  "chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan",
  "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta",
  "darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen",
  "darkslateblue darkslategray darkslategrey darkturquoise darkviolet",
  "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite",
  "forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green",
  "greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender",
  "lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan",
  "lightgoldenrodyellow lightgray lightgreen lightgrey lightpink",
  "lightsalmon lightseagreen lightskyblue lightslategray lightslategrey",
  "lightsteelblue lightyellow lime limegreen linen magenta maroon",
  "mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen",
  "mediumslateblue mediumspringgreen mediumturquoise mediumvioletred",
  "midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive",
  "olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise",
  "palevioletred papayawhip peachpuff peru pink plum powderblue purple",
  "rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown",
  "seagreen seashell sienna silver skyblue slateblue slategray slategrey",
  "snow springgreen steelblue tan teal thistle tomato turquoise violet",
  "wheat white whitesmoke yellow yellowgreen",
]
  .join(" ")
  .split(" ")

const RULE =
  "Rule (ADR-0196): component CSS takes colour, radius, size and duration only from a token of theme.css."
const literal = (code, what, fix) =>
  `${code}: ${what}. ${RULE} Fix: ${fix}; a missing token is declared in src/ui/styles/theme.css.`

const selectorBan = (selector) => ({
  selector,
  message: `t5.css-selector: a selector does not start with a platform class. Rule (ADR-0196): every selector starts with a .${CLASS_PREFIX}* class or :root, :root carries only attributes and pseudo-classes, and & or a leading combinator stands only inside a rule of a platform class — the package ships no global reset and no bare data-* selector. Fix: put a .${CLASS_PREFIX}* class first, e.g. .${CLASS_PREFIX}row[data-state].`,
})

const SELECTOR = "Rule > SelectorList > Selector"

// Вузол комбінатора-пробілу не має позиції, тож відмова стає на `Selector`,
// а не на сам комбінатор: інакше ESLint падає
const SELECTOR_BANS = [
  // Кроки `@keyframes` (`from`, `50%`) — не селектори елементів
  `${SELECTOR} > :first-child:not(ClassSelector[name=/^${CLASS_PREFIX}/], PseudoClassSelector[name="root"], NestingSelector, Combinator, Atrule[name=/keyframes$/] *)`,
  // `&` і провідний комбінатор поза вкладеним правилом
  `${SELECTOR} > :first-child:matches(NestingSelector, Combinator):not(Rule ${SELECTOR} > *)`,
  // `:root button` — те саме глобальне скидання, лише довше написане
  `${SELECTOR}:has(> PseudoClassSelector[name="root"]):has(> :not(PseudoClassSelector, AttributeSelector))`,
  // Воно ж вкладенням: `:root { & button {} }`
  `Rule:has(PseudoClassSelector[name="root"]) ${SELECTOR} > :first-child:matches(NestingSelector, Combinator)`,
].map(selectorBan)

const LITERAL_BANS = [
  {
    selector: "Declaration Hash",
    message: literal(
      "t5.css-color-hex",
      "a hex colour literal",
      "use var(--color-…)"
    ),
  },
  {
    selector: `Declaration Identifier[name=/^(${COLOR_NAMES.join("|")})$/i]`,
    message: literal(
      "t5.css-color-name",
      "a named colour",
      "use var(--color-…)"
    ),
  },
  {
    selector:
      "Declaration Function[name=/^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|contrast-color|device-cmyk|light-dark)$/i]",
    message: literal(
      "t5.css-color-function",
      "a colour function",
      "use var(--color-…)"
    ),
  },
  {
    // Відсотки й одиниці вікна для висоти — не розмір контрола
    selector:
      "Declaration[property=/^(font|font-size|(min-|max-)?(height|block-size))$/i] Dimension[unit=/^(px|r?em|pt|pc|cm|mm|in|q|r?ex|r?ch|r?lh)$/i]",
    message: literal(
      "t5.css-size",
      "a literal font size or height",
      "use var(--text-…) or var(--spacing-…)"
    ),
  },
  {
    // Відсоток і одиниці вікна чи контейнера для кегля — теж власна шкала
    selector:
      "Declaration[property=/^(font|font-size)$/i] :matches(Percentage, Dimension[unit=/^([sld]?v|cq)(w|h|i|b|min|max)$/i])",
    message: literal(
      "t5.css-size",
      "a relative font size",
      "use var(--text-…)"
    ),
  },
  {
    selector:
      "Declaration[property=/^(font|font-size)$/i] Identifier[name=/^((xx?-)?(small|large)|xxx-large|medium|smaller|larger)$/i]",
    message: literal("t5.css-size", "a font size keyword", "use var(--text-…)"),
  },
  {
    selector:
      "Declaration[property=/radius$/i] :matches(Dimension, Percentage)",
    message: literal(
      "t5.css-radius",
      "a literal radius",
      "use var(--radius-…)"
    ),
  },
  {
    selector: "Declaration Dimension[unit=/^m?s$/i]",
    message: literal(
      "t5.css-duration",
      "a literal duration",
      "use var(--duration…) or var(--delay-…)"
    ),
  },
  {
    selector: "Feature[name=/^prefers-color-scheme$/i]",
    message:
      "t5.css-theme-media: a theme media query in component CSS. Rule (ADR-0196): light and dark differ only in theme.css, the component reads tokens. Fix: remove the query and use var(--color-…); a value that differs between themes is a light-dark() token in src/ui/styles/theme.css.",
  },
  {
    selector: String.raw`Declaration Function[name="var"] > Raw:not([value=/^(\s|,|\)|var\(\s*--[\w-]+)*$/])`,
    message: literal(
      "t5.css-var-fallback",
      "a literal in the fallback of var()",
      "drop the fallback (theme.css declares every token) or fall back to another var()"
    ),
  },
  {
    selector: String.raw`Declaration[property=/^--/] > Raw:not([value=/^(\s|,|\)|var\(\s*--[\w-]+)*$/])`,
    message: literal(
      "t5.css-local-value",
      "a literal in a custom property of a component",
      "set the property to var(--…) of a token"
    ),
  },
]

const cssConfig = (files, bans) => ({
  files,
  plugins: { css },
  language: "css/css",
  rules: { "no-restricted-syntax": ["error", ...bans] },
})

export const cssConfigs = [
  cssConfig(["src/**/*.css"], [...LITERAL_BANS, ...SELECTOR_BANS]),
  // Блок пізніший: опції правила flat config замінює цілком
  cssConfig(["src/ui/styles/theme.css"], SELECTOR_BANS),
]
