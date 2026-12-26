import { createHmac } from "node:crypto"
import { betterAuth, type BetterAuthOptions } from "better-auth"
import { getEndpoints } from "better-auth/api"
import { anonymous, emailOTP } from "better-auth/plugins"
import type { Pool } from "pg"
import type { FrameUser } from "simetra/shell"
import { sessionUser } from "../session-user"
import { texts } from "../texts"
import { getAuthPool } from "./auth-db"
import {
  appOrigin,
  authSecret,
  authSettings,
  type AuthSettings,
  type OAuthProviderSettings,
} from "./config"
import { defer } from "./defer"
import { journal } from "./journal"
import type { MailTransport } from "./mail"
import { mailTransport } from "./mail-dev"
import { sendCodeSlot } from "./sign-in-code-slot"

// Ключ хешу коду без секрету auth; секрету немає лише поза production
// (`authSecret`), тож стала не захищає жодного справжнього коду
const DEV_OTP_KEY = "simetra-dev-email-otp-key"

/**
 * Код у сховищі — HMAC коду з префіксом призначення на секреті auth (Р-D5-4):
 * `"hashed"` плагіна — несолений SHA-256 (`defaultKeyHasher`), а шість цифр
 * перебираються за мить. Порівняння лишається штатним `constantTimeEqual`
 * (`verifyStoredOTP`, `plugins/email-otp/otp-token.mjs`).
 */
function otpHash(secret: string | undefined) {
  const key = secret ?? DEV_OTP_KEY
  return (otp: string): Promise<string> =>
    Promise.resolve(
      createHmac("sha256", key).update(`email-otp:${otp}`).digest("base64url")
    )
}

function emailCodePlugin(
  settings: AuthSettings,
  secret: string | undefined,
  mail: MailTransport | undefined
) {
  if (mail === undefined) {
    // Без транспорту код не дійшов би до людини; production це відсікає ще
    // на старті (`assertAuthStartable`)
    throw new Error("email-code sign-in needs a mail transport")
  }
  return emailOTP({
    disableSignUp: settings.signUp === "closed",
    allowedAttempts: 5,
    expiresIn: 600,
    storeOTP: { hash: otpHash(secret) },
    rateLimit: { window: 60, max: 3 },
    sendVerificationOTP: ({ email, otp }) =>
      mail.send({
        to: email,
        subject: texts.codeMailSubject,
        text: texts.codeMailText(otp),
      }),
  })
}

// `disableSignUp` — у самих опціях провайдера: колбек читає лише
// `provider.options?.disableSignUp` (`api/routes/callback.mjs`), а
// `disableImplicitSignUp` знімає `requestSignUp` клієнта
function socialProviders(settings: AuthSettings) {
  return Object.fromEntries(
    settings.providers.map((provider: OAuthProviderSettings) => [
      provider.id,
      {
        clientId: provider.clientId,
        clientSecret: provider.clientSecret,
        disableSignUp: settings.signUp === "closed",
      },
    ])
  )
}

/**
 * Відкриті шляхи auth (спека §5.5, Р-D5-7). Блок, якому потрібен ще шлях,
 * додає його сюди з тестом, а шлях, що видає чи перевіряє код, — під слот
 * надсилання.
 */
export const OPEN_AUTH_PATHS: readonly string[] = [
  "/sign-in/email",
  "/sign-out",
  "/get-session",
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/ok",
  "/error",
]

/**
 * Шляхи з параметром відкриті завжди: `disabledPaths` порівнює точний рядок
 * нормалізованого шляху (`router.onRequest`, `api/index.mjs`), а запит несе
 * значення параметра. `/reset-password/:token` безпечний — токенів скидання
 * ніхто не видає (§5.5).
 */
export const PARAM_AUTH_PATHS: readonly string[] = [
  "/callback/:id",
  "/reset-password/:token",
]

// Контекст маршрутів переліку: його чекають лише виклики маршрутів, а перелік
// їх не викликає. Відмова оброблена тут, тож висячої немає
const NO_CONTEXT: Promise<never> = Promise.reject(
  new Error("[simetra] the auth path list has no auth context")
)
NO_CONTEXT.catch(() => undefined)

/**
 * Закриті шляхи — усе, що дає набір маршрутів з тими самими опціями, поза
 * переліками вище: новий маршрут бібліотеки чи плагіна закривається сам.
 * Набір — `getEndpoints`, з якого `betterAuth(options).api` будує й сам
 * екземпляр (`auth/base.mjs` `createBetterAuth`): маршрути дають лише ядро й
 * плагіни. Другого екземпляра немає навмисно — він запускав би власний `init`
 * (адаптер, звірку схеми), чиєї відмови ніхто не чекає, а необроблена відмова
 * зупиняє процес. Серверні маршрути без `path` (`api/to-auth-endpoints.mjs`)
 * через HTTP недосяжні.
 */
