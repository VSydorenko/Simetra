/** The platform's standard action vocabulary. */
export const STANDARD_ACTIONS = [
  "read",
  "administerRights",
  "create",
  "update",
  "markDeletion",
  "delete",
  "post",
  "unpost",
  "append",
  "write",
  "publish",
  "unpublish",
  "acceptInvitation",
  "provisionPrincipal",
  "use",
] as const

/** A word of the platform's standard action vocabulary. */
export type StandardAction = (typeof STANDARD_ACTIONS)[number]

/** A DML statement kind an action performs on the object's own table. */
export type Dml = "insert" | "update" | "delete"

/**
 * What an action writes itself. A requirement carries no effects: an action
 * that requires `update` does not inherit its writes.
 */
export interface ActionEffects {
  dml: readonly Dml[]
  /** `"all"` — every header column; otherwise canonical column names. */
  header: "all" | readonly string[]
  tabularSections: boolean
}

/** A standard action of a kind with its direct requirements and effects. */
export interface KindAction {
  name: StandardAction
  /** Direct edges of the kind only, without the general `read` edge. */
  requires: readonly StandardAction[]
  effects: ActionEffects
  // Журнал (ADR-0191): хто додає запис, той не завжди сміє його читати.
  /**
   * The action writes without returning the row, so it does not get the general
   * `read` edge of {@link actionRequires}.
   */
  withoutRead?: true
  // ADR-0205: заборона не лишає права, про яке автор ролі не згадав. Факт стоїть
  // на дії, яку знімають, бо `read` у всіх видів одна.
  /**
   * Denying any of these actions denies this one too, on the same object,
   * extent and dimension. A role keeps it by granting it explicitly.
   */
  deniedWith?: readonly StandardAction[]
  // Факт реєстру, а не гілка за видом (`docs/architecture/rights.md` «Словник
  // дій і граф вимог»): регістр не має `create`/`update`/`delete`, лише
  // `append` і `write`, а константа вставляє через `update`.
  /**
   * The natural action of its DML: it covers `effects.dml` for the rows that
   * are not the command's root row. At most one such action per DML.
   */
  natural?: true
  /**
   * A transition action: the transition column it changes and the direction.
   * Without `from`/`to` there is no direction (`markDeletion` goes both
   * ways). Neither `"all"` nor a custom action touches a transition column.
   */
  transition?: { column: string; from?: boolean; to?: boolean }
  /**
   * A coupled column: after the action the row holds `value` in `column`,
   * whatever it held before. The column is in `effects.header` when the
   * action writes it, otherwise the action leaves it unchanged.
   */
  coupled?: { column: string; value: boolean }
  // Платформна дія виконується лише функцією платформи (спека запрошень §5):
  // її не розгортає жоден `grantAll`, `withAction` чи `fullAccess`, і жоден
  // грант не називає — інакше право прийняти запрошення стало б правом
  // вписати будь-кого в чужий рядок членства.
  /**
   * A platform action: only a platform function performs it. No grant, set,
   * delta or `fullAccess` gives it. Its header is the user column of the
   * membership catalog, which the rights contract resolves; `effects.header`
   * stays empty.
   */
  platform?: true
}

/**
 * Canonical names of the columns only a transition action writes: the
 * transition column and the header of every action with a transition
 * (`posted_at`, `posted_by_id` next to `posted`). The one source for `"all"`
 * expansion, the save keys, the insert grant and the custom-action check.
 */
export function transitionWrittenColumns(
  actions: readonly KindAction[]
): string[] {
  return [
    ...new Set(
      actions.flatMap((a) =>
        a.transition === undefined
          ? []
          : [
              a.transition.column,
              ...(a.effects.header === "all" ? [] : a.effects.header),
            ]
      )
    ),
  ]
}

/** The extent forms a kind can restrict an action to (rights contract). */
export type RightsExtentForm = "any" | "own" | "dimension"

const NO_EFFECTS: ActionEffects = {
  dml: [],
  header: [],
  tabularSections: false,
}

export const readAction: KindAction = {
  name: "read",
  requires: [],
  effects: NO_EFFECTS,
}

// Без `read` у вимогах: право на звіт не дає даних, а рядки обмежує RLS джерел
// (спека звітів §6).
/** Using an object that has no rows of its own (a report). */
export const useAction: KindAction = {
  name: "use",
  requires: [],
  effects: NO_EFFECTS,
}

