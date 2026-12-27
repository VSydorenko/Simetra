/**
 * Базу в тестах видаляє лише `dropTestDatabase` (`test/db/drop-database.ts`):
 * `WITH (FORCE)` від ролі, що не є суперкористувачем, відмовляє `42501`, коли в
 * базі автовакуум, і база лишається на спільному стеку. Власне правило, а не
 * селектор `no-restricted-syntax`: його опції пізніший блок конфігу затирає.
 *
 * Межа: правило бачить рядок чи шаблон, який сам починається з `DROP DATABASE`
 * і має `WITH (FORCE)`. Текст команди для людини (з відступом чи всередині
 * іншого SQL) і очікування в `expect(…).toEqual(…)` — не порушення; рядок,
 * складений `+` із частин, правило не бачить.
 * Тест — `test/drop-database-lint.test.ts`.
 */
const MESSAGE =
  "test-database/own-drop: this test drops a database WITH (FORCE) by itself. Rule: only dropTestDatabase drops a test database, because FORCE refuses with 42501 while autovacuum works in it, and the database stays on the shared stack. Fix: call dropTestDatabase(client, name) from packages/simetra/test/db/drop-database.ts."

const DROP = /^(?:\s*\n\s*)?drop\s+database\b[\s\S]*\bwith\s*\(\s*force\s*\)/i

/** `toEqual`, `toContain` та інші звірки: рядок тут — очікування, не запит. */
const isExpected = (node) => {
  for (let at = node.parent; at; at = at.parent)
    if (at.type === "CallExpression")
      return (
        at.callee.type === "MemberExpression" &&
        /^to[A-Z]/.test(at.callee.property.name ?? "")
      )
  return false
}

const ownDrop = {
  meta: { type: "problem", schema: [], messages: { ownDrop: MESSAGE } },
  create(context) {
    const check = (node, text) => {
      if (DROP.test(text) && !isExpected(node))
        context.report({ node, messageId: "ownDrop" })
    }
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value)
      },
      TemplateLiteral(node) {
        check(node, node.quasis.map((q) => q.value.cooked).join("x"))
      },
    }
  },
}

export const dropDatabaseConfigs = [
  {
    files: [
      "**/test/**/*.{ts,tsx,mts,cts}",
      "**/__tests__/**/*.{ts,tsx,mts,cts}",
      "**/e2e/**/*.{ts,tsx,mts,cts}",
      "**/*.test.{ts,tsx,mts,cts}",
    ],
    ignores: ["test/db/drop-database.ts"],
    plugins: { "test-database": { rules: { "own-drop": ownDrop } } },
    rules: { "test-database/own-drop": "error" },
  },
]
