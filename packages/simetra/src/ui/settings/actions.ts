import {
  mutationStatus,
  type CardInput,
  type CardReader,
  type CardSnapshot,
  type DataWriter,
  type Mutation,
  type MutationResult,
} from "simetra/data"
import type {
  DocumentBody,
  DocumentBodySchemas,
  DocumentKind,
} from "simetra/model"
import {
  NOT_READ,
  bodyIsRead,
  foundDocument,
  judgeBody,
  openedDocument,
  versionPairOf,
  type DocumentFields,
  type SettingsBodyBase,
  type SettingsDocument,
  type SettingsDocumentBase,
  type SettingsError,
  type VersionPair,
} from "./documents"

/**
 * How an action ended. `base` — what the next action over the document takes;
 * `undefined` after a deletion, or when the version the action left is not
 * known: open the document again. A refusal carries its `error` for
 * `RefusalText`: `command.conflict` — someone else changed or deleted the
 * document, nothing was written over; `error.fate` `unknown` — it is not known
 * whether the action was written.
 */
export type SettingsDocumentResult<
  B extends SettingsDocumentBase = SettingsDocumentBase,
> =
  | { readonly ok: true; readonly base: B | undefined }
  | { readonly ok: false; readonly error: SettingsError }

/**
 * The actions over the documents of the person. Actions over one document go
 * one at a time, in the order of the calls: each starts from the base the
 * previous one left, so a rename and a save called together both succeed. The
 * promise resolves with the refusal too and rejects only for a mistake in the
 * call.
 */
export interface SettingsDocumentActions {
  /**
   * Creates a document. Take `key` once per new document
   * (`crypto.randomUUID()`) and pass the same one on every attempt: a repeat
   * after a lost answer gives no second document, the later name and body win.
   * Never share a key between tabs: the later tab would replace the document of
   * the other one without a conflict.
   * The list shows the new document at once; one found after a lost answer
   * comes with the next `refresh()` of the list.
   */
  create(input: {
    readonly key: string
    /** The id of the object or the report the document belongs to. */
    readonly target: string
    readonly name: string
    readonly body: DocumentBody
  }): Promise<SettingsDocumentResult<SettingsBodyBase>>
  /** Replaces the body; only over a base handed out with a body. */
  save(input: {
    readonly id: string
    readonly base: SettingsBodyBase
    readonly body: DocumentBody
  }): Promise<SettingsDocumentResult<SettingsBodyBase>>
  /** Changes the name only, also of a document whose body is unreadable. */
  rename<B extends SettingsDocumentBase>(input: {
    readonly id: string
    readonly base: B
    readonly name: string
  }): Promise<SettingsDocumentResult<B>>
  /** Deletes the document: it leaves the list. */
  remove(input: {
    readonly id: string
    readonly base: SettingsDocumentBase
  }): Promise<SettingsDocumentResult>
}

export type OpenCard = (input: CardInput) => CardReader

/** What the actions work through: the writer and the card reader of T4. */
export interface ActionPorts {
  readonly fields: DocumentFields
  readonly schemas: DocumentBodySchemas
  readonly writer: DataWriter
  readonly open: OpenCard | undefined
}

/** The actions of one document: the last one and where the bases moved. */
interface Chain {
  tail: Promise<void>
  /** База, яку взяла власна дія, → база, яку вона лишила; значень тут немає. */
  readonly moved: Map<string, VersionPair>
}

const pairKey = ({ version, versionEpoch }: VersionPair) =>
  JSON.stringify([versionEpoch ?? null, version])

const noop = () => {}

/** `conflict` без відповіді сервера: документ за ключем уже не той. */
export const TAKEN = {
  ok: false,
  error: { code: "command.conflict", fate: "not_applied" },
} as const

