import {
  mutationStatus,
  onMutationStatus,
  type CardReader,
  type CardSnapshot,
  type Mutation,
} from "simetra/data"
import {
  dayWithoutTime,
  isAboutAnother,
  isMomentOfSentDay,
  sameFieldValue,
  scopeFieldOf,
  standardAttribute,
  type CatalogEntry,
} from "simetra/model"
import {
  draftBase,
  draftValues,
  entryOf,
  freshDraft,
  hasEdits,
  reduceDraft,
  type DraftBase,
  type DraftEvent,
  type LinesBySection,
} from "./draft"
import {
  ownAttempt,
  mutationState,
  problemsOf,
  type CardDraftState,
} from "./draft-view"
import { atRisk } from "./exit"
import {
  draftLines,
  existingForm,
  isFieldChanges,
  linesRead,
  type ExistingForm,
  type FormAnswer,
  type FormBase,
  type FormChange,
  type FormContent,
  type FormController,
  type FormLineChange,
  type FormReader,
  type FormSection,
  type FormSeed,
  type FormStage,
  type FormState,
  type FormWriter,
  type LinesBlock,
} from "./form-controller"
import { filledLines, fillRunner, fillView } from "./form-fill"
import {
  handlerRunner,
  type FormCodePorts,
  type FormHost,
} from "./form-handler"
import type { MarkingColumns, PostingColumns } from "./posting"
import { checkSections, lineEdit, sentLines } from "./line-changes"
import { compareLines, linesInOrder } from "./lines"

type Values = Readonly<Record<string, unknown>>

/** What the form of a new record creates. */
export interface NewRecordTarget {
  readonly new: true
  /** The object, as the client catalog describes it. */
  readonly entry: CatalogEntry
  /**
   * The time zone of the project: `timezone` of the client catalog. A date sent
   * as a day comes back as a moment of that day.
   */
  readonly timezone: string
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
   * `perform` of a data writer with the action `update` for the row of `key`, as
   * an existing row does: the form goes on with the row once it is read.
   */
  update(key: string, content: FormContent, base: FormBase): Mutation
  /**
   * `perform` of a data writer with the action `create`: pass `content` on as
   * its payload unchanged, because it carries the lines too. `key` goes as
   * `target.key`, `undefined` only for a scope kind root, whose key the server
   * gives.
   */
  create(key: string | undefined, content: FormContent): Mutation
  /** `defaults` of a data writer: the initial values. */
  defaults(): Values
  /**
   * Only for an object with posting: `perform` of a data writer with the actions
   * `post` and `unpost`. `create` is `post` of a new row with the same `content`
   * as the {@link NewRecordWriter.create} beside it: the row is created and
   * posted in one transaction, and a refusal of either writes nothing. The rest
   * is that of an existing row. A row whose key the server gives has no such
   * action.
   */
  readonly posting?: PostingColumns & {
    create(key: string, content: FormContent): Mutation
    post(
      key: string,
      content: FormContent | undefined,
      base: FormBase
    ): Mutation
    unpost(key: string, base: FormBase): Mutation
  }
  /** Of a row that is read already, as an existing one marks itself. */
  readonly marking?: MarkingColumns & {
    set?(key: string, mark: boolean, base: FormBase): Mutation
  }
}

/** The writer of the one row of `key`, as the form of an existing row takes it. */
export function rowWriter(
  writer: Pick<NewRecordWriter, "update" | "posting" | "marking">,
  key: string
): FormWriter {
  const { posting, marking } = writer
  return {
    update: (content, base) => writer.update(key, content, base),
    ...(posting === undefined
      ? {}
      : {
          posting: {
            posted: posting.posted,
            post: (content, base) => posting.post(key, content, base),
            unpost: (base) => posting.unpost(key, base),
          },
        }),
    ...(marking === undefined
      ? {}
      : {
          marking: {
            marked: marking.marked,
            ...(marking.set === undefined
              ? {}
              : { set: (mark, base) => marking.set!(key, mark, base) }),
          },
        }),
  }
}

