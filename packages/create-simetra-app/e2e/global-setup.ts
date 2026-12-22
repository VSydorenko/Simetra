// Стеків `postgres` на машині кілька (ADR-0124): той самий сторож, що й у
// DB-проєктах vitest, бере вільний (замок, перевірка диска, тег прогону в env
// воркерів, звірка стека наприкінці).
// Playwright бере повернену функцію як teardown.
export { setup as default } from "../../simetra/test/db/stack-guard"
