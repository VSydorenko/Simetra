import {
  mutationStatus,
  type Mutation,
  type RegisterWriteOperation,
} from "simetra/data"
import {
  isAboutAnother,
  recordKeyColumns,
  sameFieldValue,
  standardElementId,
  type CatalogEntryRegister,
  type CommandError,
} from "simetra/model"
import type { CardWriteError } from "./draft"
import type { ExitRisk } from "./exit"
import { refusalPlaces } from "./refusal-places"

/*
 * Форма запису незалежного регістра відомостей без React. Запис не має ні `id`,
 * ні версії, тож чужу зміну видно лише зі значень: база — те, що людина бачила
 * в мить першої правки, а після `conflict` і втраченої відповіді судить
 * перечитаний запис. Контролер форми об'єкта (`form-controller.ts`) стоїть на
 * версії рядка й журналі, яких тут немає.
 */

type Values = Readonly<Record<string, unknown>>

/**
 * What a view of one record shows: a snapshot of `useResult` over `records`
 * with the whole key in `where`.
 */
export interface RecordView {
  readonly status: "loading" | "ready" | "refreshing" | "error" | "purged"
  readonly isUnconfirmed: boolean
  readonly error?: CardWriteError
  readonly rows: readonly { readonly values: Values }[]
}

/** What the user may do with the records of the register: `useCan` is not `denied`. */
export interface RecordRights {
  readonly read: boolean
  readonly write: boolean
}

/**
 * What the form opens: a record by its whole key, as the row of the list shows
 * it, or a new one with its initial values (the key and the fields together;
 * a field left out gets the default of the server).
 */
export type RecordTarget =
  | { readonly key: Values; readonly initial?: undefined }
  | { readonly initial: Values; readonly key?: undefined }

export interface RecordFormPorts {
  /** The register, as the client catalog describes it. */
  readonly register: CatalogEntryRegister
  readonly target: RecordTarget
  readonly rights: RecordRights
  /** `writeRecords` of a data writer over this register. */
  write(operations: readonly RegisterWriteOperation[]): Mutation
  /**
   * The moment the database keeps for a period: the start of its step in the
   * time zone of the project; `undefined` — the text is not a moment.
   */
  periodStart(moment: string): string | undefined
}

/** What an attempt does: writes the record, or deletes it. */
export type RecordAction = "save" | "remove"

/** Why a write is not offered though the right is there. */
export type RecordBlock =
  /**
   * The record has a value this version of the application does not know. A
   * change of the key and a deletion name every field, so they would lose it;
   * only a reload of the page helps. Other fields can be changed.
   */
  "unknown-value"

/** What every state of the form carries. */
interface RecordFormFacts {
  /** What the fields show: the entered values over {@link seen}, or over the initial ones. */
  readonly values: Values
  /** The attributes the user has entered. */
  readonly edited: ReadonlySet<string>
  /** The codec refusals of the input, by attribute: such input is not sent. */
  readonly errors: Readonly<Record<string, CommandError>>
  /**
   * The record as the user saw it when the edit began, whole; before the first
   * edit it follows the confirmed view. `undefined` — a new record, or none.
   */
  readonly seen: Values | undefined
  /**
   * The keys to hold a view for, one `useResult` each: pass every snapshot to
   * {@link RecordFormController.read}. The same array while nothing changed.
   */
  readonly reads: readonly Values[]
  /** Input is taken now; otherwise show the fields for reading. */
  readonly open: boolean
  /** `write` is there; `false` — offer no write and say why, the input stays. */
  readonly writable: boolean
  /** Leaving the form would lose entered values. */
  readonly unsent: boolean
  /** «Save» is allowed now. */
  readonly canSave: boolean
  readonly saveBlocked: RecordBlock | undefined
  /**
   * Deletes the record this state shows in {@link seen}: name it in the
   * question, then call `remove` of the same state. When the record changed
   * while the question was open, the server refuses and the form shows the new
   * value. `undefined` — not available now.
   */
  readonly remove: (() => boolean) | undefined
  readonly removeBlocked: RecordBlock | undefined
}

