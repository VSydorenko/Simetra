import {
  mutationStatus,
  onMutationStatus,
  type CardReader,
  type Mutation,
} from "simetra/data"
import { sameFieldValue, scopeFieldOf, type CatalogEntry } from "simetra/model"
import {
  draftBase,
  draftValues,
  freshDraft,
  mutationState,
  problemsOf,
  reduceDraft,
  type CardDraftState,
  type DraftBase,
  type DraftEvent,
} from "./draft"
import { atRisk } from "./exit"
import {
  existingForm,
  type ExistingForm,
  type FormAnswer,
  type FormBase,
  type FormChange,
  type FormController,
  type FormReader,
  type FormSeed,
  type FormStage,
  type FormState,
} from "./form-controller"

type Values = Readonly<Record<string, unknown>>

/** What the form of a new record creates. */
export interface NewRecordTarget {
  readonly new: true
  /** The object, as the client catalog describes it. */
  readonly entry: CatalogEntry
  /**
   * The key of the scope the record is created in. The form keeps it whatever
   * the user selects later, shows it in `values` and sends exactly it. Required
   * for an object that belongs to a scope; a scope kind root and an object
   * without a scope take none.
   */
  readonly scope?: string
}

/** How the form of a new record writes. */
export interface NewRecordWriter {
  /**
   * `update` of a data writer for the row of `key`, as an existing row does: the
   * form goes on with the row once it is read.
   */
  update(key: string, values: Values, base: FormBase): Mutation
  /**
   * `create` of a data writer; `key` goes as `options.key`, `undefined` only for
   * a scope kind root, whose key the server gives.
   */
  create(key: string | undefined, values: Values): Mutation
  /** `defaults` of a data writer: the initial values. */
  defaults(): Values
}

/** The ports of a new record. */
export interface NewRecordPorts {
  readonly target: NewRecordTarget
  /**
   * A `cardReader` of `simetra/data` for the row of `key`. The form calls it
   * once, after an attempt: before it there is nothing to read.
   */
  open(key: string): FormReader & Pick<CardReader, "reread">
  readonly writer: NewRecordWriter
}

type RowReader = ReturnType<NewRecordPorts["open"]>

/** Where the record is; the transitions are the table of the spec §5.9 «Новий запис». */
type Phase =
  | { readonly stage: "new" }
  | {
      readonly stage: "checking"
      readonly key: string
      readonly reader: RowReader
      /** The row was created for sure; otherwise the read has to tell. */
      readonly created: boolean
      /** `answered` — a read started after the attempt is applied. */
      readonly read: "reading" | "failed" | "answered"
    }
  | { readonly stage: "existing"; readonly form: ExistingForm }
  | {
      readonly stage: "final"
      readonly created: boolean
      readonly key?: string
      /** The runtime was closed or the access withdrawn: nothing is shown. */
      readonly purged?: true
    }

