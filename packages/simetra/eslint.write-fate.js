import { IDENTITY_SELECTORS } from "./eslint.identity.js"
import { STANDARD_COLUMN_SELECTORS } from "./eslint.standard-columns.js"

/**
 * Поле `fate` помилки до `WriteFate` звужує лише `thrownFate` T0
 * (`src/model/runtime/errors.ts`, спека журналу «Сервер» §5.3): власна копія
 * звуження в `src/server` уже раз пропустила чуже значення, а хибне
 * `not_applied` чи `retry` за ним дає дубль запису. Правило судить форму коду,
 * не ім'я функції: читання `.fate` з `?? "unknown"`, `.includes(….fate)`,
 * власний перелік доль у масиві чи будь-яке звертання до `WRITE_FATES`.
 * Тест — `test/write-fate-lint.test.ts`.
 */
const MESSAGE =
  "write-fate/own-narrowing: this code narrows the fate field of an error by itself. Rule: only thrownFate of simetra/model turns a fate field into a WriteFate (a foreign value reads as unknown). Fix: call thrownFate(error) from simetra/model instead (spec tech-journal server §5.3)."

// Селектори окремо від блоку: опції `no-restricted-syntax` flat config
// замінює цілком, тож блок нижче несе й селектори стандартних колонок та
// ідентичності.
export const WRITE_FATE_SELECTORS = [
  {
    selector:
      "LogicalExpression[operator='??'][right.value='unknown']:matches([left.property.name='fate'], [left.expression.property.name='fate'])",
    message: MESSAGE,
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(?:includes|has|indexOf)$/] > :matches(MemberExpression[property.name='fate'], ChainExpression[expression.property.name='fate']).arguments",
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
    files: ["src/server/**/*.ts"],
    ignores: ["src/server/**/__tests__/**", "src/server/**/*.support.ts"],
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