/** The user's choice after a foreign change; `undefined` — not available now. */
interface RecordChoice {
  /**
   * «Keep mine»: writes at once, over the record this state shows. A field the
   * user did not enter keeps the re-read value. For a deletion it deletes the
   * record as it is shown now.
   */
  readonly keepMine: (() => boolean) | undefined
  /**
   * «Take theirs»: drops the entered values and goes on with the re-read
   * record. None for a deletion: it has not asked about the entered values.
   */
  readonly takeTheirs: (() => boolean) | undefined
  /**
   * «Do not delete», only for a deletion: goes on with the re-read record, and
   * the entered values stay over it.
   */
  readonly keepRecord: (() => boolean) | undefined
}

/**
 * The state of the form, by `state`:
 *
 * - `loading` — the record is not read yet; `readError` — the read failed;
 * - `editing` — the user edits. `notWritten` — the last attempt wrote nothing
 *   and nobody changed the record: say so, «Save» repeats it;
 * - `writing` — an attempt is in flight;
 * - `checking` — it ended in a conflict or without an answer, and the record is
 *   being read again: say «checking», not «not written»;
 * - `unknown` — that read failed: offer «Check again», which is `refresh` of
 *   the views of `reads`; no write until then;
 * - `written`, `deleted` — the end; `key` — the key the record has;
 * - `foreign` — someone else changed the record: `server` is the re-read one,
 *   `differs` — the attributes where it is not what the user sent; for a
 *   deletion and a change of the key also where it is not what the user saw;
 * - `keyTaken` — another record has the entered `key`; input goes on;
 * - `gone` — there is no record of this key any more. After an attempt «keep
 *   mine» creates it anew with every field; otherwise there is nothing to
 *   choose;
 * - `refused` — the server refused for another reason, a conflict that names
 *   no operation of this register included; nothing is written;
 *   input goes on. `places` — the attributes it is about, none for a general
 *   one; an edit of one of them takes the refusal away;
 * - `purged` — the right to read is lost or the session closed: nothing of the
 *   record is kept, the entered values included.
 */
export type RecordFormState = RecordFormFacts &
  (
    | {
        readonly state: "loading"
        readonly readError: CardWriteError | undefined
      }
    | {
        readonly state: "editing"
        readonly notWritten: RecordAction | undefined
      }
    | { readonly state: "writing"; readonly action: RecordAction }
    | { readonly state: "checking"; readonly action: RecordAction }
    | {
        readonly state: "unknown"
        readonly action: RecordAction
        readonly readError: CardWriteError | undefined
      }
    | { readonly state: "written"; readonly key: Values }
    | { readonly state: "deleted"; readonly key: Values }
    | ({
        readonly state: "foreign"
        readonly action: RecordAction
        readonly server: Values
        readonly differs: readonly string[]
      } & RecordChoice)
    | { readonly state: "keyTaken"; readonly key: Values }
    | {
        readonly state: "gone"
        readonly keepMine: (() => boolean) | undefined
        readonly takeTheirs: (() => boolean) | undefined
        readonly keepRecord?: undefined
      }
    | {
        readonly state: "refused"
        readonly action: RecordAction
        readonly error: CardWriteError
        readonly places: readonly string[]
      }
    | { readonly state: "purged" }
  )

/**
 * The form of one record. One press is one attempt: it never repeats a write
 * itself. While an attempt is in flight or judged, `change` takes no input.
 */
export interface RecordFormController {
  /** Immutable; the same object while nothing changed. */
  getState(): RecordFormState
  /** Calls `listener` once per transition; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /**
   * Takes the input of one attribute, of the key too; `error` — the codec
   * refused the text. `false` — the form is not open for it (`open`) or the
   * value of the attribute is unknown: nothing is recorded.
   */
  change(attribute: string, value: unknown, error?: CommandError): boolean
  /** Writes the entered values; `false` — `canSave` is false now. */
  save(): boolean
  /**
   * A snapshot of the view of `key`, one of `reads`: pass each one, as it is,
   * in the order the view gives them, and the current one after `reads` changes.
   */
  read(key: Values, view: RecordView): void
  /** The rights changed. Pass them before the snapshots of the same moment. */
  setRights(rights: RecordRights): void
  /** What leaving the form would lose at the moment of the call. */
  atRisk(): ExitRisk
}

type Verdict =
  /** The record is as the attempt left it: `written`, `deleted`. */
  | { readonly is: "done" }
  /** Nothing was written, and the record is the one the user saw. */
  | { readonly is: "repeat" }
  | { readonly is: "foreign"; readonly server: Values; readonly key: Values }
  | { readonly is: "taken" }
  | { readonly is: "gone" }