/**
 * Запис у довідники прав — окрема дія, а не звичайні create/update: її видають
 * явно, бо зміна прав сама є приростом прав.
 */
export const administerRightsAction: KindAction = {
  name: "administerRights",
  requires: ["read"],
  effects: {
    dml: ["insert", "update", "delete"],
    header: "all",
    tabularSections: true,
  },
}

export const deleteAction: KindAction = {
  name: "delete",
  requires: [],
  effects: { dml: ["delete"], header: [], tabularSections: false },
  natural: true,
}

export const markDeletionAction: KindAction = {
  name: "markDeletion",
  requires: [],
  effects: {
    dml: ["update"],
    header: ["deletionMark"],
    tabularSections: false,
  },
  transition: { column: "deletionMark" },
}

/**
 * `markDeletion` of an object with a conditional `publicRead`: the mark in
 * either direction also unpublishes the row.
 */
// Позначений рядок не публікується (Р-D1-10): зняття позначки дає чернетку, а
// не повертає публікацію, тож `published = false` в обидва боки позначки.
export const unpublishingMarkDeletionAction: KindAction = {
  ...markDeletionAction,
  effects: {
    ...markDeletionAction.effects,
    header: ["deletionMark", "published"],
  },
  coupled: { column: "published", value: false },
}

// Лише умовний `publicRead` (Р-D1-8): перехід однієї колонки, без `requires`
// — дія вимагає лише `read` через загальне ребро `actionRequires`. Позначений
// рядок не публікується (Р-D1-10): позначку дія не змінює, тож вона мусить
// бути знятою.
export const publishAction: KindAction = {
  name: "publish",
  requires: [],
  effects: {
    dml: ["update"],
    header: ["published"],
    tabularSections: false,
  },
  transition: { column: "published", from: false, to: true },
  coupled: { column: "deletionMark", value: false },
}

export const unpublishAction: KindAction = {
  name: "unpublish",
  requires: [],
  effects: {
    dml: ["update"],
    header: ["published"],
    tabularSections: false,
  },
  transition: { column: "published", from: true, to: false },
}

// Не в `actions` виду: дія є лише там, де діють запрошення, а це рішення
// проєкту, якого реєстр не бачить. Додає її компілятор тим самим рішенням, що
// відкриває видалення учасника (спека запрошень §1, §4).
/**
 * Accepting an invitation (invitations spec §5): the user column of a pending
 * member row becomes the current user. The compiler adds it to the membership
 * catalog of a scope kind with invitations.
 */
export const acceptInvitationAction: KindAction = {
  name: "acceptInvitation",
  requires: [],
  effects: { dml: ["update"], header: [], tabularSections: false },
  platform: true,
}

// Одне слово, дві дії з різними ефектами (Р-ПМ1-4): на довіднику членства
// провізія заповнює колонку користувача рядка, що очікує, на «Користувачах» —
// вставляє рядок службового користувача. Грант не називає жодної з них.
/**
 * Provisioning a service user (principals spec §5.2) on a membership catalog:
 * the user column of a pending member row becomes the service user. The
 * compiler adds it to a membership catalog only with the `principals` setting.
 */
export const provisionPrincipalMemberAction: KindAction = {
  name: "provisionPrincipal",
  requires: [],
  effects: { dml: ["update"], header: [], tabularSections: false },
  platform: true,
}

/**
 * Provisioning a service user on the Users catalog (global level): inserts
 * the service user's row — key, name and `userKind`. Its header is resolved
 * by the rights contract, `effects.header` stays empty.
 */
export const provisionPrincipalUsersAction: KindAction = {
  name: "provisionPrincipal",
  requires: [],
  effects: { dml: ["insert"], header: [], tabularSections: false },
  platform: true,
}

/** Words of the platform actions: no grant may name them. */
export const PLATFORM_ACTIONS: ReadonlySet<string> = new Set<string>(
  [
    acceptInvitationAction,
    provisionPrincipalMemberAction,
    provisionPrincipalUsersAction,
  ].map((action) => action.name)
)

export function createAction(tabularSections: boolean): KindAction {
  return {
    name: "create",
    requires: [],
    effects: { dml: ["insert"], header: "all", tabularSections },
    natural: true,
  }
}

export function updateAction(
  tabularSections: boolean,
  dml: readonly Dml[] = ["update"]
): KindAction {
  return {
    name: "update",
    requires: [],
    effects: { dml, header: "all", tabularSections },
    natural: true,
  }
}

