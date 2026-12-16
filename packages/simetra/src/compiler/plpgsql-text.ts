/**
 * Текстові блоки PL/pgSQL, спільні для генераторів функцій. Модуль-лист без
 * імпортів генераторів: `catalog-command/units.ts` сам імпортує ієрархію й
 * ключі принципала, тож спільний блок у ньому дав би цикл імпортів.
 */

export const indent = (lines: readonly string[], depth = 1) =>
  lines.map((line) => `${"  ".repeat(depth)}${line}`)

export const ifThen = (condition: string, then: readonly string[]) => [
  `IF ${condition} THEN`,
  ...indent(then),
  "END IF;",
]

/**
 * Страж ізоляції: функція чи тригер, чий замок серіалізує роботу лише тоді,
 * коли оператор після замка бачить закомічене, відмовляє поза
 * `READ COMMITTED` (у `REPEATABLE READ` і `SERIALIZABLE` знімок фіксований).
 * Стоїть до замка: відмова не чекає на чужу транзакцію. Помилка — своя для
 * кожного механізму (`*.isolation`, `0A000`).
 */
export const readCommittedOnly = (error: {
  readonly errcode: string
  readonly message: string
}) =>
  ifThen("current_setting('transaction_isolation') <> 'read committed'", [
    `RAISE EXCEPTION USING ERRCODE = '${error.errcode}', MESSAGE = '${error.message}';`,
  ])
