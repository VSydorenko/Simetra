import {
  PLATFORM_ROLES,
  PLATFORM_ROLES_NOT_PURPOSES,
  PROVIDER_API_ROLES,
  quoteIdent,
  type GrantPurpose,
  type PlatformRolePurpose,
} from "simetra/model"
import type { QualifiedName } from "../contracts"

/**
 * Право виконання згенерованої функції — лише ролям названих призначень
 * (платформна спека §6.7: дефолт — `REVOKE ALL`). Postgres дає `EXECUTE`
 * `PUBLIC`, а провайдер — ще й своїм ролям API типовими привілеями схеми, тож
 * відкликаються обидва джерела. Роль платформи типових привілеїв провайдера
 * не має, тож її неназвану нічого відкликати: `REVOKE` — лише ролям API.
 * Кожен оператор — на одного отримувача: у тій самій формі гранти читає
 * extract, і зворотна генерація впізнає їх як описані. `signature` —
 * `схема.ім'я(типи)`, як у `ON FUNCTION`. `external` — зовнішні ролі з `TO`
 * політик-викликачів (ADR-0160): призначення вони не мають, лише ім'я.
 */
export function executeGrants(
  signature: string,
  purposes: readonly GrantPurpose[],
  external: readonly string[] = []
): string[] {
  const apiRoles = PROVIDER_API_ROLES
  const roles = executeRoles(purposes, external)
  const revoked = Object.values(apiRoles).filter(
    (role) => !roles.includes(role)
  )
  return [
    `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC;`,
    ...revoked.map(
      (role) =>
        `REVOKE EXECUTE ON FUNCTION ${signature} FROM ${quoteIdent(role)};`
    ),
    ...roles.map(
      (role) => `GRANT EXECUTE ON FUNCTION ${signature} TO ${quoteIdent(role)};`
    ),
  ]
}

/** Ролі, яким платформа дає `EXECUTE`: за призначеннями, далі зовнішні. */
export function executeRoles(
  purposes: readonly GrantPurpose[],
  external: readonly string[]
): string[] {
  return [...purposes.map(grantRole), ...external]
}

/**
 * Послідовність не дає прав нікому: `nextval` бере лише дефайнер-тригер
 * платформи, тож відкликаються обидва джерела — `PUBLIC` і ролі API
 * провайдера (типові привілеї схеми). Кожен оператор — на одного отримувача,
 * як у `executeGrants`: у тій самій формі гранти читає extract.
 */
export function sequenceRevokes(sequence: QualifiedName): string[] {
  const target = `${quoteIdent(sequence.schema)}.${quoteIdent(sequence.name)}`
  return [
    `REVOKE ALL ON SEQUENCE ${target} FROM PUBLIC;`,
    ...Object.values(PROVIDER_API_ROLES).map(
      (role) => `REVOKE ALL ON SEQUENCE ${target} FROM ${quoteIdent(role)};`
    ),
  ]
}

/**
 * Ім'я ролі за призначенням: роль API — від провайдера, роль платформи —
 * з її переліку.
 */
export function grantRole(purpose: GrantPurpose): string {
  return isPlatformPurpose(purpose)
    ? PLATFORM_ROLES[purpose]
    : PROVIDER_API_ROLES[purpose]
}

function isPlatformPurpose(
  purpose: GrantPurpose
): purpose is PlatformRolePurpose {
  return Object.hasOwn(PLATFORM_ROLES, purpose)
}

/**
 * Обернення `grantRole`: роль бази → викликачі декларації (зворотна генерація,
 * спека декларацій функцій §5.5). Таблицю пар не дублює — обертає `grantRole`
 * по всіх призначеннях, тож нове призначення потрапляє сюди саме. `PUBLIC`
 * дає кожне призначення. Роль поза призначеннями
 * (`signalConsumer`, `files`, власна роль застосунку) — `undefined`: викликача для неї
 * немає, і це не мовчазна згода, а підстава відмови читача.
 */
export function callersOfRole(role: string): GrantPurpose[] | undefined {
  // `signalConsumer` і `files` — ключі `PLATFORM_ROLES`, але не призначення
  const notPurposes: readonly string[] = PLATFORM_ROLES_NOT_PURPOSES
  const purposes = [
    ...Object.keys(PROVIDER_API_ROLES),
    ...Object.keys(PLATFORM_ROLES).filter((key) => !notPurposes.includes(key)),
  ] as GrantPurpose[]
  if (role === "PUBLIC") return purposes
  const matched = purposes.filter((p) => grantRole(p) === role)
  return matched.length > 0 ? matched : undefined
}
