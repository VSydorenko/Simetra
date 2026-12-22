import type { Values } from "../types"

/**
 * Одна таблиця сценаріїв `run` (issue #1113): звірку версії, звірку полів
 * (CAS, ADR-0096) і `beforeWrite` виконують двоє — unit-тест на фейку
 * ({@link createFakeSource}, `../__tests__/fake-source.test.ts`) і має
 * виконувати DB-тест на справжньому сервері (`catalog-command.db.test.ts`).
 * Доти, доки DB-тест не читає цю ж таблицю, зміна правила в фейку без
 * відповідної зміни в ядрі лишається тихою: саме це й описує #1113.
 *
 * Кожен рядок — один виклик `update` над рядком з версією `BASE_VERSION`
 * (`title: "t1"`), після стороннього `foreignEdit` (той самий рядок, інший
 * автор). `expectedValues` — вхід CAS; його відсутність означає перевірку
 * за версією. `beforeWrite` — об'єкт у списку ADR-0096 (сервер звіряє
 * версію замість полів, `p_expected_values` ігнорується).
 */

/** Версія рядка `Task` одразу після вставки в `setup()` обох тестів. */
export const BASE_VERSION_LABEL = "the version insert() returned"

export interface WriteScenario {
  readonly name: string
  /** Чи є об'єкт у списку {@link FakeSourceInit.beforeWrite} (ADR-0096). */
  readonly beforeWrite?: boolean
  /** Стороння зміна рядка до виклику `run` — той самий рядок, інший автор. */
  readonly foreignEdit: Values
  /** `values` виклику. */
  readonly values: Values
  /** `expectedValues` виклику; відсутнє — звірка йде за версією. */
  readonly expectedValues?: Values
  /** Очікуваний наслідок: `ok` з рядком «після» чи відмова з кодом і причиною. */
  readonly expect:
    | { readonly outcome: "ok"; readonly row: Values }
    | {
        readonly outcome: "refused"
        readonly code: "command.conflict"
        readonly reason: "version" | "fields"
      }
}

export const WRITE_SCENARIOS: readonly WriteScenario[] = [
  {
    name: "CAS by fields ignores a stale version when the changed field matches",
    foreignEdit: { notes: "other" },
    values: { title: "new" },
    expectedValues: { title: "t1" },
    expect: { outcome: "ok", row: { title: "new", notes: "other" } },
  },
  {
    name: "CAS by fields refuses a diverged changed field with reason fields",
    foreignEdit: { title: "theirs" },
    values: { title: "new" },
    expectedValues: { title: "t1" },
    expect: { outcome: "refused", code: "command.conflict", reason: "fields" },
  },
  {
    name: "an object with beforeWrite checks the version and refuses with reason version",
    beforeWrite: true,
    foreignEdit: { notes: "other" },
    values: { title: "new" },
    expectedValues: { title: "t1" },
    expect: {
      outcome: "refused",
      code: "command.conflict",
      reason: "version",
    },
  },
  {
    name: "without expectedValues the version decides",
    foreignEdit: { notes: "other" },
    values: { title: "new" },
    expect: {
      outcome: "refused",
      code: "command.conflict",
      reason: "version",
    },
  },
]