interface Attempt {
  readonly action: RecordAction
  /** The key of the record it works over; `undefined` — a new record. */
  readonly from: Values | undefined
  /** The key it writes under; `undefined` — it changes no key. */
  readonly to: Values | undefined
  /** The record the user saw; `{}` for a new one. */
  readonly base: Values
  /** The fields it sends, of a deletion none. */
  readonly sent: Values
  readonly operations: readonly RegisterWriteOperation[]
}

/** Why an attempt is judged: a conflict of its operation, or a lost answer. */
interface Doubt {
  /** The number of the operation in conflict; `undefined` — the answer is lost. */
  readonly conflictAt: number | undefined
}

/** What an attempt is made of: the record the input stands on, and the input. */
interface Edit {
  readonly from: Values | undefined
  /** The seen record, or the initial values of a new one. */
  readonly base: Values
  readonly input: ReadonlyMap<string, unknown>
}

type Plan =
  | { readonly is: "attempt"; readonly attempt: Attempt }
  | { readonly is: "nothing" }
  | { readonly is: "blocked" }
  /** The period makes no key: refused here as the server would refuse it. */
  | { readonly is: "refused"; readonly error: CommandError }

interface Refusal {
  readonly action: RecordAction
  readonly error: CardWriteError
  readonly places: readonly string[]
}

type Phase =
  | {
      readonly at: "open"
      readonly notWritten?: RecordAction
      readonly taken?: Values
      readonly refusal?: Refusal
    }
  | { readonly at: "writing"; readonly attempt: Attempt }
  | {
      readonly at: "judging"
      readonly attempt: Attempt
      readonly doubt: Doubt
      readonly verdict?: Extract<Verdict, { is: "foreign" | "gone" }>
    }
  | { readonly at: "done"; readonly action: RecordAction; readonly key: Values }
  | { readonly at: "purged" }

const OPEN: Phase = { at: "open" }
const NOTHING: Values = {}

const isConfirmed = (view: RecordView | undefined): view is RecordView =>
  view?.status === "ready" && !view.isUnconfirmed

const pick = (values: Values, names: readonly string[]): Values =>
  Object.fromEntries(names.map((name) => [name, values[name]]))

/** Невідоме чи нечитане значення: ні послати, ні звірити його не можна. */
const isKnown = (values: Values, names: readonly string[]): boolean =>
  names.every((name) => values[name] !== undefined)

/**
 * The operation of this register a conflict is about. A conflict of another
 * object (a hook writes those too), of no object or of no operation says
 * nothing of the record: `undefined`, never a guess.
 */
function conflictIn(
  register: CatalogEntryRegister,
  error: CardWriteError
): number | undefined {
  if (!("object" in error) || error.object === undefined) return undefined
  return isAboutAnother(error.object, register)
    ? undefined
    : error.operationIndex
}

