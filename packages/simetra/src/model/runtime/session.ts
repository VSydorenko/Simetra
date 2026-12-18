import { z } from "zod"
import { PROVIDER_IDENTITY_SOURCES } from "../schemas/project"
import { initiatorSchema } from "./diagnostics"

// Анонімні claims усіх провайдерів: схема провайдера не знає, а службова
// сесія не буває анонімною в жодному з них (спека ключів §5.4).
const ANONYMOUS_CLAIMS: readonly string[] = [
  ...new Set(
    Object.values(PROVIDER_IDENTITY_SOURCES).flatMap((source) =>
      source.anonymousClaim === null ? [] : [source.anonymousClaim]
    )
  ),
]

// Наявність — за власним ключем зі значенням, як `?` у базі: `JSON.stringify`
// відкидає `undefined`, а claim прототипу в базу не йде.
const present = (claims: Readonly<Record<string, unknown>>, key: string) =>
  Object.hasOwn(claims, key) && claims[key] !== undefined

/**
 * Whether a value of a provider's anonymous claim marks an anonymous session:
 * `true` or `"true"`, as the database judges it (`->> … = 'true'`). One
 * predicate for the session kind of T3 and the refusal of service claims.
 */
export const isAnonymousClaimValue = (value: unknown): boolean =>
  value === true || value === "true"

/**
 * Why service claims (principal keys spec §5.4) are refused, with the claim
 * that refuses them; `undefined` — not refused. A session with
 * `principal_key` or `system` carries neither the other one, nor `act`, nor
 * `pin`, nor the anonymous claim of a provider set to `true`. The
 * `initiator` claim is accepted only beside `system: true` and only in the
 * form of `initiatorSchema`. Judges raw claims, so the serializer of T3
 * calls it where the schema does not run.
 */
// Одна функція для схеми й серіалізатора T3. База дає `NULL` за тих самих умов
// (спека ключів §5.4): `current_pin()` читає `pin` будь-якого актора, тож
// відмова схеми — не єдиний захист.
export function serviceClaimsRefusal(
  claims: Readonly<Record<string, unknown>>
): { path: string; message: string } | undefined {
  // До раннього повернення: `initiator` без `system: true` (людина, агент,
  // ключ) — відмова; умова — значення, а не наявність ключа `system`, тож
  // `system: false` чи `"true"` теж не відкривають претензію. Форму судить
  // та сама схема, бо `claimsText` T3 схеми claims не запускає.
  if (present(claims, "initiator")) {
    if (claims.system !== true) {
      return {
        path: "initiator",
        message:
          "Claim initiator is set on a session that is not a system session. Only a system session names its initiator, so a human, agent or machine-key session must not carry it. Remove initiator, or set system to true on a system session. (session.initiator-not-system)",
      }
    }
    if (!initiatorSchema.safeParse(claims.initiator).success) {
      return {
        path: "initiator",
        message:
          "Claim initiator is malformed. It names who started the system work: an object with userId (a UUID), job (a lowercase identifier) or both, and no other key. Pass { userId } or { job } or both. (session.initiator-malformed)",
      }
    }
  }
  const machine = present(claims, "principal_key")
  const system = present(claims, "system")
  if (!machine && !system) return undefined
  if (machine && system) {
    return {
      path: "system",
      message:
        "Claims principal_key and system are both set. A session is either a machine principal or a system executor, never both. Remove one of them. (session.service-claims-exclusive)",
    }
  }
  for (const key of ["act", "pin"]) {
    if (present(claims, key)) {
      return {
        path: key,
        message: `Claim ${key} is set on a service session. A machine or system session acts for itself and carries no act or pin. Remove ${key} from the claims. (session.service-claim-forbidden)`,
      }
    }
  }
  for (const key of ANONYMOUS_CLAIMS) {
    if (present(claims, key) && isAnonymousClaimValue(claims[key])) {
      return {
        path: key,
        message: `Claim ${key} marks a service session as anonymous. A machine or system session is never anonymous. Remove ${key} or set it to false. (session.service-anonymous)`,
      }
    }
  }
  return undefined
}

/**
 * The form of the `principal_key` claim (principal keys spec §5.4): the
 * lowercase hex `sha256` of a permanent key. One pattern for the claims
 * schema and the SQL of the machine branch, so the two never disagree.
 */
export const PRINCIPAL_KEY_HASH_PATTERN = "^[0-9a-f]{64}$"

/**
 * Claims of the verified session (P4 spec Рт19). Решта claims іде в базу як
 * є, тож схема їх не відкидає.
 */
export const sessionClaimsSchema = z
  .looseObject({
    sub: z.string().min(1),
    act: z.looseObject({ sub: z.string().min(1) }).optional(),
    /**
     * Scope pin (P4-F spec §5.1): the id of the top-level scope value an agent
     * token is narrowed to. Only the MCP entry adapter sets it; the human
     * session verifier never does.
     */
    // `z.guid()`, а не `z.uuid()`: значення скоупу — UUID рядка Postgres, а
    // Postgres приймає UUID без RFC-варіанта.
    pin: z.guid().optional(),
    /**
     * The session of a machine principal (principal keys spec §5.4): the
     * lowercase hex `sha256` of its permanent key, never the key itself.
     */
    principal_key: z
      .string()
      .regex(new RegExp(PRINCIPAL_KEY_HASH_PATTERN))
      .optional(),
    /** The session of a system executor (principal keys spec §5.4). */
    system: z.literal(true).optional(),
    /**
     * Who started the work of a system session: only beside `system: true`
     * (`serviceClaimsRefusal`), never on a human, agent or machine-key session.
     */
    initiator: initiatorSchema.optional(),
  })
  .superRefine((claims, ctx) => {
    const refusal = serviceClaimsRefusal(claims)
    if (refusal !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [refusal.path],
        message: refusal.message,
      })
    }
  })

export type SessionClaims = z.infer<typeof sessionClaimsSchema>

/** Read access to request headers, whatever the host framework. */
export interface HeaderSource {
  get(name: string): string | null
}

/** The identity port the host supplies: `null` means no valid session. */
export type VerifySession = (
  headers: HeaderSource
) => Promise<SessionClaims | null>
