// Єдине ядро запису облікового запису (ADR-0180):
// рядок `better_auth."user"` і, з паролем, рядок `account` — одним записом
// у транзакції адаптера Better Auth. Better Auth лише devDependency
// designer, тож контекст — структурний тип, як `TestingAuthContext`.
import { assertAccountId } from "./account-id"
import { AccountsError } from "./errors"

/** A row of the adapter's `create`; only the key the core reads. */
export interface AccountAdapterRow {
  readonly id: string
}

/** The adapter calls the core uses; the transaction adapter has the same. */
export interface AccountAdapter {
  create(args: {
    model: "user" | "account"
    data: Record<string, unknown>
    forceAllowId?: boolean
  }): Promise<AccountAdapterRow>
  findOne(args: {
    model: "user"
    where: { field: "id"; value: string }[]
  }): Promise<AccountAdapterRow | null>
  delete(args: {
    model: "user"
    where: { field: "id"; value: string }[]
  }): Promise<unknown>
}

/** The part of `await auth.$context` the core reads. */
export interface AccountWriteContext {
  readonly adapter: AccountAdapter & {
    transaction<T>(callback: (trx: AccountAdapter) => Promise<T>): Promise<T>
  }
  readonly password: { hash(password: string): Promise<string> }
}

/** An account to write. */
export interface AccountInput {
  /** Kept as given; a UUID of version 1 to 5 (RFC 9562 variant). */
  id?: string
  email: string
  name: string
  emailVerified: boolean
  createdAt?: Date
  /** Written as a `credential` account. */
  password?: string
  /** Written and deleted in one transaction; default `false`. */
  deleted?: boolean
}

/**
 * Writes one `better_auth."user"` row and, with a password, its `credential`
 * account in one adapter transaction; a `deleted` row is deleted in the same
 * transaction, so the database triggers leave an invalid Users row. A
 * `deleted` account whose `id` already exists is only deleted. The email is
 * stored lowercased. Writes only through the transaction adapter, never
 * `ctx.internalAdapter`. The application's user-create hooks
 * (`user.validateUserInfo`, `databaseHooks.user.create`) do not run. Throws
 * {@link AccountsError}:
 * `accounts.id-not-accepted` (before any write), `accounts.id-not-kept`
 * (after rollback).
 */
export async function writeAccount(
  ctx: AccountWriteContext,
  input: AccountInput
): Promise<{ id: string; email: string }> {
  // Один вигляд id: адаптер повертає нижній регістр, а звірка нижче — рядкова
  const account =
    input.id === undefined ? input : { ...input, id: input.id.toLowerCase() }
  if (account.id !== undefined) assertAccountId(account.id)
  const email = account.email.toLowerCase()
  // Хеш — до транзакції: scrypt не тримає з'єднання пулу
  const hash =
    account.password === undefined
      ? undefined
      : await ctx.password.hash(account.password)
  const now = new Date()
  // Усередині — лише `trx`: `ctx.internalAdapter` бере адаптер з
  // `AsyncLocalStorage`, куди адаптер транзакції кладе лише
  // `runWithTransaction`, а `adapter.transaction` — ні. Він писав би іншим
  // з'єднанням пулу, повз цю транзакцію й її відкат
  const id = await ctx.adapter.transaction(async (trx) => {
    if (account.deleted === true && account.id !== undefined) {
      const existing = await trx.findOne({
        model: "user",
        where: [{ field: "id", value: account.id }],
      })
      if (existing !== null) {
        await trx.delete({
          model: "user",
          where: [{ field: "id", value: account.id }],
        })
        return account.id
      }
    }
    const user = await trx.create({
      model: "user",
      data: {
        ...(account.id === undefined ? {} : { id: account.id }),
        name: account.name,
        email,
        emailVerified: account.emailVerified,
        createdAt: account.createdAt ?? now,
        updatedAt: now,
      },
      forceAllowId: true,
    })
    // Адаптер замінює id, що йому не підійшов, а не відмовляє: звірка тут —
    // єдине, що не дає записати користувача з чужим ключем
    if (account.id !== undefined && user.id !== account.id)
      throw new AccountsError(
        "accounts.id-not-kept",
        'Refused: the adapter stored the account under a different `id` than the one given, so data keys would not match it. Check the adapter\'s id generation (`advanced.database.generateId: "uuid"`). The transaction was rolled back; nothing changed.'
      )
    if (hash !== undefined)
      await trx.create({
        model: "account",
        data: {
          userId: user.id,
          providerId: "credential",
          accountId: user.id,
          password: hash,
          createdAt: now,
          updatedAt: now,
        },
      })
    if (account.deleted === true)
      await trx.delete({
        model: "user",
        where: [{ field: "id", value: user.id }],
      })
    return user.id
  })
  return { id, email }
}
