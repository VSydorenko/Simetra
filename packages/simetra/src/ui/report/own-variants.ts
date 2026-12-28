import {
  createElement,
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import {
  useCanEach,
  useDataRuntime,
  useIsReportOpen,
  type ReportChoice,
  type ReportStart,
} from "simetra/data/react"
import {
  filterFields,
  fittingReportChoice,
  reportLookOf,
  reportNodes,
  reportVariantSettings,
  reportWritten,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type Filter,
  type FittingReportChoice,
  type ReportLook,
  type ReportOwnVariant,
  type ReportSettings,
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
  /**
   * `key` — of the new document, one for the whole dialog; `choice` — what is
   * saved when it is not the one on the screen.
   */
  | {
      readonly about: "create"
      readonly key: string
      readonly choice?: ReportChoice | undefined
    }
  | { readonly about: "rename" | "remove" }
  /** `of` was changed elsewhere; `choice` — what could not be saved over it. */
  | {
      readonly about: "conflict"
      readonly of: Pick<ReportOwnVariant, "id" | "name">
      readonly choice: ReportChoice
    }

/** Why the variant of the person is not on the screen any more. */
export type OwnVariantLoss = "deleted" | "default-gone" | "default-unread"

/** The saved variants of the person over one open report. */
export interface OwnVariants {
  /**
   * The person may keep variants: the application has the object for them and the
   * role lets create. Without it there is no list and no actions.
   */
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
        readonly isNewer: boolean
        readonly failed?: Unread
      }
    | undefined
  /** Why the body of `current` could not be read: there is nothing to save over. */
  readonly unread: Unread | undefined
  /**
   * Opens a saved variant. The one the report stands on comes back whole but the
   * period, which is the choice of the person; `isNewer` — the period too.
   */
  open(this: void, id: string, name: string, isNewer?: boolean): void
  /** Nothing is being opened any more: the person pressed something else. */
  cancelOpening(this: void): void
  /** Another variant was chosen: what was said of the one before is over. */
  leave(this: void): void
  /** The person has chosen a variant here: the notes of the opening are over. */
  readonly hasChosen: boolean
  readonly question: OwnVariantQuestion | undefined
  ask(this: void, about: "create" | "rename" | "remove"): void
  /** Closes the question without an answer. */
  dismiss(this: void): void
  /** The two answers to a conflict. */
  openNewer(this: void): void
  saveAsNew(this: void): void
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

/** The look with nothing left to take from the variant. */
const wholeLook = (
  report: Pick<CatalogEntryReport, "measures">,
  variant: Variant,
  choice: ReportChoice
): Required<ReportLook> => ({
  ...reportLookOf(variant, choice.look),
  screen: screenOf(report, variant, choice),
})

/** What is saved: a whole copy, whatever the variant it was made from says later. */
export function ownVariantBody(
  report: Pick<CatalogEntryReport, "measures">,
  variant: Variant,
  { settings, off = [], look }: ReportChoice,
  nameOf: (id: string) => string | undefined
): ReportVariantBody {
  const { parts } = settings
  const written = reportWritten(settings)
  const whole = wholeLook(report, variant, { settings, off, look })
  const ids = new Set([
    ...written.flatMap(({ measures = [], order = [] }) => [
      ...measures,
      ...order.map(({ by }) => by),
    ]),
    ...parts.flatMap(({ rows, cols }) =>
      [...reportNodes(rows), ...reportNodes(cols)].map(
        ({ chain }) => chain.at(-1)!.field
      )
    ),
    ...[
      ...written.flatMap(({ filters = [] }) => filters),
      ...parts.flatMap((part) => part.off ?? []),
      ...off,
    ].flatMap(({ where }) => filterFields(where as Filter)),
    ...whole.screen,
    ...whole.format.map(({ when }) => when.attribute),
  ])
  return {
    ...{ kind: KIND, format: 1, settings },
    ...(off.length === 0 ? {} : { off: [...off] }),
    look: whole,
    names: Object.fromEntries(
      // Чого вже ніхто не назве, те без назви: ключ людині нічого не каже.
      [...ids].flatMap((id) => {
        const name = nameOf(id)
        return name === undefined ? [] : [[id, name]]
      })
    ),
  } as ReportVariantBody
}

const contentOf = ({ settings, off = [], look }: ReportVariantBody) =>
  canonical([settings, off, look])

/** What the open report gives to its saved variants. */
export interface OwnVariantsInput {
  /** The open report of the place; another one shares nothing with it. */
  readonly instance: string | null
  readonly entry: CatalogEntryReport
  readonly columns: ReadonlyMap<string, CatalogEntryAttribute>
  readonly choice: ReportChoice
  /** The declared variant the settings name. */
  readonly declared: Variant
  /** The settings with the titles of the parts as the person sees them. */
  readonly titled: (settings: ReportSettings) => ReportSettings
  /** The title by the declaration of today. */
  readonly nameOf: (id: string) => string | undefined
  /** `false` — a date of the period is not finished: nothing is saved. */
  isDateReady(): boolean
  /**
   * Stands the report on the choice. `opened` — another variant, and it is formed;
   * `again` — the same one, so an unfinished date holds the forming back.
   */
  take(choice: ReportChoice, how: "kept" | "opened" | "again"): void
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
  const { instance, entry, columns, choice, declared, nameOf, titled } = input
  const { own } = choice
  const runtime = useDataRuntime()
  // Інша людина в тій самій вкладці й інший екземпляр починають з порожнього.
  const place = [runtime, instance] as const
  const fields = useDocumentFields()
  // Переліком: без об'єкта питати ні про що.
  const [right] = useCanEach(
    "create",
    fields ? [{ object: fields.object }] : []
  )
  const canCreate =
    fields !== undefined && right !== "denied" && right !== "awaiting-snapshot"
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
  // Дія чекає сервера, а вибране тим часом міняється: відповідь бере останнє.
  const now = { ...input, variant, runtime }
  const latest = useRef(now)
  latest.current = now

  const NO_ITEMS = useMemo((): readonly DocumentItem[] => [], [])
  const [items, setItems] = useStateOf([runtime], NO_ITEMS)
  const [byDefault, setByDefault] = useStateOf<
    DefaultVariantChoice | undefined
  >([runtime], undefined)
  const [opening, setOpening] = useStateOf<OwnVariants["opening"]>(
    place,
    undefined
  )
  const [question, setQuestion] = useStateOf<OwnVariantQuestion | undefined>(
    place,
    undefined
  )
  const [isBusy, setBusy] = useStateOf(place, false)
  const [error, setError] = useStateOf<SettingsError | undefined>(
    place,
    undefined
  )
  const [loss, setLoss] = useStateOf<OwnVariantLoss | undefined>(
    place,
    undefined
  )
  const [hasChosen, setChosen] = useStateOf(place, false)
  /**
   * Діє останній натиск: `opening` — черга відкриттів, `variant` — котрий за
   * ліком варіант людина вибрала. Відповідь із минулої черги вже нічия.
   */
  const turn = useRef({ opening: 0, variant: 0 })
  useEffect(
    () => () => {
      turn.current.opening++
      turn.current.variant++
      queued.current = undefined
    },
    [runtime, instance]
  )

  const running = useRef<Promise<unknown>>(undefined)
  const shown = useRef({ question })
  shown.current = { question }
  /** Питання, яке чекає, доки людина закриє своє вікно. */
  const queued = useRef<OwnVariantQuestion>(undefined)

  const cancelOpening = () => {
    turn.current.opening++
    setOpening(undefined)
    setError(undefined)
  }
  const leave = () => {
    cancelOpening()
    turn.current.variant++
    setLoss(undefined)
    setChosen(true)
  }
  const open = async (id: string, name: string, isNewer = false) => {
    if (read === undefined) return
    cancelOpening()
    const mine = turn.current.opening
    setOpening({ id, name, isNewer })
    // Прочитане поперед власного запису, що в дорозі, лягло б потім поверх нього.
    await running.current
    if (mine !== turn.current.opening) return
    const found = await read(id)
    if (mine !== turn.current.opening) return
    if (found.state !== "ready") {
      if (found.state !== "reading")
        setOpening({ id, name, isNewer, failed: found })
      return
    }
    leave()
    const { choice: now, take } = latest.current
    const chosen = chosenOf({ id, ...found }, latest.current)
    if (isNewer || now.own?.id !== id) return take(chosen, "opened")
    const { period } = now.settings
    take({ ...chosen, settings: { ...chosen.settings, period } }, "again")
  }

  /** Повна копія: свій варіант її вже має, і назви розробника йому чужі. */
  const copyOf = ({ settings, own }: ReportChoice) =>
    own === undefined ? titled(settings) : settings
  /** Звіт стоїть на збереженому: вибране лишається, яке є на цю мить. */
  const stand = (
    { id, name }: Pick<ReportOwnVariant, "id" | "name">,
    base: SettingsBodyBase
  ) => {
    const { choice: of, variant: from, take } = latest.current
    take(
      {
        ...{ settings: copyOf(of), off: of.off },
        // Вигляд поруч зі своїм варіантом завжди повний.
        look: wholeLook(entry, from, of),
        own: { id, name, base },
      },
      "kept"
    )
  }

  /**
   * Дія над документом `of`. `content` — тіло, яке по ній має лежати: без бази у
   * відповіді його звіряють зі свіжим, і чуже поверх нього не береться.
   */
  const perform = async (
    of: Pick<ReportOwnVariant, "id" | "name">,
    sent: ReportChoice,
    content: string | undefined,
    run: () => Promise<SettingsDocumentResult<SettingsBodyBase>>,
    done: (base: SettingsBodyBase) => void
  ) => {
    const mine = latest.current.runtime
    const isGone = () => latest.current.runtime !== mine
    // Людина могла вже відкрити інше вікно: набраного в ньому дія не чіпає.
    const from = question
    const conflict = () => {
      const next = { about: "conflict", of, choice: sent } as const
      const { question: now } = shown.current
      if (now === undefined || now === from) setQuestion(next)
      else queued.current = next
    }
    setBusy(true)
    setError(undefined)
    const result = await run()
    if (isGone()) return
    if (!result.ok) {
      setBusy(false)
      if (result.error.code === "command.conflict") return conflict()
      setError(result.error)
      // Вікно назви каже відмову саме; питання місця для неї не має.
      setQuestion((asked) => (asked?.about === "remove" ? undefined : asked))
      return
    }
    let { base } = result
    if (base === undefined && content !== undefined) {
      const found = await read!(of.id)
      if (isGone()) return
      if (found.state === "ready" && contentOf(found.body) === content)
        base = found.base
      else if (found.state === "failed") setError(found.error)
      else {
        setBusy(false)
        return conflict()
      }
    }
    setBusy(false)
    setQuestion((now) => (now === from ? undefined : now))
    if (base !== undefined) done(base)
  }
  const act = (...of: Parameters<typeof perform>) =>
    void (running.current = perform(...of))
  // Назву зниклого знає лише прочитане тіло.
  const bodyOf = (of: ReportChoice) =>
    ownVariantBody(
      ...([entry, variant] as const),
      { ...of, settings: copyOf(of) },
      (id) => nameOf(id) ?? body?.names?.[id]
    )
  const isOn = (id: string) => latest.current.choice.own?.id === id

  const isAbsent = own !== undefined && opened.state === "absent"
  const removing = useRef<string>(undefined)
  useEffect(() => {
    if (!isAbsent) return
    // Видалено деінде: числа й налаштування — людини, вони лишаються.
    if (removing.current !== own.id) setLoss("deleted")
    latest.current.take(latest.current.release(), "kept")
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
  const isHeld = () => actions === undefined || isBusy
  const ask = (next: OwnVariantQuestion) => {
    setError(undefined)
    setQuestion(next)
  }
  return {
    variant,
    own: {
      ...{ canCreate, current: own, isUnsaved, reading, hasChosen },
      names: body?.names ?? {},
      // Перелік міг ще не прийти, а чинний варіант уже на екрані.
      items: !canCreate
        ? own === undefined
          ? NO_ITEMS
          : [own]
        : own === undefined || items.some(({ id }) => id === own.id)
          ? items
          : [own, ...items],
      ...{ opening, cancelOpening, leave, question, isBusy, error, loss },
      isDefault,
      unread:
        own === undefined ||
        ["ready", "reading", "absent"].includes(opened.state)
          ? undefined
          : (opened as Unread),
      open: (...of) => void open(...of),
      ask: (about) => {
        if (about !== "create") return ask({ about })
        if (!latest.current.isDateReady()) return
        ask({ about, key: crypto.randomUUID() })
      },
      dismiss: () => {
        setQuestion(queued.current)
        queued.current = undefined
        setError(undefined)
      },
      openNewer() {
        if (question?.about !== "conflict") return
        setQuestion(undefined)
        void open(question.of.id, question.of.name, true)
      },
      saveAsNew() {
        if (question?.about !== "conflict") return
        // Людина могла вже перейти на інший варіант: зберігають те, що не лягло.
        const mine = isOn(question.of.id) ? undefined : question.choice
        ask({ about: "create", key: crypto.randomUUID(), choice: mine })
      },
      save(of = choice) {
        if (own === undefined || isHeld() || !latest.current.isDateReady())
          return
        const { id, name, base } = own
        const sent = bodyOf(of)
        act(
          { id, name },
          of,
          contentOf(sent),
          () => actions!.save({ id, base, body: sent }),
          (next) => {
            // Поки зберігалось, людина могла перейти на інший варіант.
            if (isOn(id)) stand({ id, name }, next)
          }
        )
      },
      create(name) {
        if (question?.about !== "create" || isHeld()) return
        const { key, choice: aside } = question
        // Відкладене має свій період; недописана дата — вже іншого варіанта.
        if (aside === undefined && !latest.current.isDateReady()) return
        const sent = bodyOf(aside ?? choice)
        const mine = turn.current.variant
        const id = key
        act(
          { id, name },
          aside ?? choice,
          contentOf(sent),
          () => actions!.create({ key, target: entry.id, name, body: sent }),
          (base) => {
            // На екрані інший варіант, може, теж змінений: новий лише стає в перелік.
            if (aside !== undefined || mine !== turn.current.variant) return
            setLoss(undefined)
            setChosen(true)
            stand({ id, name }, base)
          }
        )
      },
      rename(name) {
        if (own === undefined || actions === undefined || isBusy) return
        const { id, base } = own
        act(
          { id, name: own.name },
          choice,
          body && contentOf(body),
          () => actions.rename({ id, base, name }),
          (next) => {
            if (isOn(id)) stand({ id, name }, next)
          }
        )
      },
      remove() {
        if (own === undefined || actions === undefined || isBusy) return
        const { id, name, base } = own
        removing.current = id
        act(
          { id, name },
          choice,
          undefined,
          async () => {
            const result = await actions.remove({ id, base })
            if (!result.ok) return result
            if (isDefault === true) void setDefault(false)
            const { take, release } = latest.current
            if (isOn(id)) take(release(), "kept")
            return { ok: true, base: undefined }
          },
          () => {}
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
                  ...{ of: runtime, value: documents, tell: setItems },
                  sameAs: (of) =>
                    JSON.stringify(of.map(({ id, name }) => [id, name])),
                }),
            }),
            createElement(DefaultVariant, {
              target: entry.id,
              children: (found) =>
                createElement(Told<DefaultVariantChoice>, {
                  ...{ of: runtime, value: found, tell: setByDefault },
                  sameAs: ({ current }) => JSON.stringify(current),
                }),
            })
          ),
  }
}

/**
 * State that belongs to `of`: with another one it starts anew, and what an answer
 * to the former one sets is dropped.
 */
function useStateOf<T>(
  of: readonly unknown[],
  initial: T
): [T, (next: T | ((now: T) => T)) => void] {
  const [held, setHeld] = useState({ of, value: initial })
  const latest = useRef(of)
  latest.current = of
  const isSame = (a: readonly unknown[], b: readonly unknown[]) =>
    a.every((one, i) => one === b[i])
  const set = (next: T | ((now: T) => T)) => {
    setHeld((now) => {
      // Відповідь колишньому `of` міняє його стан, доки він ще тут, а чужого — ні.
      if (!isSame(of, latest.current) && !isSame(of, now.of)) return now
      const value = isSame(now.of, of) ? now.value : initial
      return {
        of,
        value:
          typeof next === "function" ? (next as (now: T) => T)(value) : next,
      }
    })
  }
  return [isSame(held.of, of) ? held.value : initial, set]
}

/** Каже знайдене екранові: перелік читає лише компонент, а потрібен він усім. */
function Told<T>(props: {
  /** Чиє знайдене: іншій людині те саме значення кажуть знову. */
  of: unknown
  value: T
  sameAs(value: T): string
  tell(value: T): void
}): null {
  const { of, value, sameAs, tell } = props
  // Лише нове знайдене: функція в кожному кадрі інша.
  useEffect(() => void tell(value), [of, sameAs(value)])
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
 * One that is open already is ready at once.
 */
export function useOpeningVariant(
  {
    entry,
    columns,
    fixed,
  }: Pick<OwnVariantsInput, "entry" | "columns"> & {
    readonly fixed: NonNullable<ReportStart["fixed"]>
  },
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
  const runtime = useDataRuntime()
  const isOpen = useIsReportOpen()
  // Тотожність екземпляра — як у сховищі.
  const place = [runtime, instance, entry.id, JSON.stringify(fixed)] as const
  const [found, setFound] = useStateOf<
    { initial?: ReportChoice; loss?: OwnVariantLoss } | undefined
  >(place, undefined)
  // Потреба — раз на екземпляр: сторінка записує вибране, і воно стає «даним».
  // Відкритий раніше вже має вибране й числа, тож не питає нічого.
  const asked = useRef<{ of: typeof place; is: boolean }>(undefined)
  if (!place.every((one, i) => one === asked.current?.of[i]))
    asked.current = {
      of: place,
      is:
        isNeeded &&
        fields !== undefined &&
        instance !== null &&
        !isOpen(entry.id, instance, fixed),
    }
  const waits = instance !== null && asked.current!.is && found === undefined
  // Перша відповідь остаточна: пізня показаного не міняє.
  const settle = (rest: { initial?: ReportChoice; loss?: OwnVariantLoss }) =>
    setFound((now) => now ?? rest)
  useEffect(() => {
    if (!waits) return
    const timer = setTimeout(
      () => settle({ loss: "default-unread" }),
      OPENING_LIMIT
    )
    return () => clearTimeout(timer)
  }, [waits, ...place])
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
  return {
    isReady: instance !== null && !waits,
    ...{ initial: found?.initial, loss: found?.loss },
    probe: waits
      ? createElement(DefaultVariant, {
          target: entry.id,
          children: (choice) =>
            createElement(Told<DefaultVariantChoice>, {
              ...{ of: runtime, value: choice },
              sameAs: ({ current }) => JSON.stringify(current),
              tell: hear as (choice: DefaultVariantChoice) => void,
            }),
        })
      : null,
  }
}
