import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import type { UseRowsResult } from "simetra/data/react"
import { isAboutAnother, type MetadataRef } from "simetra/model"
import {
  offersReadRetry,
  type consequenceText,
  type MessageKey,
} from "simetra/ui/model"
import { useTexts } from "../messages"
import { RefusalText } from "../refusal"
import { Button } from "./button"
import { NoticeBand, stateTone, type NoticeTone } from "./notice"

/** What the status reads from `useRows` and `useRow` alike. */
export type HostStatusView = Pick<
  UseRowsResult,
  "status" | "error" | "reason" | "isStale" | "refresh"
>

type Refusal = Parameters<typeof consequenceText>[0]

/**
 * The read state of a host: two live regions that are always in the DOM, the
 * polite one for the state and the assertive one for the security exception
 * and a refusal without a field. The buttons stand outside them.
 */
export function HostStatus(props: {
  view: HostStatusView
  /**
   * «The data changed»: the host passes it while there is something to
   * re-read; the label names what changed. Not shown beside «Retry», which
   * re-reads the same.
   */
  dataRefresh?: { readonly label: MessageKey; onClick(): void }
  /** What to say of a read error instead of the common text. */
  readErrorText?: MessageKey | undefined
  refusal?: Refusal
  /** The object of the form that sent the refused write. */
  refusalObject?: MetadataRef
  /** The title of the field the refusal is about, when the field cannot say it. */
  refusalField?: string
  /** What the refusal means here, said before it. */
  refusalLead?: MessageKey
  /** What exactly the refusal is about, said after it. */
  refusalDetail?: ReactNode
  /** The detail says it all: it stands instead of the text of the refusal. */
  refusalDetailAlone?: boolean
  /** What stands under the refusal in its band but is not announced with it. */
  refusalBelow?: ReactNode
  /** The host's own actions about the refusal. */
  refusalActions?: ReactNode
  /** `false` — no button that copies the code of the refusal. */
  refusalCode?: boolean
  /** The host's own text of the state, said with it. */
  note?: ReactNode
  /**
   * The band under the host's text; without it the text stands on its own. A
   * read error and an incompatible client set their own; the client shows
   * neither the host's text nor its actions, only the update and a reload.
   */
  tone?: NoticeTone
  /** The host's own actions. */
  actions?: ReactNode
}): ReactElement {
  const { view, refusal, dataRefresh } = props
  const { message } = useTexts()
  // Виняток безпеки закриває все інше: ні тексту хоста, ні його дій, ні
  // відмови запису, чиї дані вже приховано.
  const purged = view.status === "purged"
  const readError = view.status === "error" ? view.error : undefined
  // `isStale` хука — несумісний клієнт (`docs/architecture/client-data.md`
  // «Звірка сумісності й контракт сесії»), не застарілість рядка. Він нічого не
  // читає, тож решта тексту й дій про читання — наслідки цього самого факту.
  const outdated = view.isStale && !purged
  const shownRefusal = purged ? undefined : refusal
  const action = (key: MessageKey, onClick: () => void) =>
    createElement(Button, { onClick }, message(key))
  // Перезавантаження скидає стан сторінки цілком: після винятку безпеки в
  // пам'яті не лишається нічого від попередньої сесії, а несумісний клієнт дістає
  // нову збірку. Правку в картці береже її сторож виходу: браузер питає сам.
  const reload = () =>
    action("action.reloadPage", () => window.location.reload())

  return createElement(
    "div",
    { className: "simetra-status" },
    createElement(NoticeBand, {
      tone: purged
        ? undefined
        : outdated
          ? "warning"
          : readError !== undefined
            ? "danger"
            : props.tone,
      code: outdated ? undefined : readError?.code,
      // Живі регіони стоять у DOM завжди: скринрідер оголошує зміну вмісту
      // наявного регіону, а не щойно вставлений регіон.
      children: createElement(
        "div",
        { "aria-live": "polite", "data-status": "status" },
        outdated
          ? createElement(
              "span",
              { "data-app": "update-required", "data-error": readError?.code },
              message("app.updateRequired")
            )
          : createElement(
              Fragment,
              null,
              view.status === "loading" ? message("state.loading") : null,
              view.status === "refreshing" ? message("state.refreshing") : null,
              purged ? null : props.note,
              readError === undefined
                ? null
                : createElement(
                    "span",
                    { "data-error": readError.code },
                    props.readErrorText === undefined
                      ? createElement(RefusalText, { error: readError })
                      : message(props.readErrorText)
                  )
            )
      ),
      actions: outdated
        ? reload()
        : createElement(
            Fragment,
            null,
            offersReadRetry(view) ? action("action.retry", view.refresh) : null,
            // Прочитати далі може лише нова збірка: повтор дав би те саме.
            readError?.code === "command.stale-client" ? reload() : null,
            purged ? null : props.actions,
            // «Повторити» вже перечитує те саме: другої такої кнопки поруч немає.
            purged || offersReadRetry(view) || dataRefresh === undefined
              ? null
              : action(dataRefresh.label, dataRefresh.onClick)
          ),
    }),
    createElement(NoticeBand, {
      tone:
        shownRefusal !== undefined
          ? stateTone(
              // Чужий конфлікт людині вирішувати нічим: це звичайна відмова.
              shownRefusal.code === "command.conflict" &&
                !isAboutAnother(shownRefusal.object, props.refusalObject)
                ? "conflict"
                : "failed"
            )
          : purged
            ? "danger"
            : undefined,
      code: props.refusalCode === false ? undefined : shownRefusal?.code,
      children: createElement(
        Fragment,
        null,
        createElement(
          "div",
          {
            "aria-live": "assertive",
            "data-status": "security",
            "data-reason": purged ? view.reason : undefined,
          },
          purged ? message("state.purged") : null,
          shownRefusal === undefined
            ? null
            : createElement(
                "span",
                { "data-save-error": shownRefusal.code },
                props.refusalLead === undefined
                  ? null
                  : `${message(props.refusalLead)} `,
                props.refusalField === undefined
                  ? null
                  : `${props.refusalField}: `,
                props.refusalDetailAlone
                  ? null
                  : createElement(RefusalText, {
                      error: shownRefusal,
                      object: props.refusalObject,
                    }),
                props.refusalDetail && !props.refusalDetailAlone ? " " : null,
                props.refusalDetail
              )
        ),
        purged ? null : props.refusalBelow
      ),
      actions: purged ? reload() : (props.refusalActions ?? null),
    })
  )
}
