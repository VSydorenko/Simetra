import { useState } from "react"
import { Button, Notice, PageTitle, RefusalText } from "simetra/ui"
import { errorCodeOf } from "simetra/ui/model"
import { acceptFromFragment, type AcceptResult } from "./accept-invitation"
import { EntryPage } from "./entry-page"
import { texts } from "./texts"
import { acceptInvitationFn } from "./server/invitation-fn"

/**
 * Відмова прийняття: текст наслідку, де доля `unknown` чи `applied` старша за
 * код, — порада коду «спробуйте ще раз» тоді дала б дубль.
 */
export function InvitationRefusal({
  refusal,
}: {
  refusal: Pick<Extract<AcceptResult, { ok: false }>, "code" | "fate">
}) {
  const { code, fate } = refusal
  return (
    <Notice tone="danger" code={code}>
      <p role="alert">
        <RefusalText error={{ code: errorCodeOf(code), fate }} />
      </p>
    </Notice>
  )
}

/**
 * Сторінка прийняття запрошення. Секрет у фрагменті адреси читається лише
 * після натискання кнопки (спека запрошень §5): відкриття посилання, префетч чи попередній
 * перегляд пошти нічого не приймають.
 */
export function AcceptInvitationView({
  accept = () =>
    acceptFromFragment({
      hash: () => window.location.hash,
      call: (request) => acceptInvitationFn(request),
      clearFragment: () =>
        window.history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search
        ),
    }),
}: {
  accept?: () => Promise<AcceptResult>
}) {
  const [result, setResult] = useState<AcceptResult | undefined>()
  const [busy, setBusy] = useState(false)

  async function onAccept() {
    setBusy(true)
    setResult(await accept())
    setBusy(false)
  }

  return (
    <EntryPage>
      <PageTitle>{texts.invitation}</PageTitle>
      <h2>{texts.invitation}</h2>
      {result?.ok === true ? (
        <p data-accepted>{texts.invitationAccepted}</p>
      ) : (
        <>
          <Button variant="primary" busy={busy} onClick={() => void onAccept()}>
            {texts.acceptInvitation}
          </Button>
          {result !== undefined && <InvitationRefusal refusal={result} />}
        </>
      )}
    </EntryPage>
  )
}
