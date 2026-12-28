import {
  createElement,
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useCanEach, type ReportChoice } from "simetra/data/react"
import {
  filterFields,
  fittingReportChoice,
  reportLookOf,
  reportVariantSettings,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type Filter,
  type FittingReportChoice,
  type ReportLook,
  type ReportOwnVariant,
  type ReportVariantBody,
} from "simetra/model"
import type { SettingsDocumentResult } from "../settings/actions"
import {
  DefaultVariant,
  type DefaultVariantChoice,
} from "../settings/default-variant"
import type {
  DocumentItem,
  SettingsBodyBase,
  SettingsDocument,
  SettingsError,
} from "../settings/documents"
import {
  SettingsDocuments,
  useDocumentFields,
  useDocumentReader,
  useSettingsDocument,
  useSettingsDocumentActions,
} from "../settings/settings-documents"
import { canonical, screenOf } from "./screen-filters"

/*
 * Свій варіант людини у відкритому звіті: який чинний, з чим його порівняти, як
 * відкрити, зберегти, перейменувати й видалити. Документ тримає порт особистих
 * налаштувань; тут лише те, що знає звіт.
 */

type Variant = CatalogEntryReport["variants"][number]
type Unread = Exclude<
  SettingsDocument<"reportVariant">,
  { state: "ready" | "reading" }
>

const KIND = "reportVariant"

/** What the person is asked about their variant. */
export type OwnVariantQuestion =
  /** `key` — of the new document, one for the whole dialog. */
  | { readonly about: "create"; readonly key: string }
  | { readonly about: "rename" | "remove" | "conflict" }

/** Why the variant of the person is not on the screen any more. */
export type OwnVariantLoss = "deleted" | "default-gone" | "default-unread"

/** The saved variants of the person over one open report. */
export interface OwnVariants {
  /** The person may save variants: the application keeps them, the role lets. */
  readonly canCreate: boolean
  /** The one the report stands on. */
  readonly current: ReportOwnVariant | undefined
  /** What stands on the screen is not what is saved in `current`. */
  readonly isUnsaved: boolean
  /** What the report no longer has, of the saved body; the names are of it too. */
  readonly reading: FittingReportChoice | undefined
  readonly names: Readonly<Record<string, string>>
  readonly items: readonly Pick<DocumentItem, "id" | "name">[]
  /** The one being opened; `failed` — why it could not be. */
  readonly opening:
    | {
        readonly id: string
        readonly name: string
        readonly failed?: Unread
      }
    | undefined
  open(this: void, id: string, name: string): void
  /** Nothing is being opened any more: something else was chosen. */
  cancelOpening(this: void): void
  readonly question: OwnVariantQuestion | undefined
  ask(this: void, about: OwnVariantQuestion["about"]): void
  /** Closes the question without an answer. */
  dismiss(this: void): void
  /** An action is under way, or the last one was refused. */
  readonly isBusy: boolean
  readonly error: SettingsError | undefined
  /** Saves what is chosen, or `choice`, over `current`. */
  save(this: void, choice?: ReportChoice): void
  /** Saves what is chosen as a new variant and stands on it. */
  create(this: void, name: string): void
  rename(this: void, name: string): void
  remove(this: void): void
  /** Whether `current` opens by default; `undefined` — not known yet. */
  readonly isDefault: boolean | undefined
  toggleDefault(this: void): void
  readonly loss: OwnVariantLoss | undefined
}

/** The variant of the person in the shape of a declared one. */
export function asVariant(
  { name }: { readonly name: string },
  {
    settings: { variant: id, ...body },
    look,
  }: { settings: ReportChoice["settings"]; look: Required<ReportLook> }
): Variant {
  // Умови налаштувань і каталогу різняться лише точністю типу значення.
  return { id, name, ...body, ...look } as Variant
}