/** The actions over the documents; one instance orders its own actions. */
export function documentActions(ports: ActionPorts): SettingsDocumentActions {
  const { fields, schemas, writer, open } = ports
  const { object, body: bodyField, name: nameField } = fields
  const chains = new Map<string, Chain>()

  /** Runs the action once the previous one over the document has settled. */
  function inTurn<R>(
    id: string,
    run: (moved: Chain["moved"]) => Promise<R>
  ): Promise<R> {
    let chain = chains.get(id)
    if (chain === undefined) {
      chain = { tail: Promise.resolve(), moved: new Map() }
      chains.set(id, chain)
    }
    const { tail, moved } = chain
    const done = tail.then(() => run(moved))
    chain.tail = done.then(noop, noop)
    return done
  }

  /** The base after the own actions that started from it. */
  // Чужий запис сюди не потрапляє, тож по ньому база не рухається і сервер
  // відповідає `conflict`.
  function latest(moved: Chain["moved"], base: VersionPair): VersionPair {
    let at = versionPairOf(base)
    for (let next = moved.get(pairKey(at)); next !== undefined;) {
      at = next
      next = moved.get(pairKey(at))
    }
    return at
  }

  async function write<B extends SettingsDocumentBase>(
    moved: Chain["moved"],
    base: B,
    send: (at: { expectedVersion: number; versionEpoch?: string }) => Mutation
  ): Promise<SettingsDocumentResult<B>> {
    const at = latest(moved, base)
    const { version: expectedVersion, ...epoch } = at
    const result = await settle(send({ expectedVersion, ...epoch }))
    if (!result.ok) return result
    const next = writtenPair(result)
    if (next === undefined) return { ok: true, base: undefined }
    moved.set(pairKey(at), next)
    return { ok: true, base: { ...base, ...next } }
  }

  /** The row of the key as the server has it now. */
  async function readBack(key: string) {
    const { read, card } = await readCard(open, { object, id: key })
    if (!read || card === undefined) return "not-read"
    const { row } = card
    if (row === undefined || row.state === "removed") return "absent"
    return row.state === "hidden" || !bodyIsRead(card, fields)
      ? "not-read"
      : row
  }

  return {
    async create({ key, target, name, body }) {
      const judged = judgeBody(bodyField, body, schemas)
      if ("error" in judged) return { ok: false, error: judged.error }
      const { kind } = body
      const values = { [nameField.name]: name, [bodyField.name]: judged.body }
      const send = () =>
        writer.create(
          object,
          { ...values, [fields.kind]: kind, [fields.target]: target },
          { key }
        )

      const attempt = async (
        moved: Chain["moved"],
        repeat: boolean
      ): Promise<SettingsDocumentResult<SettingsBodyBase>> => {
        const result = await settle(send())
        if (result.ok) {
          const pair = writtenPair(result)
          return { ok: true, base: pair && { ...pair, bodySeen: true } }
        }
        if (!mayExist(result.error)) return result
        const row = await readBack(key)
        if (row === "not-read") return result
        // Рядка немає — спроба нічого не записала. Повтор один: далі вирішує
        // людина.
        if (row === "absent") return repeat ? attempt(moved, false) : result
        const found = foundDocument(row, fields, { kind, target, values })
        if (found === "taken") return TAKEN
        const base = { ...versionPairOf(row), bodySeen: true } as const
        if (found === "same") return { ok: true, base }
        return write(moved, base, (at) => writer.update(object, key, found, at))
      }
      return inTurn(key, (moved) => attempt(moved, true))
    },

    async save({ id, base, body }) {
      if (base.bodySeen !== true)
        throw new TypeError(
          "save: the base was not handed out together with a body. " +
            "A body is saved only over the one the person saw, so an unreadable or unopened document is never written over. " +
            'Open the document and pass the base of its "ready" state; to change only the name, call rename. (ui.settings-body-unseen)'
        )
      const judged = judgeBody(bodyField, body, schemas)
      if ("error" in judged) return { ok: false, error: judged.error }
      return inTurn(id, (moved) =>
        write(moved, base, (at) =>
          writer.update(object, id, { [bodyField.name]: judged.body }, at)
        )
      )
    },

    rename: ({ id, base, name }) =>
      inTurn(id, (moved) =>
        write(moved, base, (at) =>
          writer.update(object, id, { [nameField.name]: name }, at)
        )
      ),

    remove: ({ id, base }) =>
      inTurn(id, async (moved) => {
        const { version: expectedVersion, ...epoch } = latest(moved, base)
        const result = await settle(
          writer.markDeletion(object, id, true, { expectedVersion, ...epoch })
        )
        // База після видалення не рухається: збереження, що чекало за ним,
        // дістане `conflict`, а не зникне разом із документом.
        return result.ok ? { ok: true, base: undefined } : result
      }),
  }
}

/**
 * Reads the document anew: only with `read` the card says what the server has
 * now. No card at all — there is no runtime or no place for one more view.
 */
export async function readCard(
  open: OpenCard | undefined,
  input: CardInput
): Promise<{ readonly read: boolean; readonly card?: CardSnapshot }> {
  const reader = open?.(input)
  if (reader === undefined) return { read: false }
  let release: () => void
  try {
    release = reader.subscribe(noop)
  } catch {
    // Місця для вигляду немає: про документ нічого не відомо.
    return { read: false }
  }
  try {
    const read = (await reader.reread()) === "read"
    return { read, card: reader.getSnapshot() }
  } finally {
    release()
  }
}

/** The document as the server has it now, not as the page still holds it. */
export async function readDocument<K extends DocumentKind>(
  open: OpenCard | undefined,
  fields: DocumentFields,
  kind: K,
  schemas: DocumentBodySchemas,
  id: string
): Promise<SettingsDocument<K>> {
  const { read, card } = await readCard(open, { object: fields.object, id })
  return read && card !== undefined
    ? openedDocument(card, fields, kind, schemas, noop)
    : { state: "failed", error: card?.error ?? NOT_READ, retry: undefined }
}

/** Awaits the mutation and takes its refusal out of the journal. */
// Відмову дістає викликач. Залишена в журналі, вона далі тримала б там тіло, а
// рядок — у переліку, хоч би що з ним сталося.
async function settle(mutation: Mutation): Promise<MutationResult> {
  const result = await mutation.settled
  if (result.ok) return result
  const status = mutationStatus(mutation)
  if ("dismiss" in status) status.dismiss()
  else if ("cancel" in status) status.cancel?.()
  return result
}

/** The version the own write left on the row. */
function writtenPair(
  result: Extract<MutationResult, { ok: true }>
): VersionPair | undefined {
  const version = result.writtenVersions.at(-1)
  if (version === undefined) return undefined
  return versionPairOf({ version, versionEpoch: result.versionEpoch })
}

/** Whether a refused create may have a row under its key. */
// Стан запису (`DataError`) відмовляє до відправлення; помилка без долі —
// невідомий наслідок.
function mayExist(error: SettingsError): boolean {
  if (!error.code.startsWith("command.")) return false
  if ("reason" in error && error.reason === "exists") return true
  return !("fate" in error) || error.fate !== "not_applied"
}
