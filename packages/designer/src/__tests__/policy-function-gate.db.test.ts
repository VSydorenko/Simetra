import type pg from "pg"
import { PLATFORM_LOGIN_ROLES, PROVIDER_API_ROLES } from "simetra/model"
import { expect, it } from "vitest"
import { acceptDebt, superuserClient } from "../../../simetra/test/support"
import {
  DOCS_GRANT,
  POLICY_FUNCTION,
  policyFiles,
  READ_POLICY,
} from "../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import type { ToolResult } from "../tools/types"
import {
  apply,
  call,
  options,
  planned,
  projectOf,
  usePromotionCleanup,
  writeFiles,
} from "./promotion-commit.support"
import {
  ownerLoginOf,
  withGroupRole,
  withIdentityTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Гейт дієвого права на функції політик (спека декларацій функцій §5.8,
 * ADR-0194, рішення 4) — повний шлях інструментів `plan`, `diff` і
 * `apply --rehearse` на живій цілі: членства кластера судить сервер, а місце
 * гейта в плані (до виходу «без змін», на ще не створеній функції) юніт із
 * фейковим читачем не доводить. Форми членства й винятки —
 * `packages/simetra/test/db/policy-function-gate.db.test.ts`.
 *
 * `EXECUTE` тут має лише тегована зовнішня роль: гейт судить кожну роль
 * кластера, тож тегований член ролі запиту з `pg_read_all_data` зупинив би план
 * кожної іншої сесії стека.
 */
usePromotionCleanup()

const READ_ALL = "pg_read_all_data"
const CODE = "plan.policy-function-reachable"

/** Модель: `docs` читають роль запиту й `ext` через `<schema>.f`. */
const files = (ext: string, schema = "sets") =>
  acceptDebt(
    policyFiles(
      (
        POLICY_FUNCTION() + READ_POLICY(`${PROVIDER_API_ROLES.user}, "${ext}"`)
      ).replaceAll("sets.", `${schema}.`) +
        DOCS_GRANT() +
        DOCS_GRANT(`"${ext}"`)
    )
  )

/** Помилки інструмента: код, роль, функції, оператор виправлення. */
const refusals = (r: ToolResult) =>
  r.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.params?.role, d.params?.functions, d.params?.revoke])

/** Членство тегованої ролі на час `fn`. */
async function asMember<T>(
  admin: pg.Client,
  role: string,
  fn: () => Promise<T>
): Promise<T> {
  await admin.query(`GRANT ${READ_ALL} TO "${role}"`)
  try {
    return await fn()
  } finally {
    await admin.query(`REVOKE ${READ_ALL} FROM "${role}"`)
  }
}

it("refuses while a role reaches both EXECUTE on a policy function and USAGE past the ACL, and only then", async () => {
  await withGroupRole("gate_ext", {}, (ext) =>
    withIdentityTarget(async (target) => {
      const url = ownerLoginOf(target)
      const dir = await projectOf(await files(ext))
      const o = options(dir, url)
      const refusal = (role: string, fn = "sets.f") => [
        CODE,
        role,
        fn,
        `REVOKE ${READ_ALL} FROM ${role};`,
      ]
      const admin = await superuserClient()
      try {
        // Функції в базі ще немає: ролі з `EXECUTE` — з моделі
        expect(
          await asMember(admin, ext, async () =>
            refusals(await call("plan", {}, o))
          )
        ).toEqual([refusal(ext)])

        // Хибної тривоги немає: на стеку живе справжня роль входу рантайму,
        // член ролі запиту, яка має `EXECUTE`
        const { rows } = await admin.query(
          "SELECT pg_catalog.pg_has_role($1, $2, 'MEMBER') AS member",
          [PLATFORM_LOGIN_ROLES.runtime, PROVIDER_API_ROLES.user]
        )
        expect(rows).toEqual([{ member: true }])
        const first = await planned(dir, url)

        // Членство з'явилося після плану: репетиція й звірка теж відмовляють
        expect(
          await asMember(admin, ext, async () => ({
            rehearse: refusals(
              await apply(dir, url, first, { rehearse: true })
            ),
            diff: refusals(await call("diff", {}, o)),
          }))
        ).toEqual({ rehearse: [refusal(ext)], diff: [refusal(ext)] })

        expect(refusals(await apply(dir, url, first))).toEqual([])
        expect((await call("plan", {}, o)).data).toMatchObject({
          unchanged: true,
        })

        // Модель не змінилась — відмова та сама
        const plan = async () => refusals(await call("plan", {}, o))
        expect(await asMember(admin, ext, plan)).toEqual([refusal(ext)])
        await withGroupRole(
          "gate_both",
          { memberOf: [ext, READ_ALL] },
          async (both) => expect(await plan()).toEqual([refusal(both)])
        )
        await withRuntimeLogin(
          url,
          [ext, READ_ALL],
          async (loginUrl) => {
            const login = decodeURIComponent(new URL(loginUrl).username)
            expect(await plan()).toEqual([refusal(login)])
          },
          "gate_login"
        )
        expect((await call("plan", {}, o)).data).toMatchObject({
          unchanged: true,
        })

        // Функцію лише переносять в іншу закриту схему
        await writeFiles(dir, await files(ext, "closed"))
        expect(await asMember(admin, ext, plan)).toEqual([
          refusal(ext, "closed.f"),
        ])
        expect(await plan()).toEqual([])
      } finally {
        await admin.end()
      }
    })
  )
}, 300_000)
