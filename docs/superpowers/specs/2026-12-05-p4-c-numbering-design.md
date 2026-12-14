# П4-C, частина «Нумерація»: нумератор, лічильник номерів, автокод довідника

Issue: #143, #144 — статус лише в GitHub
Glossary: [`docs/GLOSSARY.md`](../../GLOSSARY.md) · ADR: [ADR-0156](../../adr/0156-numerator-kind-counter-manual-numbers.md), [ADR-0017](../../adr/0017-posting-shell-numbering-first-save-and-post.md) · Parent: [спека П4-C](2026-12-05-p4-c-posting-design.md)

Блок К1 (§3 і §4 батьківської спеки). Приклади синтетичні: документ `Invoice`,
довідник `Item`, вид скоупу `org`.

## 5. Блок К1 у деталях

### 5.1 Вид `Numerator`

Стан механізму — [Нумерація](../../architecture/numbering.md) «Нумератор і призначення».

### 5.2 Лічильник номерів і реєстр номерів

Стан механізму — [Нумерація](../../architecture/numbering.md) «Лічильник і реєстр номерів». Наповнення реєстру й засів у плані — «План застосування»; перезасів, перевірка й перебудова — «Обслуговування».

Відкрито: команди designer для перевірки й перебудови реєстру — окремий блок (#594).

### 5.3 Тригери нумерації

Стан механізму — [Нумерація](../../architecture/numbering.md) «Тригери нумерації». Префікс — «Префікс».

### 5.4 Унікальність у межах нумератора

Стан механізму — [Нумерація](../../architecture/numbering.md) «Лічильник і реєстр номерів».; паралельність і замок шапки — «Порядок замків», розкриття й довіра власнику — «Відомі обмеження».

### 5.5 Контракт `contracts.numbering`

Стан механізму — [Нумерація](../../architecture/numbering.md) «План застосування».; форма — `NumberingContract` у `packages/simetra/src/compiler/contracts.ts`.

### 5.6 Порядок замків

Стан механізму — [Нумерація](../../architecture/numbering.md) «Порядок замків».; обмеження — «Відомі обмеження».

### 5.7 Тести К1

Тести — у коді: `packages/simetra/test/db/numbering.db.test.ts`, `packages/simetra/test/db/numbering-rights.db.test.ts` і unit-тести поруч із джерелами (`numbering*.test.ts`, `number-prefix.test.ts`, `phase-number-prefix.test.ts`); інваріанти — [Нумерація](../../architecture/numbering.md) «Інваріанти».