/** A form of one record of an independent information register. */
export function createRecordForm(ports: RecordFormPorts): RecordFormController {
  const { register, target, write, periodStart } = ports
  const table = register.records ?? { columns: [], key: [] }
  const columns = new Map(table.columns.map((column) => [column.name, column]))
  const keyNames = recordKeyColumns(table).map(({ name }) => name)
  const fieldNames = [...columns.keys()].filter((n) => !keyNames.includes(n))
  const periodId = standardElementId(register.id, { logicalName: "period" })
  const periodName = table.columns.find(
    (column) => column.id === periodId
  )?.name

  // Рівність T0 має невідоме (`undefined`) за порожнє: тут це сховало б чужу
  // зміну.
  const same = (a: Values, b: Values, names: readonly string[]): boolean =>
    names.every((name) => {
      const column = columns.get(name)
      return (
        column !== undefined &&
        a[name] !== undefined &&
        b[name] !== undefined &&
        sameFieldValue(column, a[name], b[name])
      )
    })

  let rights = ports.rights
  /** Ключ запису, який править форма; немає — запис новий. */
  let origin = target.key
  /** Бачений запис; `null` — його немає, `undefined` — ще не прочитано. */
  let seen: Values | null | undefined
  let initial = target.initial ?? NOTHING
  let input = new Map<string, unknown>()
  let errors: Readonly<Record<string, CommandError>> = {}
  /** Була перша правка: `seen` далі сталий. */
  let touched = false
  let phase: Phase = rights.read ? OPEN : { at: "purged" }
  let reads: readonly Values[] = origin === undefined ? [] : [origin]
  let views: readonly (RecordView | undefined)[] = reads.map(() => undefined)
  /** Нові ключі спроб без відповіді: пізній запис під ними може бути своїм. */
  let lostKeys: readonly Values[] = []

  const baseNow = () => (origin === undefined ? initial : (seen ?? NOTHING))
  const editNow = (): Edit => ({ from: origin, base: baseNow(), input })

  /** Ключ із періодом на початку його кроку; `undefined` — ключа не скласти. */
  function keyOf({ from, base, input }: Edit): Values | undefined {
    const key: Record<string, unknown> = {}
    for (const name of keyNames) {
      const typed = input.has(name) ? input.get(name) : (base[name] ?? null)
      if (name !== periodName) {
        key[name] = typed
        continue
      }
      // Період наявного запису — той, що дала база: обрізати його нема чого.
      if (from !== undefined && !input.has(name)) {
        key[name] = base[name]
        continue
      }
      const start = typeof typed === "string" ? periodStart(typed) : undefined
      if (start === undefined) return undefined
      key[name] = start
    }
    return key
  }

  /** Введене, яке справді відрізняється від бази, без повернутого назад. */
  const changedNames = ({ base, input }: Edit, names: readonly string[]) =>
    names.filter(
      (name) =>
        input.has(name) && !same({ [name]: input.get(name) }, base, [name])
    )

  function plan(edit: Edit): Plan {
    const { from, base, input } = edit
    // Без виміру в `filter` операція накрила б чужі записи.
    if (from !== undefined && !isKnown(base, keyNames)) return { is: "blocked" }
    const key = keyOf(edit)
    if (key === undefined)
      return { is: "refused", error: periodRefusal(from === undefined ? 0 : 1) }
    const values = { ...base, ...Object.fromEntries(input) }
    if (from === undefined) {
      const named = fieldNames.filter((name) => values[name] !== undefined)
      const sent = pick(values, named)
      return attemptOf({
        ...{ from, to: key, base, sent },
        operations: [
          { mode: "merge", filter: key, records: [sent], expected: [] },
        ],
      })
    }
    if (same(key, base, keyNames)) {
      const changed = changedNames(edit, fieldNames)
      if (changed.length === 0) return { is: "nothing" }
      if (!isKnown(base, changed)) return { is: "blocked" }
      const sent = pick(values, changed)
      const expected = [pick(base, changed)]
      return attemptOf({
        ...{ from, to: undefined, base, sent },
        operations: [
          {
            ...{ mode: "merge", filter: pick(base, keyNames) },
            ...{ records: [sent], expected },
          },
        ],
      })
    }
    // Старий запис зникне цілком: усе, чого не названо тут, було б утрачено.
    if (!isKnown(base, fieldNames)) return { is: "blocked" }
    const sent = pick(values, fieldNames)
    return attemptOf({
      ...{ from, to: key, base, sent },
      operations: [
        dropOf(base),
        { mode: "merge", filter: key, records: [sent], expected: [] },
      ],
    })
  }

  const attemptOf = (attempt: Omit<Attempt, "action">): Plan => ({
    is: "attempt",
    attempt: { action: "save", ...attempt },
  })

  const dropOf = (base: Values): RegisterWriteOperation => ({
    ...{ mode: "replace", filter: pick(base, keyNames), records: [] },
    expected: [pick(base, fieldNames)],
  })

  function planRemove(from: Values, base: Values): Attempt | undefined {
    if (!isKnown(base, [...keyNames, ...fieldNames])) return undefined
    return {
      ...{ action: "remove", from, to: undefined, base, sent: NOTHING },
      operations: [dropOf(base)],
    }
  }

  const periodRefusal = (operationIndex: number): CommandError => ({
    ...{ code: "command.invalid", fate: "not_applied", operationIndex },
    ...{ path: `filter.${periodName}`, pathKind: "record" },
    object: { kind: register.kind, name: register.name },
  })

  /*
   * Один суд після `conflict` і втраченої відповіді. Спершу дані, а код і номер
   * операції — лише там, де самі дані відповіді не дають:
   *
   * | перечитано | вирок |
   * | --- | --- |
   * | послане на місці (видалення: запису немає) | done; під новим ключем — лише якщо якась спроба на нього лишилась без відповіді |
   * | запис, який бачила людина | repeat |
   * | новий ключ зайнято: конфлікт саме цієї операції | taken |
   * | те саме: відповіді не було, а старого запису немає | foreign на новому ключі |
   * | запису немає | gone |
   * | інше | foreign |
   *
   * Послане під новим ключем поруч зі старим записом — не «записано»: зміна
   * ключа стирає старий тією самою транзакцією.
   *
   * Відомі обмеження, бо версії запис не має: втрачена спроба дійшла, а до
   * перечитування колега видалив новий запис чи відтворив старий таким самим —
   * форма каже «не записано», і повтор створить запис знову чи дасть конфлікт.
   */
  function judge(
    { action, from, to, base, sent }: Attempt,
    { conflictAt }: Doubt,
    rows: readonly (Values | null)[]
  ): Verdict {
    const sentNames = Object.keys(sent)
    const old = from === undefined ? null : (rows[0] ?? null)
    if (to !== undefined) {
      const there = rows[from === undefined ? 0 : 1] ?? null
      if (there !== null) {
        // Чесна відмова на ключ, якого форма ще не торкалась: запис там чужий,
        // хоч би послані поля й збіглися, — решти їх людина не бачила.
        const mayBeOwn = lostKeys.some((key) => same(key, to, keyNames))
        if (mayBeOwn && old === null && same(there, sent, sentNames))
          return { is: "done" }
        if (conflictAt === (from === undefined ? 0 : 1)) return { is: "taken" }
        if (old === null && conflictAt === undefined)
          return { is: "foreign", server: there, key: to }
      }
      if (from === undefined) return { is: "repeat" }
    }
    if (old === null) return { is: action === "remove" ? "done" : "gone" }
    const compared = action === "remove" || to !== undefined
    if (to === undefined && action === "save" && same(old, sent, sentNames))
      return { is: "done" }
    if (same(old, base, compared ? fieldNames : sentNames))
      return { is: "repeat" }
    return { is: "foreign", server: old, key: from! }
  }

  /** На чому стоїть «Лишити моє»: завжди на перечитаному. */
  function editOfMine(
    { from }: Attempt,
    verdict: Extract<Verdict, { is: "foreign" | "gone" }>
  ): Edit {
    // Запису немає: новий несе все, що людина бачила, і набране.
    if (verdict.is === "gone")
      return { from: undefined, base: seen ?? NOTHING, input }
    const { server, key } = verdict
    // Своє — лише набране: початкове чи бачене значення, хоч його й послано,
    // стерло б чуже. Запис під новим ключем уже має й набраний ключ.
    return {
      ...{ from: key, base: server },
      input:
        key === from
          ? input
          : new Map([...input].filter(([name]) => fieldNames.includes(name))),
    }
  }

  const listeners = new Set<() => void>()
  function commit() {
    state = build()
    for (const listener of [...listeners]) listener()
  }

  /** Просить вигляди; знімок того самого ключа лишається. */
  function ask(keys: readonly (Values | undefined)[]) {
    const wanted = keys.filter((key) => key !== undefined)
    if (
      wanted.length === reads.length &&
      wanted.every((key, i) => key === reads[i])
    )
      return
    views = wanted.map((key) => views[reads.indexOf(key)])
    reads = wanted
  }

  /** До першої правки форма показує підтверджене. */
  function follow(): boolean {
    const [view] = views
    if (origin === undefined || touched || !isConfirmed(view)) return false
    const row = view.rows[0]?.values ?? null
    if (row === seen) return false
    seen = row
    return true
  }

  function clearInput() {
    input = new Map()
    errors = {}
    touched = false
  }

  function erase() {
    if (phase.at === "purged") return
    clearInput()
    seen = undefined
    initial = NOTHING
    lostKeys = []
    // Спроба несла б набране, а вирок — чужий запис; пізня відповідь упізнає
    // чужу фазу й нічого не поверне.
    phase = { at: "purged" }
    ask([origin])
    views = reads.map(() => undefined)
  }

  function open(next: Phase) {
    phase = next
    ask([origin])
    follow()
  }

  function start(attempt: Attempt): boolean {
    const before = phase
    const writing: Phase = { at: "writing", attempt }
    // До виклику: друге натискання й слухач запису мусять бачити зайняту форму.
    phase = writing
    let mutation: Mutation
    try {
      mutation = write(attempt.operations)
    } catch (error) {
      phase = before
      throw error
    }
    void mutation.settled.then((result) => {
      if (phase !== writing) return
      if (result.ok) finish(attempt)
      else fail(attempt, result.error, mutation)
      commit()
    })
    commit()
    return true
  }

  function finish({ action, from, to }: Attempt) {
    phase = { at: "done", action, key: (to ?? from)! }
    ask([])
  }

  /**
   * Місця відмови має лише операція, яка несе значення форми: видалення старого
   * запису називає те, чого людина не вводила.
   */
  function refusalOf(
    { action, from, to }: Pick<Attempt, "action" | "from" | "to">,
    error: CardWriteError
  ): Refusal {
    const index = "operationIndex" in error ? error.operationIndex : undefined
    const isMine =
      action === "save" &&
      index === (from !== undefined && to !== undefined ? 1 : 0)
    const places = isMine
      ? refusalPlaces(error, register).flatMap(({ field }) => field ?? [])
      : []
    return { action, error, places }
  }

  function fail(attempt: Attempt, error: CardWriteError, mutation: Mutation) {
    const { state } = mutationStatus(mutation)
    const conflictAt =
      state === "conflict" ? conflictIn(register, error) : undefined
    const isKnownAsRefused = ["failed", "refused", "conflict"].includes(state)
    if (isKnownAsRefused && conflictAt === undefined)
      return open({
        at: "open",
        refusal: refusalOf(attempt, error),
      })
    phase = {
      ...{ at: "judging", attempt },
      doubt: { conflictAt },
    }
    if (conflictAt === undefined && attempt.to !== undefined)
      lostKeys = [...lostKeys, attempt.to]
    // Показане досі прочитано до відповіді: судити ним не можна.
    views = reads.map(() => undefined)
    ask([attempt.from, attempt.to])
  }

  /** Чи змінився вирок спроби від щойно показаного. */
  function decide(): boolean {
    if (phase.at !== "judging") return false
    const { attempt, doubt, verdict: before } = phase
    // Показаний вирок стоїть, доки не прийде новий: «Лишити моє» все одно
    // звіряє показане на сервері.
    if (!views.every(isConfirmed)) return before === undefined
    const verdict = judge(
      attempt,
      doubt,
      views.map((view) => view?.rows[0]?.values ?? null)
    )
    const { action } = attempt
    switch (verdict.is) {
      case "done":
        finish(attempt)
        return true
      case "repeat":
        open({ at: "open", notWritten: action })
        return true
      case "taken":
        open({ at: "open", taken: attempt.to! })
        return true
      case "gone":
        if (before?.is === "gone") return false
        break
      case "foreign":
        if (before?.is === "foreign" && before.server === verdict.server)
          return false
    }
    phase = { at: "judging", attempt, doubt, verdict }
    return true
  }

  /** Форма бере правку й дає запис: запис прочитано, право є. */
  function isOpen(): boolean {
    if (phase.at !== "open" || !rights.write) return false
    return origin === undefined || (!!seen && isKnown(seen, keyNames))
  }

  function take(edit: Edit) {
    origin = edit.from
    seen = edit.from === undefined ? undefined : edit.base
    if (edit.from === undefined) initial = edit.base
    input = new Map(edit.input)
    errors = {}
    touched = true
  }

  function choiceOf(judged: Extract<Phase, { at: "judging" }>): RecordChoice {
    const { attempt, verdict } = judged
    const removes = attempt.action === "remove" && verdict?.is === "foreign"
    const edit = verdict && editOfMine(attempt, verdict)
    const drop = removes ? planRemove(verdict.key, verdict.server) : undefined
    const next = edit && !removes ? plan(edit) : undefined
    // Невідоме поле новий запис загубив би: старого вже немає.
    const isWhole = verdict?.is !== "gone" || isKnown(seen ?? {}, fieldNames)
    const offers =
      rights.write &&
      isWhole &&
      (drop !== undefined || next?.is === "attempt" || next?.is === "nothing")
    /** Далі — з перечитаним записом; `settle` вирішує, що стає з набраним. */
    const goOn = (settle: () => void): boolean => {
      if (phase !== judged) return false
      settle()
      initial = NOTHING
      if (verdict?.is === "foreign") {
        origin = verdict.key
        seen = verdict.server
      } else seen = null
      open(OPEN)
      commit()
      return true
    }
    return {
      keepMine: offers
        ? () => {
            if (phase !== judged || !rights.write) return false
            if (drop !== undefined) {
              seen = verdict?.is === "foreign" ? verdict.server : seen
              return start(drop)
            }
            take(edit!)
            if (next?.is === "attempt") return start(next.attempt)
            // Своє вже все на місці, чуже лишилось: писати нема чого.
            phase = { at: "done", action: "save", key: origin! }
            ask([])
            commit()
            return true
          }
        : undefined,
      takeTheirs: removes ? undefined : () => goOn(clearInput),
      keepRecord: removes
        ? // Без набраного форма знову йде за показом.
          () => goOn(() => (touched = input.size > 0))
        : undefined,
    }
  }

  function removerOf(): (() => boolean) | undefined {
    if (!isOpen() || origin === undefined || !seen) return undefined
    const from = origin
    // Згода — на показане в питанні: змінений відтоді запис відмовить сервер.
    const attempt = planRemove(from, seen)
    return attempt && (() => isOpen() && origin === from && start(attempt))
  }

  function hasInput(): boolean {
    if (phase.at === "done" || phase.at === "purged") return false
    if (input.size === 0) return false
    if (Object.keys(errors).length > 0) return true
    const edit = editNow()
    const names = [...input.keys()]
    if (edit.from === undefined)
      return names.some(
        (name) =>
          !same(
            { [name]: input.get(name) },
            { [name]: edit.base[name] ?? null },
            [name]
          )
      )
    const key = keyOf(edit)
    // Інший момент того самого кроку — той самий запис.
    return (
      key === undefined ||
      !same(key, edit.base, keyNames) ||
      changedNames(edit, fieldNames).length > 0
    )
  }

  function build(): RecordFormState {
    const isPurged = phase.at === "purged"
    const open = isOpen()
    const edit = editNow()
    const next = open ? plan(edit) : undefined
    const remove = removerOf()
    const blockedKey = phase.at === "open" && !!seen && !isKnown(seen, keyNames)
    const judged = phase.at === "judging" ? phase : undefined
    const choice = judged?.verdict && choiceOf(judged)
    const facts: RecordFormFacts = {
      values: isPurged
        ? NOTHING
        : { ...edit.base, ...Object.fromEntries(input) },
      edited: new Set(input.keys()),
      errors,
      seen: seen ?? undefined,
      reads,
      open,
      writable: rights.write,
      unsent: hasInput(),
      canSave:
        open &&
        Object.keys(errors).length === 0 &&
        (next?.is === "attempt" || next?.is === "refused"),
      saveBlocked:
        next?.is === "blocked" ||
        blockedKey ||
        (choice !== undefined && choice.keepMine === undefined && rights.write)
          ? "unknown-value"
          : undefined,
      remove,
      removeBlocked:
        blockedKey || (open && origin !== undefined && remove === undefined)
          ? "unknown-value"
          : undefined,
    }
    return { ...facts, ...stateNow(choice) } as RecordFormState
  }

  type StateFields<S = RecordFormState> = S extends unknown
    ? Omit<S, keyof RecordFormFacts>
    : never

  function stateNow(
    choice: ReturnType<typeof choiceOf> | undefined
  ): StateFields {
    switch (phase.at) {
      case "purged":
        return { state: "purged" }
      case "done": {
        const { action, key } = phase
        return { state: action === "remove" ? "deleted" : "written", key }
      }
      case "writing":
        return { state: "writing", action: phase.attempt.action }
      case "judging": {
        const { attempt, verdict } = phase
        const { action } = attempt
        if (verdict !== undefined && choice !== undefined) {
          if (verdict.is === "gone")
            return { state: "gone", ...choice, keepRecord: undefined }
          const { server } = verdict
          const { base, sent, from, to } = attempt
          // Послане могло збігтися з чужим; тоді зміну видно лише проти баченого.
          const isOld = verdict.key === from
          const sides = [
            ...(action === "save"
              ? [{ side: sent, names: Object.keys(sent) }]
              : []),
            ...(action === "remove" || (isOld && to !== undefined)
              ? [{ side: base, names: fieldNames }]
              : []),
          ]
          return {
            ...{ state: "foreign", action, server, ...choice },
            differs: fieldNames.filter((name) =>
              sides.some(
                ({ side, names }) =>
                  names.includes(name) && !same(side, server, [name])
              )
            ),
          }
        }
        // Поки котресь читання ще йде, збій іншого — не кінець.
        const failure = views.find((view) => view?.status === "error")
        return failure !== undefined &&
          views.every((view) => view?.status === "error" || isConfirmed(view))
          ? { state: "unknown", action, readError: failure.error }
          : { state: "checking", action }
      }
      case "open": {
        const { refusal, taken, notWritten } = phase
        if (refusal !== undefined) return { state: "refused", ...refusal }
        if (taken !== undefined) return { state: "keyTaken", key: taken }
        if (origin !== undefined && seen === undefined) {
          const [view] = views
          const readError = view?.status === "error" ? view.error : undefined
          return { state: "loading", readError }
        }
        if (origin !== undefined && seen === null)
          return { state: "gone", keepMine: undefined, takeTheirs: undefined }
        return { state: "editing", notWritten }
      }
    }
  }

  let state = build()
  return {
    getState: () => state,
    subscribe(listener) {
      const entry = () => listener()
      listeners.add(entry)
      return () => void listeners.delete(entry)
    },
    change(attribute, value, error) {
      if (!isOpen() || !columns.has(attribute)) return false
      // Значення, якого застосунок не знає, правка стерла б наосліп.
      if (seen && seen[attribute] === undefined) return false
      input = new Map(input).set(attribute, value ?? null)
      errors = Object.fromEntries([
        ...Object.entries(errors).filter(([name]) => name !== attribute),
        ...(error === undefined ? [] : [[attribute, error] as const]),
      ])
      touched = true
      if (phase.at === "open") {
        const { taken, refusal } = phase
        phase = {
          at: "open",
          ...(refusal === undefined || refusal.places.includes(attribute)
            ? {}
            : { refusal }),
          ...(taken === undefined || keyNames.includes(attribute)
            ? {}
            : { taken }),
        }
      }
      commit()
      return true
    },
    save() {
      // `isOpen` окремо: стан ще старий, доки `write` не повернувся.
      if (!isOpen() || !state.canSave) return false
      const edit = editNow()
      const next = plan(edit)
      if (next.is === "refused") {
        const { error } = next
        const places = periodName === undefined ? [] : [periodName]
        phase = { at: "open", refusal: { action: "save", error, places } }
        commit()
        return true
      }
      if (next.is !== "attempt") return false
      // Повернуте до баченого чи початкового — не правка: інакше «Лишити моє»
      // послало б його поверх чужої зміни того поля.
      const isKeyed = next.attempt.to !== undefined
      const kept = changedNames(edit, [
        ...fieldNames,
        ...(isKeyed ? keyNames : []),
      ])
      input = new Map(kept.map((name) => [name, input.get(name)]))
      return start(next.attempt)
    },
    read(key, view) {
      if (!rights.read) return
      const at = reads.findIndex(
        (asked) => asked === key || same(asked, key, keyNames)
      )
      if (at === -1) return
      if (
        view.status === "purged" ||
        view.error?.code === "command.forbidden"
      ) {
        erase()
        return commit()
      }
      const before = views[at]
      views = views.map((held, i) => (i === at ? view : held))
      if (phase.at === "purged" && isConfirmed(view)) phase = OPEN
      const loading = phase.at === "open" && seen === undefined
      const isNews =
        phase.at === "open"
          ? follow() || (loading && before?.error !== view.error)
          : decide()
      if (isNews) commit()
    },
    setRights(next) {
      if (next.read === rights.read && next.write === rights.write) return
      rights = { read: next.read, write: next.write }
      if (!rights.read) erase()
      commit()
    },
    atRisk() {
      if (phase.at === "writing") return "saving"
      const isLost =
        phase.at === "judging" &&
        phase.verdict === undefined &&
        phase.doubt.conflictAt === undefined
      return isLost || state.unsent ? "unsaved" : "nothing"
    },
  }
}