/** What is saved: a whole copy, whatever the variant it was made from says later. */
export function ownVariantBody(
  variant: Variant,
  { settings, off = [], look }: ReportChoice,
  nameOf: (id: string) => string
): ReportVariantBody {
  const { parts, measures, filters = [], order = [] } = settings
  const whole = {
    ...reportLookOf(variant, look),
    screen: screenOf(variant, { settings, off, look }),
  }
  const ids = new Set([
    ...measures,
    ...parts.flatMap(({ rows, cols = [], measures: own = [] }) => [
      ...own,
      ...[...rows, ...cols].flatMap(({ groups }) =>
        groups.map(({ field }) => field)
      ),
    ]),
    ...[...filters, ...off].flatMap(({ where }) =>
      filterFields(where as Filter)
    ),
    ...order.map(({ by }) => by),
    ...whole.screen,
    ...whole.format.map(({ when }) => when.attribute),
  ])
  return {
    ...{ kind: KIND, format: 1, settings },
    ...(off.length === 0 ? {} : { off: [...off] }),
    look: whole,
    names: Object.fromEntries([...ids].map((id) => [id, nameOf(id)])),
  } as ReportVariantBody
}

const contentOf = ({ settings, off = [], look }: ReportVariantBody) =>
  canonical([settings, off, look])

/** What the open report gives to its saved variants. */
export interface OwnVariantsInput {
  readonly entry: CatalogEntryReport
  readonly columns: ReadonlyMap<string, CatalogEntryAttribute>
  readonly choice: ReportChoice
  /** The declared variant the settings name. */
  readonly declared: Variant
  readonly nameOf: (id: string) => string
  /** Stands the report on the choice; `form` — and forms it. */
  take(choice: ReportChoice, form: boolean): void
  /** The choice without `own`, its look by the declared variant. */
  release(): ReportChoice
}

/**
 * The state of {@link OwnVariants}, the variant to compare the choice with, and
 * `probe` — what reads the lists while it is drawn.
 */
