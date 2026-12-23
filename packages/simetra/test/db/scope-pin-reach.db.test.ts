import { randomUUID } from "node:crypto"
import { compile } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import { claimsFor, commandAs, withRollback } from "./connection"
import { insert } from "./rights-seed"
import {
  TEAM_KIND,
  deployPinDomain,
  reachDomain,
  withPin,
} from "./scope-pin.support"

/**
 * Досяжне агентом (#725): перевірка посилання ядра команди читає ціль `Ref`
 * під роллю команд, тож дослівна політика прийнятої таблиці-цілі виконується
 * в транзакції агента. Агент, закріплений за командою A, не ставить
 * посилання на рядок команди B. DB-рівень: що бачить `EXISTS` перевірки
 * посилання під RLS посеред команди — вирішує Postgres. Прямий виклик функції
 * множини в такій політиці компілятор відмовляє (`scope-set-calls.test.ts`).
 */

const WRAPPER = `simetra.rights_scope_set('${TEAM_KIND}'::uuid)`

type Outcome = "accepted" | { code: string; detail?: string }

describe("a command of an agent pinned to A cannot reference a B row through an adopted table's policy", () => {
  it("the wrapper: the B reference is refused, the A reference accepted", async () => {
    const result = await compile(await reachDomain(WRAPPER))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "role", result.model!)
      const docs = { A: randomUUID(), B: randomUUID() }
      await insert(client, "team_doc", { id: docs.A, team: seed.teamA })
      await insert(client, "team_doc", { id: docs.B, team: seed.teamB })
      const create = async (doc: string, pinned = true): Promise<Outcome> => {
        const id = randomUUID()
        const outcome = await commandAs<{ r: string }>(
          client,
          withPin(
            claimsFor("user", seed.user),
            pinned ? seed.teamA : undefined
          ),
          { action: "create", object: "folder", root: id },
          "SELECT public.folder_save($1::jsonb, NULL::bigint, NULL::jsonb) AS r",
          {
            params: [JSON.stringify({ id, owner_id: seed.user, doc })],
          }
        )
        return "rows" in outcome
          ? "accepted"
          : { code: outcome.code, detail: outcome.detail }
      }
      // Без закріплення B видно: відмова під A — саме закріплення, а не
      // засів чи політика, що ховає B завжди.
      expect({
        A: await create(docs.A),
        B: await create(docs.B),
        unpinnedB: await create(docs.B, false),
      }).toEqual({
        A: "accepted",
        B: { code: "22023", detail: "doc" },
        unpinnedB: "accepted",
      })
    })
  })
})