function closedAuthPaths(options: BetterAuthOptions): string[] {
  return Object.values(getEndpoints(NO_CONTEXT, options).api)
    .map((endpoint) => endpoint.path)
    .filter(
      (path): path is string =>
        typeof path === "string" &&
        !OPEN_AUTH_PATHS.includes(path) &&
        !PARAM_AUTH_PATHS.includes(path)
    )
}

/**
 * Конфіг Better Auth шаблону (`docs/architecture/host-template.md`
 * «Сесія й claims», Р-D5-3). Окрема функція від пула, походження,
 * налаштувань входу й транспорту — щоб тест читав таблицю
 * опцій рядок за рядком без бази. `session.cookieCache` свідомо відсутній: кеш
 * cookie тримав би відкликану сесію до закінчення кешу. `account.accountLinking`
 * не задається: неявне зв'язування OAuth вимагає перевіреної адреси запису
 * (`requireLocalEmailVerified` типово `true`, `oauth2/link-account.mjs`), а
 * `trustedProviders` немає.
 */
export function authOptions(
  database: Pool,
  origin: string,
  secret: string | undefined,
  settings: AuthSettings,
  mail: MailTransport | undefined,
  // Годинник слота надсилання (Р-D5-6); тест ставить керований
  now: () => Date = () => new Date()
) {
  const options = {
    database,
    baseURL: origin,
    trustedOrigins: [origin],
    secret,
    // Пароль не реєструє за жодного `signUp`; `sendVerificationEmail` не
    // задається, тож запис з `emailVerified: false` паролем не входить (`403`,
    // `signInEmail`, `api/routes/sign-in.mjs`)
    emailAndPassword: {
      enabled: settings.password,
      disableSignUp: true,
      requireEmailVerification: true,
    },
    socialProviders: socialProviders(settings),
    user: {
      // Запис з неперевіреною адресою не створює жоден спосіб (І-8): виклик —
      // у `createUser` (`db/internal-adapter.mjs`). Охоронець прив'язки (спека
      // маршруту на postgres §5.4): неявна прив'язка не додає другий обліковий
      // запис того самого провайдера користувачу, що вже його має, — інакше
      // перевикористана адреса домену впускала б нового власника під старий
      // `id`. Виклик на `link-account` — до `linkAccount`
      // (`oauth2/link-account.mjs`)
      validateUserInfo: async (data, ctx) => {
        const { user, source } = data
        // Перелік дій закритий: дія, якої охоронець не знає, — відмова, а не
        // пропуск. `sign-in` несе вже прив'язаний запис, його судить бібліотека
        if (source.action === "sign-in") return undefined
        // Строго `true`: бібліотека на прив'язці перевіряє адресу провайдера
        // лише на істинність, а мапер Google передає `email_verified` як є —
        // рядок "false" пройшов би (спека маршруту на postgres §6)
        const unverified = user.emailVerified !== true
        if (source.action === "create-user")
          return unverified
            ? {
                error: "email_not_verified",
                errorDescription:
                  "The email is not verified, so no user was created. A new user needs a verified email (emailVerified === true); verify the email with the provider, or use a sign-in method that verifies it. (email_not_verified)",
              }
            : undefined
        if (source.action !== "link-account") {
          // Нова дія бібліотеки — помилка типу тут, а до неї — відмова
          const unknown: never = source.action
          return {
            error: "auth_action_unknown",
            errorDescription: `The sign-in guard does not know the action "${String(unknown)}", so it is refused. Every action needs its own rule; add one to validateUserInfo in src/server/auth.ts. (auth_action_unknown)`,
          }
        }
        if (unverified)
          return {
            error: "email_not_verified",
            errorDescription:
              "The provider did not report the email as verified. Implicit linking needs a verified email (emailVerified === true) on both sides; verify the email with the provider, or sign in with the account that is already linked. (email_not_verified)",
          }
        const providerId = source.oauth?.providerId
        // Без провайдера другий обліковий запис не перевірити: так прив'язують
        // лише плагіни SSO, яких шаблон не має
        if (!providerId)
          return {
            error: "link_provider_missing",
            errorDescription:
              "The account link names no OAuth provider, so it is refused. The guard compares providers to keep one account per provider; link through an OAuth provider, or add a rule for this method to validateUserInfo in src/server/auth.ts. (link_provider_missing)",
          }
        // `link-account` завжди несе id наявного користувача
        if (!user.id)
          return {
            error: "link_user_missing",
            errorDescription:
              "The account link names no user, so it is refused. The guard reads the accounts of the user by id; pass the id of the existing user as user.id. (link_user_missing)",
          }
        const accounts = await ctx.context.internalAdapter.findAccounts(user.id)
        if (!accounts.some((account) => account.providerId === providerId))
          return undefined
        // Подія без значень: лише ідентифікатор провайдера; не з транзакції
        journal().host(
          "host.oauth-link-refused",
          "warn",
          { attributes: { provider_id: providerId } },
          undefined,
          ctx.request
        )
        return {
          error: "oauth_provider_already_linked",
          errorDescription:
            "The user already has an account of this provider. Implicit linking never adds a second one; sign in with the account that is already linked. (oauth_provider_already_linked)",
        }
      },
    },
    // Слот надсилання коду на адресу (Р-D5-6): маршрут без способу `email-code`
    // не існує, тож хук на ньому просто не спрацьовує
    hooks: { before: sendCodeSlot(database, now) },
    plugins: [
      anonymous(),
      ...(settings.emailCode ? [emailCodePlugin(settings, secret, mail)] : []),
    ],
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: { "/sign-in/email": { window: 60, max: 5 } },
    },
    advanced: {
      // Серверний entry ставить цей заголовок сам (адреса сокета чи довіреного
      // проксі); без нього лічильник був би один на всіх клієнтів
      ipAddress: { ipAddressHeaders: ["x-simetra-client-ip"] },
      database: { generateId: "uuid" },
      useSecureCookies: origin.startsWith("https://"),
      defaultCookieAttributes: {
        httpOnly: true,
        // Правило `docs/architecture/data-read.md` «Інваріанти безпеки»
        // спирається на Lax.
        sameSite: "lax",
        secure: origin.startsWith("https://"),
      },
      // Лист коду йде після відповіді (`runInBackgroundOrAwait`,
      // `context/create-context.mjs`)
      backgroundTasks: { handler: defer },
    },
  } satisfies BetterAuthOptions
  // Анонімного входу серед відкритих немає, доки немає екрана гостя:
  // endpoint без екрана лише плодить рядки `better_auth.user`
  return { ...options, disabledPaths: closedAuthPaths(options) }
}