export function useOwnVariants(input: OwnVariantsInput): {
  readonly own: OwnVariants
  readonly variant: Variant
  readonly probe: ReactElement | null
} {
  const { entry, columns, choice, declared, nameOf } = input
  const { own } = choice
  // Дія чекає сервера, а вибране тим часом міняється: відповідь бере останнє.
  const latest = useRef(input)
  latest.current = input
  const fields = useDocumentFields()
  // Переліком: без об'єкта питати ні про що.
  const [right] = useCanEach(
    "create",
    fields ? [{ object: fields.object }] : []
  )
  const actions = useSettingsDocumentActions()
  const read = useDocumentReader(KIND)
  const opened = useSettingsDocument({ kind: KIND, id: own?.id ?? null })
  const body = opened.state === "ready" ? opened.body : undefined
  const reading = useMemo(
    () => body && fittingReportChoice(entry, columns, body),
    [body, entry, columns]
  )
  const variant = useMemo(
    () =>
      own === undefined
        ? declared
        : asVariant(
            own,
            reading === undefined
              ? // Тіла ще не прочитано: порівняти ні з чим, і змін не названо.
                {
                  settings: choice.settings,
                  look: reportLookOf(declared, choice.look),
                }
              : {
                  settings: reading.settings,
                  look: reading.look as Required<ReportLook>,
                }
          ),
    [own, declared, reading, reading === undefined ? choice : undefined]
  )

  const [items, setItems] = useState<readonly DocumentItem[]>([])
  const [byDefault, setByDefault] = useState<DefaultVariantChoice>()
  const [opening, setOpening] = useState<OwnVariants["opening"]>()
  const [question, setQuestion] = useState<OwnVariantQuestion>()
  const [isBusy, setBusy] = useState(false)
  const [error, setError] = useState<SettingsError>()
  const [loss, setLoss] = useState<OwnVariantLoss>()
  // Діє останній натиск: попереднє відкриття своєї відповіді вже не бере.
  const turn = useRef(0)
  useEffect(() => () => void turn.current++, [])

  const cancelOpening = () => {
    turn.current++
    setOpening(undefined)
    setLoss(undefined)
    setError(undefined)
  }
  const open = async (id: string, name: string) => {
    if (read === undefined) return
    cancelOpening()
    const mine = turn.current
    setOpening({ id, name })
    const found = await read(id)
    if (mine !== turn.current) return
    if (found.state !== "ready") {
      if (found.state !== "reading") setOpening({ id, name, failed: found })
      return
    }
    setOpening(undefined)
    latest.current.take(chosenOf({ id, ...found }, latest.current), true)
  }

  /** Чинним стає збережене; без бази його ще раз читають. */
  const stand = (
    { id, name }: Pick<ReportOwnVariant, "id" | "name">,
    base: SettingsBodyBase | undefined,
    saved?: ReportChoice
  ) => {
    if (base === undefined) return void open(id, name)
    const { choice: now, take, declared: of } = latest.current
    const { settings, off } = now
    take(
      {
        ...{ settings, off },
        // Вигляд свого варіанта — завжди повний: його нема з чого домалювати.
        look: saved?.look ?? reportLookOf(of, now.look),
        own: { id, name, base },
      },
      false
    )
  }

  const act = async (
    run: () => Promise<SettingsDocumentResult<SettingsBodyBase>>,
    done: (base: SettingsBodyBase | undefined) => void
  ) => {
    setBusy(true)
    setError(undefined)
    const result = await run()
    setBusy(false)
    if (result.ok) {
      setQuestion(undefined)
      return done(result.base)
    }
    if (result.error.code === "command.conflict")
      return setQuestion({ about: "conflict" })
    setError(result.error)
  }
  const bodyOf = (of: ReportChoice) => ownVariantBody(variant, of, nameOf)

  const isAbsent = own !== undefined && opened.state === "absent"
  const removing = useRef<string>(undefined)
  useEffect(() => {
    if (!isAbsent) return
    // Видалено деінде: числа й налаштування — людини, вони лишаються.
    if (removing.current !== own.id) setLoss("deleted")
    latest.current.take(latest.current.release(), false)
  }, [isAbsent, own?.id])

  const current = byDefault?.current
  const isDefault =
    own === undefined || current === undefined || current.state === "reading"
      ? undefined
      : current.state === "ready" && current.variant === own.id
  const setDefault = async (is: boolean) => {
    if (byDefault?.available !== true) return
    const answer = await (is ? byDefault.set(own!.id) : byDefault.clear())
    if (!answer.ok) setError(answer.error)
  }

  const isUnsaved =
    body !== undefined && contentOf(bodyOf(choice)) !== contentOf(body)
  return {
    variant,
    own: {
      canCreate:
        fields !== undefined &&
        right !== "denied" &&
        right !== "awaiting-snapshot",
      ...{ current: own, isUnsaved, reading, names: body?.names ?? {} },
      // Перелік міг ще не прийти, а чинний варіант уже на екрані.
      items:
        own === undefined || items.some(({ id }) => id === own.id)
          ? items
          : [own, ...items],
      ...{ opening, cancelOpening, question, isBusy, error, loss, isDefault },
      open: (id, name) => void open(id, name),
      ask: (about) => {
        setError(undefined)
        setQuestion(
          about === "create" ? { about, key: crypto.randomUUID() } : { about }
        )
      },
      dismiss: () => {
        setQuestion(undefined)
        setError(undefined)
      },
      save(of = choice) {
        if (own === undefined || actions === undefined || isBusy) return
        const { id, base } = own
        void act(
          () => actions.save({ id, base, body: bodyOf(of) }),
          (next) => {
            // Поки зберігалось, людина могла перейти на інший варіант.
            if (latest.current.choice.own?.id === id) stand(own, next)
          }
        )
      },
      create(name) {
        if (question?.about !== "create" || actions === undefined || isBusy)
          return
        const { key } = question
        const input = { key, target: entry.id, name, body: bodyOf(choice) }
        void act(
          () => actions.create(input),
          (base) =>
            stand({ id: key, name }, base, { ...choice, look: input.body.look })
        )
      },
      rename(name) {
        if (own === undefined || actions === undefined || isBusy) return
        const { id, base } = own
        void act(
          () => actions.rename({ id, base, name }),
          (next) => {
            if (latest.current.choice.own?.id === id) stand({ id, name }, next)
          }
        )
      },
      remove() {
        if (own === undefined || actions === undefined || isBusy) return
        const { id, base } = own
        removing.current = id
        void act(
          async () => {
            const result = await actions.remove({ id, base })
            return result.ok ? { ok: true, base: undefined } : result
          },
          () => {
            if (isDefault === true) void setDefault(false)
            const { choice: now, take, release } = latest.current
            if (now.own?.id === id) take(release(), false)
          }
        )
      },
      toggleDefault: () => void setDefault(isDefault !== true),
    },
    probe:
      fields === undefined
        ? null
        : createElement(
            Fragment,
            null,
            createElement(SettingsDocuments, {
              ...{ kind: KIND, target: entry.id },
              children: ({ documents }) =>
                createElement(Told<readonly DocumentItem[]>, {
                  ...{ value: documents, tell: setItems },
                  sameAs: (of) =>
                    JSON.stringify(of.map(({ id, name }) => [id, name])),
                }),
            }),
            createElement(DefaultVariant, {
              target: entry.id,
              children: (found) =>
                createElement(Told<DefaultVariantChoice>, {
                  ...{ value: found, tell: setByDefault },
                  sameAs: ({ current }) => JSON.stringify(current),
                }),
            })
          ),
  }
}