/** The form of a new record; once the row is read it is the form of that row. */
export function newRecord(ports: NewRecordPorts): FormController {
  const { target, open, writer } = ports
  const { entry, scope } = target
  const scopeField = scopeFieldOf(entry)
  const root = scopeField !== undefined && scopeField === entry.keyName
  const carrier = root ? undefined : scopeField
  if (carrier !== undefined && scope === undefined)
    throw new TypeError(
      `createFormController: the new record of "${entry.kind}.${entry.name}" has no scope. ` +
        "A record of an object that belongs to a scope is created in one scope, fixed when the form opens. " +
        "Pass its key as target.scope, or do not offer the form while no scope is chosen. (ui.new-record-scope-missing)"
    )
  // Один ключ на всі спроби: первинний ключ не дасть другого рядка, хоч би чим
  // скінчилась перша.
  const key: string | undefined = root ? undefined : crypto.randomUUID()
  const initial: Values = {
    ...writer.defaults(),
    ...(carrier === undefined ? {} : { [carrier]: scope }),
  }
  // Пише лише створення: після відправлення таке поле записати вже нічим.
  const fixed: ReadonlySet<string> = new Set([
    ...entry.attributes.filter((a) => !a.update).map((a) => a.name),
    ...(carrier === undefined ? [] : [carrier]),
  ])

  const attributes = new Map(entry.attributes.map((a) => [a.name, a]))

  let phase: Phase = { stage: "new" }
  let draft = freshDraft(0)
  // Що стоїть під правками: початкові значення, а після успіху — послані.
  let under = initial
  let own: Mutation | undefined
  // Відповідь власної спроби вже розібрано; доти її стан показувати рано:
  // невідома відмова на мить виглядала б як звичайна.
  let judged = true
  // Якась спроба могла записати рядок, і доказу протилежного немає.
  let unsure = false
  let attempts = 0
  /** The fields any attempt carried. */
  const everSent = new Set<string>()
  /** The version the own create left; the base of the edits made after it. */
  let created: DraftBase | undefined
  const listeners = new Set<() => void>()

  const statusNow = () => own && mutationStatus(own)
  const apply = (event: DraftEvent) => {
    draft = reduceDraft(draft, event)
  }

  let version = 0
  let last:
    { readonly by: readonly unknown[]; readonly state: FormState } | undefined
  function getState(): FormState {
    if (phase.stage === "existing") return phase.form.getState()
    const card =
      phase.stage === "checking" ? phase.reader.getSnapshot() : undefined
    const by = [
      phase,
      draft,
      version,
      statusNow(),
      card?.row?.state,
      card?.status === "purged",
    ]
    if (last === undefined || by.some((fact, i) => fact !== last!.by[i]))
      last = { by, state: stateOf(phase) }
    return last.state
  }

  let depth = 0
  let heard: FormState | undefined
  function transition<T>(run: () => T): T {
    depth++
    try {
      return run()
    } finally {
      depth--
      emit()
    }
  }
  function emit() {
    if (depth > 0 || listeners.size === 0) return
    const state = getState()
    if (state === heard) return
    heard = state
    for (const listener of [...listeners]) listener()
  }

  let unwatch: (() => void) | undefined
  let release: (() => void) | undefined
  let held: object | undefined
  // Картку тримає екран, а доки йде перевірка — вона сама: без підписника
  // відповідь читання нічого не довела б.
  function follow() {
    unwatch?.()
    unwatch =
      own === undefined || listeners.size === 0
        ? undefined
        : onMutationStatus(own, () => {
            closed()
            emit()
          })
    const next =
      phase.stage === "existing"
        ? listeners.size > 0
          ? phase.form
          : undefined
        : phase.stage === "checking" &&
            (listeners.size > 0 || phase.read === "reading")
          ? phase.reader
          : undefined
    if (next === held) return
    let after: (() => void) | undefined
    try {
      after = next?.subscribe(() => {
        look()
        emit()
      })
    } catch (error) {
      // Місця для вигляду картки немає: читання не вдалось, і людина може
      // просити його ще раз. Помилку наявного рядка дістає викликач.
      if (phase.stage !== "checking" || !isViewsLimit(error)) throw error
      return
    }
    held = next
    release?.()
    release = after
    // Без підписника картка могла застаріти: старе «прочитано» вже не доказ.
    if (
      next === undefined &&
      phase.stage === "checking" &&
      phase.read === "answered"
    )
      phase = { ...phase, read: "failed" }
  }
  function enterPhase(next: Phase) {
    phase = next
    follow()
  }
  function hold(mutation: Mutation | undefined) {
    own = mutation
    version++
    follow()
  }

  /** Takes the own refusal out of the journal: its fate is settled. */
  function forget() {
    const status = statusNow()
    hold(undefined)
    if (status === undefined) return
    if ("dismiss" in status) status.dismiss()
    else if ("cancel" in status) status.cancel?.()
  }

  function purge() {
    apply({ type: "reset" })
    under = {}
    hold(undefined)
    enterPhase({ stage: "final", created: false, purged: true })
  }

  /** A close drops the own refusal out of the journal: the form ends with it. */
  function closed() {
    const status = statusNow()
    if (
      (status?.state === "refused" || status?.state === "dropped") &&
      status.error.code.startsWith("command.")
    )
      transition(purge)
  }

  async function read(from: Omit<Phase & { stage: "checking" }, "read">) {
    const reading = { ...from, read: "reading" } as const
    enterPhase(reading)
    const answer =
      held === from.reader ? await from.reader.reread() : "not-read"
    if (phase !== reading) return
    transition(() => {
      if (answer === "closed") return purge()
      // Судимо, доки картку ще тримає сама перевірка, і лише тоді відпускаємо.
      phase = { ...from, read: answer === "read" ? "answered" : "failed" }
      try {
        look()
      } finally {
        follow()
      }
    })
  }

  /** Judges the row, once it may be judged. */
  function look() {
    if (phase.stage !== "checking") return
    const { reader, read, key } = phase
    const snapshot = reader.getSnapshot()
    if (snapshot.status === "purged") return transition(purge)
    // Порожня картка до застосованого читання могла бути старою.
    if (read !== "answered") return
    const { row } = snapshot
    if (row === undefined || row.state === "removed") {
      transition(() => {
        if (phase.stage !== "checking") return
        if (!phase.created) return enterPhase({ stage: "new" })
        // Читати рядок не можна: послані значення тепер — чужі дані.
        under = {}
        forget()
        enterPhase({ stage: "final", created: true, key })
      })
      return
    }
    // Схований рядок не каже, чи він від цієї чернетки: чекаємо значень.
    if (!phase.created && row.state === "hidden") return
    let seed: FormSeed
    try {
      seed = phase.created
        ? {
            draft,
            clash:
              created === undefined && Object.keys(draft.fields).length > 0,
            fixed,
          }
        : found("values" in row ? row.values : {})
    } catch (error) {
      // Дефект порівняння не сміє замкнути форму: людина лишається з «Прочитати
      // ще раз», а сам виняток іде далі, до журналу.
      phase = { ...phase, read: "failed" }
      emit()
      throw error
    }
    transition(() => {
      enterPhase({
        stage: "existing",
        form: existingForm(
          {
            reader,
            writer: {
              update: (values, base) => writer.update(key, values, base),
            },
          },
          seed
        ),
      })
      forget()
    })
  }

  /** The edits over a row that an attempt of unknown fate may have written. */
  function found(row: Values): FormSeed {
    const later = Object.values(draft.fields).some(
      ({ revision }) => revision > draft.sent
    )
    // Єдина спроба, і чернетка від неї не змінилась: рядок — її.
    if (attempts === 1 && !later)
      return {
        draft: freshDraft(draft.generation + 1),
        clash: false,
        fixed,
      }
    let next = freshDraft(draft.generation + 1)

    for (const [field, value] of Object.entries({
      // Послане раніше, а тепер прибране: людина лишила поле порожнім.
      ...Object.fromEntries([...everSent].map((name) => [name, null])),
      ...initial,
      ...draftValues(draft),
    })) {
      // Різницю й у полі, якого вже не записати, людина мусить побачити.
      if (field === carrier) continue
      // Поле не прочитане чи невідоме каталогу (`undefined`) — не порожнє: різне.
      const attribute = attributes.get(field)
      if (
        attribute !== undefined &&
        Object.hasOwn(row, field) &&
        row[field] !== undefined &&
        sameFieldValue(attribute, row[field], value)
      )
        continue

      const error = draft.fields[field]?.error
      next = reduceDraft(next, {
        type: "edit",
        field,
        value,
        ...(error === undefined ? {} : { error }),
        base: undefined,
      })
    }
    return { draft: next, clash: Object.keys(next.fields).length > 0, fixed }
  }

  function send() {
    const refused = statusNow()
    // Невідому заступає сама нова спроба з тим самим ключем.
    if (refused !== undefined && refused.state !== "unknown") forget()
    else hold(undefined)
    apply({ type: "sent" })
    const { generation, sent } = draft
    const values = { ...initial, ...draftValues(draft) }
    const mutation = writer.create(key, values)
    attempts++
    for (const field of Object.keys(values)) everSent.add(field)
    judged = false
    hold(mutation)
    void mutation.settled.then((result) => {
      if (own !== mutation) return
      transition(() => {
        judged = true
        version++
        if (result.ok) {
          // Спроба скінчилась: виходу вона вже не затримує.
          hold(undefined)
          created = draftBase(
            result.writtenVersions.at(-1),
            result.versionEpoch
          )
          return wrote(result.key, { generation, sent, values })
        }
        apply({ type: "refused" })
        const status = mutationStatus(mutation)
        const { error } = result
        const fate = "fate" in error ? error.fate : undefined
        closed()
        if (own !== mutation) return
        if (fate === "applied")
          return wrote(undefined, { generation, sent, values })
        if (status.state === "unknown") {
          unsure = true
          if (key === undefined)
            return enterPhase({ stage: "final", created: false })
        }
        const exists = "reason" in error && error.reason === "exists"
        if (key !== undefined && (unsure || exists)) check(false)
      })
    })
  }

  /** «Dismiss»: the user saw that the fate of the last attempt is not known. */
  function dismissed(now: Phase, dismiss: () => boolean): boolean {
    const { generation, sent } = draft
    if (!dismiss()) return false
    // Повторити в кінцевій формі нічого: послане лишається на екрані, але
    // виходу вже не затримує. Пізніші правки людина ще може скопіювати.
    if (now.stage === "final") {
      const carried = Object.entries(draft.fields).filter(
        ([, field]) => field.revision <= sent
      )
      under = {
        ...under,
        ...Object.fromEntries(
          carried.map(([name, { value }]) => [name, value])
        ),
      }
      apply({ type: "confirmed", generation, sent, base: undefined })
    }
    return true
  }

  /** The create is known to have written the row. */
  function wrote(
    answered: string | undefined,
    attempt: { generation: number; sent: number; values: Values }
  ) {
    const { generation, sent, values } = attempt
    apply({ type: "confirmed", generation, sent, base: created })
    const known = key ?? answered
    if (known === undefined) {
      under = values
      forget()
      return enterPhase({ stage: "final", created: true })
    }
    under = values
    check(true, known)
  }

  function check(wasCreated: boolean, of = key) {
    if (of === undefined) return
    void read({
      stage: "checking",
      key: of,
      reader: readerOf(of),
      created: wasCreated,
    })
  }
  let opened: RowReader | undefined
  const readerOf = (of: string) => (opened ??= open(of))

  function change(changes: readonly FormChange[]): readonly FormAnswer[] {
    return transition(() => {
      if (phase.stage === "existing") return phase.form.enter(created, changes)
      return changes.map(({ field, value, error }): FormAnswer => {
        if (phase.stage === "final") return "stale-row"
        if (
          phase.stage === "checking" &&
          phase.reader.getSnapshot().row?.state === "hidden"
        )
          return "hidden"
        const sending = own !== undefined && !judged
        if (
          field === carrier ||
          ((phase.stage === "checking" || sending) && fixed.has(field))
        )
          return "fixed"
        apply({
          type: "edit",
          field,
          value,
          ...(error === undefined ? {} : { error }),
          base: created,
        })
        return "ok"
      })
    })
  }

  function stateOf(now: Exclude<Phase, { stage: "existing" }>): FormState {
    const status = statusNow()
    const card = now.stage === "checking" ? now.reader.getSnapshot() : undefined
    const purged =
      card?.status === "purged" ||
      (now.stage === "final" && now.purged === true)
    const hidden = card?.row?.state === "hidden"
    const attempt =
      own !== undefined && !judged ? "saving" : mutationState(status)
    const problems = problemsOf(
      draft,
      judged && status !== undefined && "error" in status
        ? status.error
        : undefined
    )
    const fields = Object.values(draft.fields)
    const unsent = fields.some(
      ({ revision }) => revision > (attempt === "saving" ? draft.sent : 0)
    )
    const consent = (run: () => boolean) => () =>
      getState() === state && transition(run)

    const canCancel =
      now.stage === "new" &&
      attempt !== "saving" &&
      (fields.length > 0 || attempt !== "idle")
    const dismiss =
      now.stage !== "checking" && status !== undefined && "dismiss" in status
        ? status.dismiss
        : undefined
    const state: FormState = Object.freeze({
      stage: now.stage satisfies FormStage,
      created: now.stage !== "new" && now.created,
      key:
        now.stage === "checking"
          ? now.created
            ? now.key
            : undefined
          : now.stage === "final"
            ? now.key
            : undefined,
      state: purged ? "purged" : hidden ? "hidden" : shownState(now, attempt),
      unsent,
      base: undefined,
      shown: undefined,
      values: purged || hidden ? {} : { ...under, ...draftValues(draft) },
      edited: new Set(Object.keys(draft.fields)),
      fieldErrors: hidden ? {} : problems.fieldErrors,
      ...(hidden || problems.error === undefined
        ? {}
        : { error: problems.error }),
      canSave: now.stage === "new" && attempt !== "saving" && !problems.codec,
      storeAhead: false,
      serverRead: false,
      change,
      cancel: canCancel
        ? consent(() => {
            forget()
            apply({ type: "reset" })
            return true
          })
        : undefined,
      transfer: undefined,
      dismiss: dismiss && consent(() => dismissed(now, dismiss)),
      retry: undefined,
      notTransferable: NONE,
      serverUnknown: NONE,
      leftOut: [],
      acknowledge: undefined,
      reread:
        now.stage === "checking" &&
        // Схований рядок наслідку не каже: людина може спитати ще раз.
        (now.read === "failed" || (now.read === "answered" && hidden))
          ? consent(() => {
              void read(now)
              return true
            })
          : undefined,
    })
    return state
  }

  return {
    getState,
    subscribe(listener) {
      const entry = () => listener()
      const first = listeners.size === 0
      listeners.add(entry)
      if (first) {
        try {
          follow()
        } catch (error) {
          // Підписки викликач не дістав, тож і слухача не лишаємо: наступна
          // мусить знову бути першою.
          listeners.delete(entry)
          throw error
        }
        look()
        closed()
        heard = getState()
      }
      return () => {
        if (listeners.delete(entry) && listeners.size === 0) follow()
      }
    },
    save() {
      if (phase.stage === "existing") return phase.form.save()
      if (!getState().canSave) return false
      transition(send)
      return true
    },
    atRisk() {
      if (phase.stage === "existing") return phase.form.atRisk()
      const { state, unsent } = getState()
      return atRisk({
        draft: { state, unsent },
        own: statusNow(),
        row: undefined,
      })
    },
  }
}

/** The attempt as the stage lets it be seen. */
function shownState(
  now: Exclude<Phase, { stage: "existing" }>,
  attempt: CardDraftState
): CardDraftState {
  if (now.stage === "checking") return now.created ? "idle" : "unknown"
  // Рядка на сервері немає — доведено читанням: наслідок спроби вже відомий.
  if (now.stage === "new" && (attempt === "unknown" || attempt === "conflict"))
    return "failed"
  return attempt
}

const NONE: ReadonlySet<string> = new Set()

const isViewsLimit = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "data.views-limit"
