import type { WriteCondition } from "./vocabulary"

/*
 * Таблиця допуску запису (спека ядра синхронізації §5.3 «Допуск запису»,
 * `docs/architecture/client-write.md`, абзац «Допуск»). Спробу запису судить лише цей модуль: журнал мутацій
 * (`overlay.ts`) збирає стани умов і виконує відповідь, а сам жодної з умов
 * не судить. Вкладку й межу відкинутих запис не судить: запис — дія
 * користувача, а не механізм свіжості. Функція чиста: умови — стани, що їх
 * дає викликач; нічого не запам'ятовується.
 */

/** Стани умов у мить спроби; кожен — факт, а не подія. */
export type WriteFacts = Readonly<Record<WriteCondition, boolean>>

/** Відповідь таблиці — одна з п'яти. */
export type WriteAnswer =
  /** Жодної умови: спроба стартує. */
  | { readonly answer: "start" }
  /** Спроба ключа в польоті чи її вимога підтвердження не осіла: черга ключа. */
  | { readonly answer: "queue" }
  /** ТЧ власника не підтверджено: відкладено зі строком вимоги. */
  | { readonly answer: "defer"; readonly condition: "section-unconfirmed" }
  /**
   * Відмова як стан мутації: мутація стає `state` без запиту (`run`). Код
   * помилки — лише там, де його дає сервер (`command.stale-client`).
   */
  | {
      readonly answer: "refuse-state"
      readonly condition: "stale-object" | "base-diverged"
      readonly state: "failed" | "conflict"
      readonly code?: "command.stale-client"
    }
  /** Відмова: мутація закрита чи `DataError` без журналу й транспорту. */
  | {
      readonly answer: "refuse"
      readonly condition: "closed" | "journal-full"
    }

/** Усі умови хибні: спроба стартує. */
export const NO_WRITE_FACTS: WriteFacts = Object.freeze({
  closed: false,
  "stale-object": false,
  "journal-full": false,
  "key-busy": false,
  "base-diverged": false,
  "section-unconfirmed": false,
})

/**
 * Судить спробу запису. Порядок — перша умова, що виконується: `closed`,
 * `journal-full` (межа рахує мутації, тож черга її не обходить), `key-busy`
 * (спроба в черзі проходить передперевірку на старті, тож `stale-object` і
 * решта судять її тоді, а не тепер), `stale-object`, `base-diverged`,
 * `section-unconfirmed`.
 */
export function admitWrite(facts: WriteFacts): WriteAnswer {
  if (facts.closed) return { answer: "refuse", condition: "closed" }
  if (facts["journal-full"])
    return { answer: "refuse", condition: "journal-full" }
  if (facts["key-busy"]) return { answer: "queue" }
  if (facts["stale-object"])
    return {
      answer: "refuse-state",
      condition: "stale-object",
      state: "failed",
      code: "command.stale-client",
    }
  if (facts["base-diverged"])
    return {
      answer: "refuse-state",
      condition: "base-diverged",
      state: "conflict",
    }
  if (facts["section-unconfirmed"])
    return { answer: "defer", condition: "section-unconfirmed" }
  return { answer: "start" }
}