/** Каже знайдене екранові: перелік читає лише компонент, а потрібен він усім. */
function Told<T>(props: {
  value: T
  sameAs(value: T): string
  tell(value: T): void
}): null {
  const { value, sameAs, tell } = props
  // Лише нове знайдене: функція в кожному кадрі інша.
  useEffect(() => void tell(value), [sameAs(value)])
  return null
}

/** The choice a saved document gives. */
export function chosenOf(
  document: Extract<SettingsDocument<"reportVariant">, { state: "ready" }> & {
    id: string
  },
  { entry, columns }: Pick<OwnVariantsInput, "entry" | "columns">
): ReportChoice {
  const { id, name, base, body } = document
  const { settings, off, look } = fittingReportChoice(entry, columns, body)
  return { settings, off, look, own: { id, name, base } }
}

/** How long a report waits for the variant the person made the default one, ms. */
const OPENING_LIMIT = 1000

/**
 * What a new open report starts with: the default variant of the person, or the
 * first declared one with the reason. `isNeeded` — the place gives nothing itself.
 */
export function useOpeningVariant(
  { entry, columns }: Pick<OwnVariantsInput, "entry" | "columns">,
  instance: string | null,
  isNeeded: boolean
): {
  readonly isReady: boolean
  readonly initial: ReportChoice | undefined
  readonly loss: OwnVariantLoss | undefined
  readonly probe: ReactElement | null
} {
  const fields = useDocumentFields()
  const read = useDocumentReader(KIND)
  const [found, setFound] = useState<{
    of: string
    initial?: ReportChoice
    loss?: OwnVariantLoss
  }>()
  // Потреба — раз на екземпляр: сторінка записує вибране, і воно стає «даним».
  const asked = useRef<{ of: string; is: boolean }>(undefined)
  if (instance !== null && asked.current?.of !== instance)
    asked.current = { of: instance, is: isNeeded && fields !== undefined }
  const waits = instance !== null && asked.current!.is && found?.of !== instance
  const settle = (rest: { initial?: ReportChoice; loss?: OwnVariantLoss }) => {
    if (instance === null) return
    // Перша відповідь остаточна: пізня показаного не міняє.
    setFound((now) => (now?.of === instance ? now : { of: instance, ...rest }))
  }
  useEffect(() => {
    if (!waits) return
    const timer = setTimeout(
      () => settle({ loss: "default-unread" }),
      OPENING_LIMIT
    )
    return () => clearTimeout(timer)
  }, [waits, instance])
  const hear = async ({ current }: DefaultVariantChoice) => {
    if (current.state === "reading") return
    if (current.state === "failed") return settle({ loss: "default-unread" })
    if (current.state === "none")
      return settle(
        "reason" in current && current.reason ? { loss: "default-unread" } : {}
      )
    const { variant: id } = current
    const declared = entry.variants.find((one) => one.id === id)
    if (declared !== undefined)
      return settle({ initial: { settings: reportVariantSettings(declared) } })
    const document = await read!(id)
    settle(
      document.state === "ready"
        ? { initial: chosenOf({ id, ...document }, { entry, columns }) }
        : {
            loss:
              document.state === "absent" ? "default-gone" : "default-unread",
          }
    )
  }
  const mine = found?.of === instance ? found : undefined
  return {
    isReady: instance !== null && !waits,
    ...{ initial: mine?.initial, loss: mine?.loss },
    probe: waits
      ? createElement(DefaultVariant, {
          target: entry.id,
          children: (choice) =>
            createElement(Told<DefaultVariantChoice>, {
              value: choice,
              sameAs: ({ current }) => JSON.stringify(current),
              tell: hear as (choice: DefaultVariantChoice) => void,
            }),
        })
      : null,
  }
}
