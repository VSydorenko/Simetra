import { useRouter } from "@tanstack/react-router"
import { useState, type FormEvent } from "react"
import { Button, Notice, PageTitle, TextField } from "simetra/ui"
import { HOME_PATH } from "./demo-config"
import { EntryPage } from "./entry-page"
import type { HostScope } from "./host-scope"
import type { LoginMethods } from "./server/login-methods"
import {
  requestEmailCode,
  signIn,
  signInWithEmailCode,
  signInWithProvider,
  type ActionCode,
  type ActionResult,
} from "./session-actions"
import { texts } from "./texts"

// Власні тексти застосунку, а не таблиця наслідків платформи (UI-3а,
// Р-475а-14): жоден не каже, чи існує такий користувач
const SIGN_IN_TEXTS = {
  "command.forbidden": texts.signInForbidden,
  "command.rate-limited": texts.signInRateLimited,
  "command.internal": texts.signInFault,
} as const satisfies Record<ActionCode, string>

/** Відмова входу: людині — текст, коду лишається місце в атрибуті. */
export function SignInRefusal({ code }: { code: ActionCode }) {
  return (
    <Notice tone="danger">
      <p role="alert" data-simetra-error={code}>
        {SIGN_IN_TEXTS[code]}
      </p>
    </Notice>
  )
}

/**
 * Форма входу: доступна й із живою сесією (без перенаправлення), бо вхід
 * іншого користувача поверх живої сесії — окремий випадок, який host мусить
 * витримати. Показує лише ввімкнені способи.
 */
export function LoginView({
  scope,
  methods,
}: {
  scope: HostScope
  methods: LoginMethods
}) {
  const router = useRouter()
  const [error, setError] = useState<ActionCode | undefined>()
  // Натиснута дія: вона зайнята, а решта вимкнена
  const [pending, setPending] = useState<string | undefined>()
  // Адреса, на яку надіслано код: `undefined` — перший крок
  const [codeFor, setCodeFor] = useState<string | undefined>()

  async function run(
    name: string,
    action: () => Promise<ActionResult>
  ): Promise<boolean> {
    setPending(name)
    const result = await action()
    setPending(undefined)
    setError(result.ok ? undefined : result.code)
    return result.ok
  }

  const stateOf = (name: string) => ({
    busy: pending === name,
    disabled: pending !== undefined,
  })

  async function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const ok = await run("password", () =>
      signIn(
        scope,
        String(form.get("email") ?? ""),
        String(form.get("password") ?? "")
      )
    )
    if (ok) await router.navigate({ to: HOME_PATH })
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    if (codeFor === undefined) {
      const email = String(form.get("email") ?? "")
      if (await run("email-code", () => requestEmailCode(email)))
        setCodeFor(email)
      return
    }
    const ok = await run("email-code", () =>
      signInWithEmailCode(scope, codeFor, String(form.get("code") ?? ""))
    )
    if (ok) await router.navigate({ to: HOME_PATH })
  }

  return (
    <EntryPage region="login">
      <PageTitle>{texts.signIn}</PageTitle>
      {!methods.password ? null : (
        <form
          data-method="password"
          method="post"
          onSubmit={(event) => void submitPassword(event)}
        >
          <TextField
            label={texts.email}
            name="email"
            type="email"
            autoComplete="username"
            required
          />
          <TextField
            label={texts.password}
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
          <Button type="submit" variant="primary" {...stateOf("password")}>
            {texts.signIn}
          </Button>
        </form>
      )}
      {!methods.emailCode ? null : (
        <form
          data-method="email-code"
          method="post"
          onSubmit={(event) => void submitCode(event)}
        >
          {/* Різні `key`: інакше React лишив би той самий елемент, і поле коду
              відкрилося б з адресою. Новий елемент сам забирає фокус */}
          {codeFor === undefined ? (
            <TextField
              key="email"
              label={texts.email}
              name="email"
              type="email"
              autoComplete="email"
              required
            />
          ) : (
            <TextField
              key="code"
              autoFocus
              label={texts.code}
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
          )}
          <Button type="submit" variant="primary" {...stateOf("email-code")}>
            {codeFor === undefined ? texts.sendCode : texts.signInWithCode}
          </Button>
        </form>
      )}
      {methods.providers.map((provider) => (
        <Button
          key={provider}
          data-provider={provider}
          {...stateOf(provider)}
          onClick={() => void run(provider, () => signInWithProvider(provider))}
        >
          {texts.signInWith(provider)}
        </Button>
      ))}
      {error === undefined ? null : <SignInRefusal code={error} />}
    </EntryPage>
  )
}
