// Зв'язка DB-тестів шаблону з базою розробника (Р-974-2): шаблон прогону раз
// на прогін із публічного входу `@simetrajs/designer/testing`, його назва —
// воркерам через `provide`. Контракт середовища — той, що пише `pnpm db:dev up`
// у `.env.dev`; у монорепо його подає міст батьківського проєкту. Замка немає:
// кожен прогін має власні бази.
import { fileURLToPath } from "node:url"
import { prepareRunTemplate } from "@simetrajs/designer/testing"
import { betterAuth } from "better-auth"
import type { TestProject } from "vitest/node"
import { authSchemaOptions } from "../scripts/auth-options.mjs"
import config from "../simetra.config"

declare module "vitest" {
  export interface ProvidedContext {
    /** Name of the run template; pass it to `createRunDatabase` as `template`. */
    runTemplate: string
  }
}

/** Refusal of the test setup of the template; `code` is stable. */
export class TemplateTestSetupError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "TemplateTestSetupError"
    this.code = code
  }
}

const SUPERUSER_ENV = "SIMETRA_SUPERUSER_DATABASE_URL"
const FIX =
  "run `pnpm db:dev up && pnpm db:setup` (db:dev up writes it to .env.dev) and load .env.dev into the test environment"
const PROJECT = fileURLToPath(
  new URL(`../${config.metadataDir}`, import.meta.url)
)
// Схема Better Auth — та сама, на якій працює шаблон; адреса й секрет на
// форму схеми не впливають
const ORIGIN = "http://localhost:3000"
const SECRET = "simetra-template-test-better-auth-secret"

/**
 * Адреса бази обслуговування `postgres` того самого сервера: ознаку
 * розробника там ставить `db:dev up`, а URL у `.env.dev` веде на базу
 * застосунку. Збій розбору не несе рядка: у ньому пароль.
 */
export function maintenanceUrl(dsn: string): string {
  let url: URL
  try {
    url = new URL(dsn)
  } catch {
    throw new TemplateTestSetupError(
      "template.test-env-invalid",
      `${SUPERUSER_ENV} is not a postgresql:// URL. Rule: the database tests connect as the superuser of the local development stack. Fix: ${FIX} (template.test-env-invalid).`
    )
  }
  url.pathname = "/postgres"
  return url.toString()
}

/**
 * Адреса суперкористувача з оточення — для зв'язки й для баз прогону у
 * воркерах; без неї — та сама відмова `template.test-env-missing`.
 */
export function superuserUrl(): string {
  const superuser = process.env[SUPERUSER_ENV]
  if (superuser === undefined || superuser === "")
    throw new TemplateTestSetupError(
      "template.test-env-missing",
      `${SUPERUSER_ENV} is not set, so the database tests have no development database. Rule: they run only against the local development stack. Fix: ${FIX} (template.test-env-missing).`
    )
  return superuser
}

export default async function setup(
  project: Pick<TestProject, "provide">
): Promise<() => Promise<void>> {
  const superuser = superuserUrl()
  // Паролі ролей `prepareRunTemplate` бере сам із `SIMETRA_*_DEV_PASSWORD`
  const template = await prepareRunTemplate({
    adminUrl: maintenanceUrl(superuser),
    project: PROJECT,
    auth: (pool) =>
      betterAuth({
        ...authSchemaOptions(pool, { origin: ORIGIN, secret: SECRET }),
        // Інстанс будується до міграції: звірка схеми лаяла б у лог
        // таблицями, які міграція саме створює
        logger: { disabled: true },
      }),
    tag: process.env.SIMETRA_TEST_TAG || undefined,
  })
  project.provide("runTemplate", template.name)
  return () => template.drop()
}
