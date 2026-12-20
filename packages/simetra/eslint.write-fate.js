import { IDENTITY_SELECTORS } from "./eslint.identity.js"
import { STANDARD_COLUMN_SELECTORS } from "./eslint.standard-columns.js"

/**
 * Поле `fate` помилки до `WriteFate` звужує лише `wireFate` T0 (кинуту
 * помилку — через `thrownFate`; `src/model/runtime/errors.ts`, спека журналу
 * «Сервер» §5.3): власна копія звуження в `src/server` уже раз пропустила
 * чуже значення, а хибне `not_applied` чи `retry` за ним дає дубль запису.
 * Зона — `src/server` і `src/shell` (MCP-вхід ставить долю помилок запису).
 * Правило судить форму коду, не ім'я функції: поле `fate` (будь-якої
 * форми) з `?? "unknown"` чи `|| "unknown"`, `.includes(….fate)`,
 * `case "not_applied":`, власний перелік доль у масиві чи будь-яке звертання
 * до `WRITE_FATES`.
 * Відоме обмеження: правило ловить ідіоми запасного значення, членства й
 * `switch`, а не кожне звуження потоком керування (як-от
 * `if (f === undefined) return "unknown"`); таке тримає рев'ю.
 * Тест — `test/write-fate-lint.test.ts`.
 */
const MESSAGE =
  "write-fate/own-narrowing: this code narrows the fate field of an error by itself. Rule: only wireFate of simetra/model turns a fate field into a WriteFate (a foreign value reads as unknown). Fix: call thrownFate(error) from simetra/model for a thrown error, or wireFate(value) for a value read from an answer (spec tech-journal server §5.3)."

// Селектори окремо від блоку: опції `no-restricted-syntax` flat config
// замінює цілком, тож блок нижче несе й селектори стандартних колонок та
// ідентичності.
export const WRITE_FATE_SELECTORS = [
  {
    // Ліва частина — поле `fate` у будь-якій формі: ім'я з деструктуризації,
    // `.fate`, `["fate"]`, `?.fate`, під `as`/`!`/`satisfies`. `:has` esquery
    // перевіряє й сам вузол, тож голе ім'я `fate` окремої гілки не потребує
    // (тест «destructured fate» це тримає).
    selector:
      "LogicalExpression[operator=/^(?:\\?\\?|\\|\\|)$/][right.value='unknown'] > .left:matches(:has(Identifier[name='fate']), :has(Literal[value='fate']))",
    message: MESSAGE,
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(?:includes|has|indexOf)$/] > :matches(MemberExpression[property.name='fate'], ChainExpression[expression.property.name='fate']).arguments",
    message: MESSAGE,
  },
  {
    selector: "SwitchCase[test.value='not_applied']",
    message: MESSAGE,
  },
  {
    selector: "Identifier[name='WRITE_FATES']",
    message: MESSAGE,
  },
  {
    selector:
      "ArrayExpression:has(> Literal[value='applied']):has(> Literal[value='not_applied'])",
    message: MESSAGE,
  },
]

export const writeFateConfigs = [
  {
    files: ["src/server/**/*.ts", "src/shell/**/*.ts"],
    ignores: [
      "src/server/**/__tests__/**",
      "src/server/**/*.support.ts",
      "src/shell/**/__tests__/**",
      "src/shell/**/*.support.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...STANDARD_COLUMN_SELECTORS,
        ...IDENTITY_SELECTORS,
        ...WRITE_FATE_SELECTORS,
      ],
    },
  },
]
