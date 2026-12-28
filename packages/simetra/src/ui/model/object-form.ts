import type { FormAnswer } from "./form-controller"

// Ключ ТЧ у типі сутності (`entities.d.ts`): решта ключів — реквізити шапки.
type SectionsKey = "tabularSections"

type FieldName<E> = Exclude<Extract<keyof E, string>, SectionsKey>

type Sections<E> = E extends { tabularSections: infer S } ? S : object

type SectionName<E> = Extract<keyof Sections<E>, string>

type Row<
  E,
  S extends SectionName<E>,
> = Sections<E>[S] extends readonly (infer R)[] ? R : never

type RowName<E, S extends SectionName<E>> = Extract<keyof Row<E, S>, string>

// Члени з ТЧ — за розділами, щоб `section` звужувала й `attribute`.
type SectionEdit<E, S extends SectionName<E>> = S extends string
  ? | {
        readonly type: "cell"
        readonly section: S
        readonly rowId: string
        readonly attribute: RowName<E, S>
      }
    | {
        readonly type: "add" | "remove"
        readonly section: S
        readonly rowId: string
      }
    | { readonly type: "order"; readonly section: S }
  : never

/**
 * The edit a person has just finished, the reason `change` runs. `rebase` is
 * the form taking a newer server row under the same edits.
 */
export type FormEdit<E extends object> =
  | { readonly type: "field"; readonly field: FieldName<E> }
  | SectionEdit<E, SectionName<E>>
  | { readonly type: "rebase" }

/** One line of a tabular section of the draft. */
export interface FormDraftLine<R> {
  /** The key of the line, the `rowId` of its edits. */
  readonly id: string
  /** As {@link FormDraft.get}, for an attribute of the line. */
  get<A extends Extract<keyof R, string>>(attribute: A): R[A] | null | undefined
  /** As {@link FormDraft.set}, for an attribute of the line. */
  set<A extends Extract<keyof R, string>>(
    attribute: A,
    value: R[A] | null
  ): FormAnswer
}

/**
 * What `change` reads and writes: the values the form shows. It has no way to
 * add or remove a line.
 */
export interface FormDraft<E extends object> {
  /**
   * The value of a header field in its logical type; `null` — empty;
   * `undefined` — not known, or an input the field does not accept.
   */
  get<F extends FieldName<E>>(field: F): E[F & keyof E] | null | undefined
  /** Writes a header field as a person would; the answer says if it was taken. */
  set<F extends FieldName<E>>(
    field: F,
    value: E[F & keyof E] | null
  ): FormAnswer
  /** The lines of a tabular section in the shown order. */
  lines<S extends SectionName<E>>(
    section: S
  ): readonly FormDraftLine<Row<E, S>>[]
}

/**
 * The form code of one object.
 */
// Метод, а не властивість-функція: лише так форму типу сутності можна стерти
// до `ObjectForm` без `any`. `void | undefined`, бо під голий `void` TypeScript
// прийняв би й `async`: записане після `await` форма вже не чекає.
export interface ObjectFormCode<E extends object> {
  change(args: { change: FormEdit<E>; draft: FormDraft<E> }): void | undefined
}

// Імена виконавець бере з каталогу під час виконання, тож стертий тип сутності
// приймає будь-яке: порожній `object` не дав би назвати жодного поля.
interface AnyEntity {
  [field: string]: unknown
  tabularSections: Record<string, Record<string, unknown>[]>
}

/** The form code with its entity type erased, as the platform keeps it. */
export type ObjectForm = ObjectFormCode<AnyEntity>

/**
 * The lazy imports of the form code by `"<Kind>.<Name>"`, as the generated
 * `object-forms.ts` lists them.
 */
export type ObjectForms = Readonly<
  Record<string, () => Promise<{ default: ObjectForm }>>
>

/**
 * Types the form code of an object (`<Name>.form.ts`, its default export) by
 * the generated entity type. `change` writes the dependent values of an edit
 * and is synchronous: it returns nothing.
 */
export function defineObjectForm<E extends object>(
  form: ObjectFormCode<E>
): ObjectForm {
  // Поки `E` — параметр, TypeScript не зіставляє його імена з будь-якими;
  // виконавець передає лише імена з каталогу цього ж об'єкта.
  return form as unknown as ObjectForm
}