function createAuth() {
  return betterAuth(
    authOptions(
      getAuthPool(),
      appOrigin(),
      authSecret(),
      authSettings(),
      mailTransport()
    )
  )
}

let auth: ReturnType<typeof createAuth> | undefined

/** Екземпляр Better Auth: ліниво, один на процес. */
export function getAuth(): ReturnType<typeof createAuth> {
  auth ??= createAuth()
  return auth
}

type GetSession = (args: {
  headers: Headers
  query?: { disableRefresh: true }
}) => Promise<{
  user: {
    id: string
    name?: string
    email?: string
    isAnonymous?: boolean | null
  }
} | null>

/** Claims сесії застосунку; `sub` — UUID користувача нижнім регістром. */
export type AppClaims = { sub: string; is_anonymous: boolean }

/**
 * Сесія сторінки. `user` — для рамки й стоїть окремо від claims: ті йдуть у
 * базу, а їхня схема зайвого поля не відмовить.
 */
export interface PageSession {
  claims: AppClaims
  user: FrameUser | undefined
}

/** Options of a session read. */
export interface VerifySessionOptions {
  /**
   * Read the session without extending it (no database write, no
   * `Set-Cookie`): for a request admitted without the origin rule.
   */
  disableRefresh?: boolean
}

/**
 * Адаптер сесії → claims (шаблон host-а «Сесія й claims»); `sub` — нижнім
 * регістром.
 */
export function createReadSession(getSession: GetSession) {
  return async (
    headers: Headers,
    options?: VerifySessionOptions
  ): Promise<PageSession | null> => {
    const session = await getSession(
      options?.disableRefresh === true
        ? { headers, query: { disableRefresh: true } }
        : { headers }
    )
    if (session === null) return null
    const sub = session.user.id.toLowerCase()
    return {
      claims: {
        sub,
        // Завжди булеве: сесію без claim анонімності сервер відмовляє
        is_anonymous: session.user.isAnonymous === true,
      },
      user: sessionUser(sub, session.user),
    }
  }
}

/** Лише claims того самого читання: усе, що судить запит, імені не бачить. */
export function createVerifySession(getSession: GetSession) {
  const read = createReadSession(getSession)
  return async (
    headers: Headers,
    options?: VerifySessionOptions
  ): Promise<AppClaims | null> => (await read(headers, options))?.claims ?? null
}

/** Сесія запиту сторінки: claims і людина одним читанням. */
export function readSession(headers: Headers): Promise<PageSession | null> {
  return createReadSession((args) => getAuth().api.getSession(args))(headers)
}

export function verifySession(
  headers: Headers,
  options?: VerifySessionOptions
): Promise<AppClaims | null> {
  return createVerifySession((args) => getAuth().api.getSession(args))(
    headers,
    options
  )
}
