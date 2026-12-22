/**
 * Помилки адаптера, які межа підключення (`io/database.ts`) розпізнає за
 * класом. Окремий модуль без `pg` і pg-delta: межу імпортує кожен виклик
 * CLI, а двигун вантажиться лише інструментом бази.
 */

import type { EngineDiagnostic } from "simetra/schema"

/** Роль підключення не має `CREATEDB` на сервері цілі, де мала б з'явитися тінь. */
export class ShadowCreateRefusedError extends Error {
  override name = "ShadowCreateRefusedError"
  constructor() {
    super("the connecting role lacks CREATEDB")
  }
}

/**
 * Збій створення тіні чи підключення до неї з причиною, якої адаптер не
 * розпізнав: причина — у `cause`. Межа описує її адресою сервера
 * цілі й називає вимогу тіні до режиму з'єднання (спека designer
 * §3.2).
 */
export class ShadowServerError extends Error {
  override name = "ShadowServerError"
  constructor(
    cause: unknown,
    /** Тінь, створену до збою, не вдалося видалити (`engine.shadow-drop-failed`). */
    readonly shadowDrop?: EngineDiagnostic
  ) {
    super("the shadow could not be created or reached", { cause })
  }
}

/**
 * Збій видалення тіні на шляху винятку: виняток лишається тим самим (його
 * клас розпізнає межа), а попередження `engine.shadow-drop-failed` стає його
 * полем `shadowDrop`. Значення, що не є `Error`, поля не несе.
 */
export function withShadowDrop(
  error: unknown,
  drop: EngineDiagnostic
): unknown {
  if (error instanceof Error) Object.assign(error, { shadowDrop: drop })
  return error
}

/** Попередження про невидалену тінь, яке несе виняток, якщо несе. */
export function shadowDropOf(error: unknown): EngineDiagnostic | undefined {
  if (!(error instanceof Error)) return undefined
  return (error as { shadowDrop?: EngineDiagnostic }).shadowDrop
}

/** Шаблон тіні відсутній або не запечатаний суперкористувачем: його готує `simetra roles`. */
export class ShadowTemplateMissingError extends Error {
  override name = "ShadowTemplateMissingError"
  constructor(readonly template: string) {
    super(`the shadow template database "${template}" is missing or not sealed`)
  }
}
