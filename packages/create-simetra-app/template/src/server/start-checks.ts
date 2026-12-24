import runtimeCatalog from "../../generated/runtime-catalog.json"
import { fileStorageConfig } from "simetra/server"
import {
  agentKeys,
  appOrigin,
  authSecret,
  authSettings,
  fileLimits,
  isProduction,
  signalsConfig,
} from "./config"
import { journal } from "./journal"
import { appMailTransport } from "#mail"

/**
 * Усі відмови старту (`docs/architecture/host-template.md` «Будова»):
 * хибне оточення кидає синхронно. Кличуть її два місця, `startupPlugin` і
 * `src/server.ts` (причина — у плагіні); нова перевірка йде сюди, щоб мати її
 * в обох. Попереджень тут немає: з двох місць вони йшли б двічі.
 */
export function assertStartable(): void {
  // Першим і поза областю виклику: недійсний рівень — відмова старту, а
  // `journal.full-mode` видається на старті, не з першою подією
  journal()
  appOrigin()
  authSecret()
  agentKeys()
  assertAuthStartable()
  signalsConfig()
  // Файли опційні: часткова множина змінних S3 чи хибний ліміт — відмова
  fileStorageConfig(process.env)
  fileLimits()
}

/**
 * Відмови старту входу (Р-D5-2): хибне значення Р-D5-1 кидає `authSettings`;
 * тут — суперечності між налаштуваннями й рештою застосунку.
 */
function assertAuthStartable(): void {
  const settings = authSettings()
  const selfSignUp =
    (runtimeCatalog as { selfSignUp?: true }).selfSignUp === true
  if (settings.signUp === "open" && !selfSignUp) {
    throw new Error(
      'SIMETRA_SIGN_UP=open needs "selfSignUp": true in the project metadata'
    )
  }
  if (
    settings.emailCode &&
    isProduction() &&
    appMailTransport() === undefined
  ) {
    throw new Error(
      "SIMETRA_SIGN_IN_METHODS lists email-code, but the app has no mail transport (appMailTransport) in production"
    )
  }
}