// Рухи пише оболонка проведення привілейованим шляхом, а не дія, тож ефект
// post/unpost — ознака проведення в шапці й коли/ким (`postedBy` лише там, де є
// довідник користувачів: контракт зводить шапку до наявних колонок).
const POSTING_HEADER = ["posted", "postedAt", "postedBy"] as const

export const postAction: KindAction = {
  name: "post",
  requires: ["update"],
  effects: {
    dml: ["update"],
    header: POSTING_HEADER,
    tabularSections: false,
  },
  transition: { column: "posted", from: false, to: true },
}

export const unpostAction: KindAction = {
  name: "unpost",
  requires: ["post"],
  effects: {
    dml: ["update"],
    header: POSTING_HEADER,
    tabularSections: false,
  },
  transition: { column: "posted", from: true, to: false },
}

/**
 * Words of the actions that go both ways: a transition without `from`/`to`.
 * A command that runs such an action says the direction (`mark`). The set is
 * filtered by the transition of the listed action definitions, not by names;
 * the list itself is hand-kept, and a test walks every kind of the registry
 * so that a two-way action missing from it fails.
 */
export const TWO_WAY_ACTIONS: ReadonlySet<string> = new Set<string>(
  [
    markDeletionAction,
    unpublishingMarkDeletionAction,
    publishAction,
    unpublishAction,
    postAction,
    unpostAction,
  ]
    .filter(
      (action) =>
        action.transition !== undefined &&
        action.transition.from === undefined &&
        action.transition.to === undefined
    )
    .map((action) => action.name)
)

/**
 * Adds records and nothing else (ADR-0191): no right to read, change or delete
 * them follows from it. Denying `read` or `write` removes it as well
 * (ADR-0205).
 */
export const appendAction: KindAction = {
  name: "append",
  requires: [],
  effects: { dml: ["insert"], header: "all", tabularSections: false },
  withoutRead: true,
  deniedWith: ["read", "write"],
  natural: true,
}

// Вставку судить `append`: на кожен DML природна дія одна, тож `write` її в
// ефектах не має, а вимагає.
export const writeAction: KindAction = {
  name: "write",
  requires: ["append"],
  effects: {
    dml: ["update", "delete"],
    header: "all",
    tabularSections: false,
  },
  natural: true,
}

/** The reference vocabulary of a record kind: read plus the four writes. */
export function recordActions(tabularSections: boolean): readonly KindAction[] {
  return [
    readAction,
    createAction(tabularSections),
    updateAction(tabularSections),
    markDeletionAction,
    deleteAction,
  ]
}

/**
 * The vocabulary of a record kind whose rows are never deleted or marked for
 * deletion (the languages catalog role): read, create, update.
 */
export function noDeleteActions(
  tabularSections: boolean
): readonly KindAction[] {
  return [
    readAction,
    createAction(tabularSections),
    updateAction(tabularSections),
  ]
}

/**
 * Direct requirements of an action plus the general edge: every action that
 * writes something requires `read`, unless the action says `withoutRead`.
 */
export function actionRequires(action: {
  requires: readonly string[]
  effects: ActionEffects
  withoutRead?: true
}): string[] {
  const edges = [...action.requires]
  // Загальне ребро: без права читати рядок писати його нема сенсу.
  if (
    action.effects.dml.length > 0 &&
    action.withoutRead !== true &&
    !edges.includes("read")
  ) {
    edges.push("read")
  }
  return edges
}

/**
 * Transitive closure of requirements: every action maps to the sorted set of
 * actions it needs, without itself. Throws on a cycle; the compiler rejects
 * cycles earlier with a diagnostic.
 */
export function closeRequires(
  actions: readonly { name: string; requires: readonly string[] }[]
): ReadonlyMap<string, readonly string[]> {
  const direct = new Map(actions.map((a) => [a.name, a.requires]))
  const closed = new Map<string, readonly string[]>()
  const visiting = new Set<string>()
  const close = (name: string): readonly string[] => {
    const known = closed.get(name)
    if (known !== undefined) return known
    if (visiting.has(name)) throw new Error(`requires cycle at "${name}"`)
    visiting.add(name)
    const all = new Set<string>()
    for (const edge of direct.get(name) ?? []) {
      all.add(edge)
      for (const deeper of close(edge)) all.add(deeper)
    }
    visiting.delete(name)
    all.delete(name)
    const sorted = [...all].sort()
    closed.set(name, sorted)
    return sorted
  }
  for (const a of actions) close(a.name)
  return closed
}