/** The ports of a new record. */
export interface NewRecordPorts extends FormCodePorts {
  readonly target: NewRecordTarget
  /**
   * A `cardReader` of `simetra/data` for the row of `key`, with every tabular
   * section of the object: the lines are locked, and edits are not compared,
   * until all of them are read; a reader that leaves one out is an error
   * (`ui.new-record-section-not-read`). The form calls it once, after an attempt:
   * before it there is nothing to read.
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
  const { entry, scope, timezone } = target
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
  const sections = entry.tabularSections
  const blank: Values = Object.fromEntries(
    entry.attributes.map(({ name }) => [name, null])
  )

  let phase: Phase = { stage: "new" }
  let draft = freshDraft(0)
  // Початковий стан: типові значення, а коли об'єкт заповнює сервер, то його
  // значення й рядки. Це не правки, але запис несе і їх.
  let start: { readonly values: Values; readonly lines: LinesBySection } = {
    values: initial,
    lines: {},
  }
  // Що стоїть під правками: початковий стан, а після успіху — послане, лише
  // показ.
  let under = start
  let own: Mutation | undefined
  /** The lines the last attempt sent: the server counts a line by them. */
  let ownLines: LinesBySection = {}
  let doing: "save" | "post" = "save"
  // Відповідь власної спроби вже розібрано; доти її стан показувати рано:
  // невідома відмова на мить виглядала б як звичайна.
  let judged = true
  // Якась спроба могла записати рядок, і доказу протилежного немає.
  let unsure = false
  let attempts = 0
  /** The fields any attempt carried. */
  const everSent = new Set<string>()
  /** The day without a time every attempt gave a field; `undefined` — not every one. */
  const sentDays = new Map<string, string | undefined>()
  /** The sections any attempt carried lines of. */
  const everSentSections = new Set<string>()
  /** The version the own create left; the base of the edits made after it. */
  let created: DraftBase | undefined
  const listeners = new Set<() => void>()
  /** Збої коду форми, про які скажемо після переходу. */
  const untold: unknown[] = []
  // Один на все життя: з ним відкриті правки й черга йдуть у форму рядка. Її
  // перехід буває всередині цього, тож про збій каже лише зовнішній.
  const folder = standardAttribute(entry, "isFolder")
  // Власних реквізитів група не має: заповнювати нічого.
  const fill = fillRunner(
    entry,
    ports,
    folder === undefined || initial[folder.name] !== true
  )
  const code: FormCodePorts = {
    ...(ports.handler === undefined
      ? {}
      : { handler: () => ports.handler?.() }),
    onHandlerError: (error) => {
      if (depth > 0) untold.push(error)
      else ports.onHandlerError?.(error)
    },
  }
  const runner = handlerRunner(
    entry,
    // Без коду форми правку все одно хтось має завершити: її чекає запит.
    ports.handler === undefined ? {} : code,
    fill
  )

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
      // Після відкату чернетка та сама: без цього збою не видно.
      runner?.failed,
      fillView(fill),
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
      const result = run()
      // Перехід міг відпустити рядки: черга обробника чекала саме їх.
      if (depth === 1) {
        runWaiting()
        if (phase.stage !== "existing") fill?.pump()
      }
      return result
    } finally {
      depth--
      emit()
      if (depth === 0) {
        runner?.report()
        for (const error of untold.splice(0)) ports.onHandlerError?.(error)
      }
    }
  }
  /** Runs the queue of the form code; a row that is read runs it itself. */
  function runWaiting() {
    if (phase.stage !== "existing") runner?.drain(hostNow())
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
      // Схований рядок міг відкритись: перехід виконає й те, що чекало показу.
      after = next?.subscribe(() => transition(look))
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
    runner?.clear()
    fill?.close()
    start = NOTHING
    under = NOTHING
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
        under = NOTHING
        forget()
        enterPhase({ stage: "final", created: true, key })
      })
      return
    }
    // Схований рядок не каже, чи він від цієї чернетки: чекаємо значень.
    if (!phase.created && row.state === "hidden") return
    // Читання застосовано до кожного вигляду картки, тож ТЧ, якої знімок не
    // має, читач не бере: вона не «ще завантажується».
    const untaken = sections.filter(
      ({ name }) => entryOf(snapshot.tabularSections, name) === undefined
    )
    const defect = untaken.length > 0 ? notRead(untaken) : undefined
    let seed: FormSeed | undefined
    try {
      seed = phase.created
        ? {
            draft,
            clash: created === undefined && hasEdits(draft),
            fixed,
            unread: { sent: under.lines },
          }
        : found("values" in row ? row.values : {}, snapshot)
      if (seed === undefined && defect !== undefined) throw defect
    } catch (error) {
      // Дефект порівняння не сміє замкнути форму: людина лишається з «Прочитати
      // ще раз», а сам виняток іде далі, до журналу.
      phase = { ...phase, read: "failed" }
      emit()
      throw error
    }
    // Рядків ще не прочитано: ні «рівні», ні «різні» сказати не можна.
    if (seed === undefined) return
    const taken = seed
    transition(() => {
      // Далі послані рядки, доки їх не прочитано, тримає форма рядка.
      under = NOTHING
      enterPhase({
        stage: "existing",
        form: existingForm(
          {
            entry,
            reader,
            writer: rowWriter(writer, key),
            runner,
            fill,
          },
          taken
        ),
      })
      forget()
    })
    // Шапка працює й без рядків, тож форма спершу бере рядок.
    if (defect !== undefined) throw defect
  }

  const notRead = (untaken: readonly { readonly name: string }[]) =>
    new TypeError(
      `createFormController: the reader of "${entry.kind}.${entry.name}" does not read the tabular sections ${untaken.map(({ name }) => name).join(", ")}. ` +
        "The form of a new record reads every tabular section of its object: until then its lines are locked and its edits are not compared with the row. " +
        "Return from open a cardReader whose tabularSections name each of them. (ui.new-record-section-not-read)"
    )

  /** The edits over a row that an attempt of unknown fate may have written. */
  function found(row: Values, snapshot: CardSnapshot): FormSeed | undefined {
    const later = hasEdits(draft, draft.sent)
    // Єдина спроба, і чернетка від неї не змінилась: рядок — її.
    if (attempts === 1 && !later) {
      runner?.saved(draft.sent)
      return {
        draft: freshDraft(draft.generation + 1),
        clash: false,
        fixed,
        unread: { sent: linesNow() },
      }
    }
    if (!linesRead(sections, snapshot)) return undefined
    let next = freshDraft(draft.generation + 1)

    for (const [field, value] of Object.entries({
      // Послане раніше, а тепер прибране: людина лишила поле порожнім.
      ...Object.fromEntries([...everSent].map((name) => [name, null])),
      ...start.values,
      ...draftValues(draft),
    })) {
      // Різницю й у полі, якого вже не записати, людина мусить побачити.
      if (field === carrier) continue
      // Поле не прочитане чи невідоме каталогу (`undefined`) — не порожнє: різне.
      const attribute = attributes.get(field)
      // Порожню дату з `autotime` жоден запис не ніс: її вибрав сервер.
      if (
        value === null &&
        attribute?.autotime === true &&
        !everSent.has(field)
      )
        continue
      if (
        attribute !== undefined &&
        Object.hasOwn(row, field) &&
        row[field] !== undefined &&
        (sameFieldValue(attribute, row[field], value) ||
          // Час поставив сервер, лише коли момента не ніс жоден запис: стертий
          // час — правка, хоч день той самий.
          ((entryOf(draft.fields, field)?.revision ?? 0) <= draft.sent &&
            sentDays.get(field) === value &&
            isMomentOfSentDay(attribute, value, row[field], timezone)))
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
    // ТЧ чернетки, і спорожнена, та послана раніше, хоч її вже й скасовано:
    // інакше прибрані рядки мовчки повернулись би. Решти людина не торкалась,
    // тож рядок хука в ній — не її різниця.
    for (const section of sections) {
      const { name } = section
      const held = entryOf(draft.sections, name)
      if (held === undefined && !everSentSections.has(name)) continue
      const { lines = entryOf(start.lines, name) ?? [], errors = {} } =
        held ?? {}
      const { equal } = compareLines(
        section,
        lines.map(({ values }) => values),
        linesInOrder(
          section,
          entryOf(snapshot.tabularSections, name)?.lines
        ).map((l) => l.values)
      )
      if (!equal)
        next = reduceDraft(next, {
          type: "section",
          section: name,
          lines,
          errors,
        })
    }
    // Ревізії нової чернетки — від нуля: перелік про стару вже нічого не каже.
    fill?.clear()
    return {
      draft: next,
      clash: hasEdits(next),
      fixed,
      unread: undefined,
    }
  }

  /** One attempt for both actions: the same key and the same content. */
  function send(
    action: "save" | "post",
    write: (content: FormContent) => Mutation
  ): boolean {
    doing = action
    const refused = statusNow()
    // Невідому заступає сама нова спроба з тим самим ключем.
    if (refused !== undefined && refused.state !== "unknown") forget()
    else hold(undefined)
    apply({ type: "sent" })
    const { generation, sent } = draft
    // Порожню дату з `autotime` сервер заповнює, лише коли її в записі немає:
    // явний `null` він відхиляє.
    const values: Values = Object.fromEntries(
      Object.entries({ ...start.values, ...draftValues(draft) }).filter(
        ([field, value]) =>
          value !== null || attributes.get(field)?.autotime !== true
      )
    )
    const lines = linesNow()
    // Порожньої ТЧ у нового запису сервер і так не має.
    const carried = sections.flatMap((section) => {
      const given = entryOf(lines, section.name) ?? []
      return given.length === 0
        ? []
        : [[section.name, sentLines(section, given)] as const]
    })
    const mutation = write({
      values,
      ...(carried.length === 0
        ? {}
        : { tabularSections: Object.fromEntries(carried) }),
    })
    attempts++
    for (const [field, value] of Object.entries(values)) {
      const attribute = attributes.get(field)
      const day = attribute && dayWithoutTime(attribute, value)
      const always = !everSent.has(field) || sentDays.get(field) === day
      sentDays.set(field, always ? day : undefined)
      everSent.add(field)
    }
    for (const [name] of carried) everSentSections.add(name)
    judged = false
    ownLines = lines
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
          return wrote(result.key, { generation, sent, values, lines })
        }
        apply({ type: "refused" })
        const status = mutationStatus(mutation)
        const { error } = result
        const fate = "fate" in error ? error.fate : undefined
        closed()
        if (own !== mutation) return
        if (fate === "applied")
          return wrote(undefined, { generation, sent, values, lines })
        if (status.state === "unknown") {
          unsure = true
          if (key === undefined)
            return enterPhase({ stage: "final", created: false })
        }
        // Зайнятий ключ чужого рядка (його створював хук) про цей не каже нічого.
        const exists =
          "reason" in error &&
          error.reason === "exists" &&
          !isAboutAnother("object" in error ? error.object : undefined, entry)
        if (key !== undefined && (unsure || exists)) check(false)
      })
    })
    return true
  }

  /** The save or the post as the state offers it now. */
  function press(action: "save" | "post"): boolean {
    if (!getState().canSave) return false
    if (action === "save")
      return send(action, (content) => writer.create(key, content))
    const { posting } = writer
    return (
      posting !== undefined &&
      key !== undefined &&
      send(action, (content) => posting.create(key, content))
    )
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
        values: {
          ...under.values,
          ...Object.fromEntries(
            carried.map(([name, { value }]) => [name, value])
          ),
        },
      }
      apply({ type: "confirmed", generation, sent, base: undefined })
    }
    return true
  }

  /** The create is known to have written the row. */
  function wrote(
    answered: string | undefined,
    attempt: typeof under & { generation: number; sent: number }
  ) {
    const { generation, sent, values, lines } = attempt
    apply({ type: "confirmed", generation, sent, base: created })
    runner?.saved(sent)
    const known = key ?? answered
    under = { values, lines }
    if (known === undefined) {
      forget()
      return enterPhase({ stage: "final", created: true })
    }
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

  /** Рядки, які людина бачить у новому записі: введені, а без правок — початкові. */
  const linesNow = (): LinesBySection => ({
    ...start.lines,
    ...draftLines(draft),
  })

  const sending = () => own !== undefined && !judged

  /** Чому рядків не можна правити зараз, поки рядка на сервері не прочитано. */
  const linesBlock = (): LinesBlock | undefined => {
    if (root) return "root"
    if (fillView(fill).opening) return "filling"
    return sending() || (phase.stage === "checking" && phase.created)
      ? "saving"
      : undefined
  }

  function changeLines(change: FormLineChange): FormAnswer {
    const section = sections.find((s) => s.name === change.section)!
    // Поки запис новий, рядки є лише в чернетці.
    const lines = entryOf(linesNow(), section.name) ?? []
    const edit = lineEdit(section, change, lines)
    if (typeof edit === "string") return edit
    apply({
      type: "lines",
      section: section.name,
      edit,
      lines,
      base: undefined,
    })
    return "ok"
  }

  function enterOne(one: FormChange): FormAnswer {
    if (phase.stage === "final") return "stale-row"
    if (
      phase.stage === "checking" &&
      phase.reader.getSnapshot().row?.state === "hidden"
    )
      return "hidden"
    // Набране на ще не заповненій формі затерла б відповідь.
    if (fillView(fill).opening) return "filling"
    if (one.section !== undefined) return changeLines(one)
    const { field, value, error } = one
    if (
      field === carrier ||
      ((phase.stage === "checking" || sending()) && fixed.has(field))
    )
      return "fixed"
    apply({
      type: "edit",
      field,
      value,
      // Порожнє поле нового запису — відоме порожнє.
      shown: entryOf({ ...blank, ...under.values }, field),
      ...(error === undefined ? {} : { error }),
      base: created,
    })
    return "ok"
  }

  function change(
    changes: readonly FormChange[],
    commit = false
  ): readonly FormAnswer[] {
    checkSections(entry, changes)
    return transition(() => {
      if (phase.stage === "existing")
        return phase.form.enter(created, changes, commit)
      const blocked = linesBlock()
      if (blocked !== undefined && !isFieldChanges(changes))
        return changes.map(() => blocked)
      return runner === undefined
        ? changes.map(enterOne)
        : runner.change(hostNow(), changes, commit, enterOne)
    })
  }

  /** The draft as the form code sees it, while the row is not read. */
  function hostNow(): FormHost {
    const card =
      phase.stage === "checking" ? phase.reader.getSnapshot() : undefined
    return {
      key: undefined,
      ready: () => phase.stage === "new" && !sending(),
      takes: ({ insert, name }) => insert || name === carrier,
      takesLines: () => linesBlock() === undefined,
      replace: (name, lines, errors) =>
        apply({
          type: "lines",
          section: name,
          edit: { type: "replace", lines, errors },
          lines: entryOf(linesNow(), name) ?? [],
          base: undefined,
        }),
      begin: ({ values = {}, tabularSections = {} }) => {
        start = {
          values: {
            ...initial,
            ...Object.fromEntries(
              Object.entries(values).filter(
                ([name]) =>
                  name !== carrier && attributes.get(name)?.insert === true
              )
            ),
          },
          lines: Object.fromEntries(
            sections.flatMap((section) => {
              const rows = entryOf(tabularSections, section.name) ?? []
              const taken = filledLines(section, rows, [])
              return taken === undefined || root
                ? []
                : [[section.name, taken.lines] as const]
            })
          ),
        }
        under = start
        version++
      },
      filled: (kept) => runner?.filled(hostNow(), kept),
      perform: (action) => void press(action),
      shown:
        phase.stage !== "final" &&
        card?.status !== "purged" &&
        card?.row?.state !== "hidden",
      // `root` не мине ніколи, тож чекати його — не кликати.
      linesReady: () => sections.length === 0 || linesBlock() !== "saving",
      draft: () => draft,
      // Порожнє поле нового запису — відоме порожнє, а не «не прочитано».
      header: () => ({ ...blank, ...under.values, ...draftValues(draft) }),
      lines: (name) =>
        entryOf(draft.sections, name)?.lines ??
        entryOf(under.lines, name) ??
        [],
      write: (change) => {
        if (change.section !== undefined)
          return linesBlock() ?? changeLines(change)
        // Поле, якого не пише створення, людині закриває екран, а коду — ніхто:
        // запис відмовив би цілій чернетці.
        const attribute = attributes.get(change.field)
        return attribute?.insert === false ? "fixed" : enterOne(change)
      },
      checkpoint: () => {
        const before = draft
        return () => void (draft = before)
      },
    }
  }

  function stateOf(now: Exclude<Phase, { stage: "existing" }>): FormState {
    const status = statusNow()
    const card = now.stage === "checking" ? now.reader.getSnapshot() : undefined
    const purged =
      card?.status === "purged" ||
      (now.stage === "final" && now.purged === true)
    const hidden = card?.row?.state === "hidden"
    const attempt = sending() ? "saving" : mutationState(status)
    const problems = problemsOf(
      draft,
      judged && status !== undefined && "error" in status
        ? status.error
        : undefined,
      entry,
      ownLines
    )
    const unsent = hasEdits(draft, attempt === "saving" ? draft.sent : 0)
    const blocked = linesBlock()
    const sectionOf = (name: string): FormSection => {
      const held = entryOf(draft.sections, name)
      return {
        lines: held?.lines ?? entryOf(under.lines, name) ?? [],
        edited: held !== undefined,
        blocked,
        lineErrors: held?.errors ?? {},
        error: entryOf(problems.sectionErrors, name),
        server: undefined,
        choice: undefined,
      }
    }
    // Створений рядок читати не можна: і його рядки ТЧ — чужі дані.
    const unseen = purged || hidden || (now.stage === "final" && !root)
    const consent = (run: () => boolean) => () =>
      getState() === state && transition(run)

    const canCancel =
      now.stage === "new" &&
      attempt !== "saving" &&
      (hasEdits(draft) || attempt !== "idle")
    const dismiss =
      now.stage !== "checking" && status !== undefined && "dismiss" in status
        ? status.dismiss
        : undefined
    const { posting } = writer
    const filling = fillView(fill)
    const canSave =
      now.stage === "new" &&
      attempt !== "saving" &&
      !problems.codec &&
      !filling.opening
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
      values:
        purged || hidden ? {} : { ...under.values, ...draftValues(draft) },
      sections: unseen
        ? {}
        : Object.fromEntries(
            sections.map(({ name }) => [name, sectionOf(name)])
          ),
      transferBlockedBy: NONE,
      edited: new Set(Object.keys(draft.fields)),
      fieldErrors: hidden ? {} : problems.fieldErrors,
      ...(hidden || problems.error === undefined
        ? {}
        : { error: problems.error }),
      reasons: purged || hidden ? [] : problems.reasons,
      reasonsTotal: purged || hidden ? 0 : problems.reasonsTotal,
      reasonsCut: !purged && !hidden && problems.reasonsCut,
      canSave,
      storeAhead: false,
      serverRead: false,
      change,
      handlerFailed: runner?.failed ?? false,
      fill: filling,
      cancel: canCancel
        ? consent(() => {
            forget()
            apply({ type: "reset" })
            runner?.clear()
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
      action: ownAttempt(status) && doing,
      carried: ownAttempt(status) !== undefined,
      posted: undefined,
      postBlocked: undefined,
      post:
        canSave && posting !== undefined && key !== undefined
          ? consent(() => {
              runner?.complete(hostNow())
              fill?.pump()
              // Запис обробника міг не пройти кодек: судить уже новий стан.
              return (
                getState().post !== undefined &&
                (fill?.keep("post") || press("post"))
              )
            })
          : undefined,
      unpost: undefined,
      marked: undefined,
      mark: undefined,
      unmark: undefined,
      reread:
        // Прочитане, а форма ще тут: рядок схований чи рядків ТЧ немає —
        // наслідку це не каже, і людина може спитати ще раз.
        now.stage === "checking" && now.read !== "reading"
          ? consent(() => {
              void read(now)
              return true
            })
          : undefined,
    })
    return state
  }

  fill?.attach({
    host: hostNow,
    active: () => listeners.size > 0,
    transition,
  })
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
        if (phase.stage !== "existing") fill?.pump()
        heard = getState()
      }
      return () => {
        if (!listeners.delete(entry) || listeners.size > 0) return
        fill?.pause()
        follow()
      }
    },
    save() {
      if (phase.stage === "existing") return phase.form.save()
      return transition(() => {
        runner?.complete(hostNow())
        fill?.pump()
        return getState().canSave && (fill?.keep("save") || press("save"))
      })
    },
    commit() {
      if (phase.stage === "existing") return phase.form.commit()
      if (runner !== undefined) transition(() => runner.complete(hostNow()))
    },
    handlerReady() {
      if (phase.stage === "existing") return phase.form.handlerReady()
      // Чергу виконує сам перехід.
      if (runner !== undefined) transition(() => {})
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
const NOTHING = { values: {}, lines: {} }

const isViewsLimit = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "data.views-limit"
