import { describe, expect, it } from "vitest"
import { catalog, uuid } from "../../../../simetra/test/support"
import { COUNTERPARTY_ID } from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  compiled,
  EMPTY,
  establish,
  inTarget,
  params,
  party,
  PARTY,
  plan,
  planned,
  planPromotion,
  promoted,
  useBuildPlanRoles,
} from "./build-plan.support"

const OFFER = "catalogs/Offer/Offer.meta.json"
const DEAL = "catalogs/Deal/Deal.meta.json"
const deal = (id: string, kindLabel: string) => ({
  ...catalog("Deal", { id }),
  kindLabel,
})
const REMOVED = uuid(9171)
const NEW = uuid(9172)
const CODE = "plan.kind-label-reused"

useBuildPlanRoles()

/**
 * Мітка виду — ключ грантів, дельт ролей, лічильників і пар `_type` у даних:
 * після видалення об'єкта вони лишаються під нею (спека П2 §3). Історію тримає
 * лише ledger, тож видалення й повтор ідуть окремими застосуваннями: marker на
 * час повтору видаленого об'єкта вже не знає.
 */
describe.concurrent("buildPlan: the kind label of a removed object", () => {
  const removed = async (url: string) => {
    await establish(
      url,
      await compiled({ [PARTY]: party(), [DEAL]: deal(REMOVED, "deal") })
    )
    await establish(url, await compiled({ [PARTY]: party() }))
  }

  it("refuses a new object with it and names both ways out", async () => {
    const reused = await compiled({
      [PARTY]: party(),
      [OFFER]: { ...catalog("Offer", { id: NEW }), kindLabel: "deal" },
    })
    await inTarget(EMPTY, async (url) => {
      await removed(url)
      const outcome = await plan(url, reused)
      expect(outcome.status).toBe("refused")
      expect(params(outcome, CODE)).toEqual([
        {
          kind: "Catalog",
          name: "Offer",
          objectId: NEW,
          label: "deal",
          previousKind: "Catalog",
          previousName: "Deal",
          previousId: REMOVED,
        },
      ])
      // Обидва виходи, які називає відмова, справді дають план
      planned(
        await plan(
          url,
          await compiled({ [PARTY]: party(), [DEAL]: deal(NEW, "deal_2") })
        )
      )
      planned(
        await plan(
          url,
          await compiled({ [PARTY]: party(), [DEAL]: deal(REMOVED, "deal") })
        )
      )
    })
  })

  it("refuses the swap of an object under one label in a single plan", async () => {
    await inTarget(EMPTY, async (url) => {
      await establish(url, await compiled({ [DEAL]: deal(REMOVED, "deal") }))
      const outcome = await plan(
        url,
        await compiled({ [DEAL]: deal(NEW, "deal") })
      )
      expect(outcome.status).toBe("refused")
      expect(params(outcome, CODE)).toHaveLength(1)
    })
  })

  it("plans a target where the reuse was applied before the rule", async () => {
    // Змінити мітку наявного об'єкта компілятор не дає, тож відмова тут не
    // мала б виходу. Стан до правила: мітку тримав і цей об'єкт, і — пізніше
    // за нього — інший; досить того, що цей її вже мав
    const before = await compiled({ [DEAL]: deal(NEW, "deal") })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      await establish(
        url,
        await compiled({ [DEAL]: deal(NEW, "deal"), [PARTY]: party() })
      )
      await query(
        url,
        `update simetra.ledger
            set snapshot = replace(snapshot::text, '${NEW}', '${REMOVED}')::jsonb
          where id = (select max(id) from simetra.ledger)`
      )
      planned(await plan(url, before))
    })
  })

  it("lets a promoted table keep its label", async () => {
    const p = await promoted()
    const label = (model: typeof p.before) =>
      model.objects
        .filter((o) => o.id === COUNTERPARTY_ID)
        .map((o) => (o.data as { kindLabel?: string }).kindLabel)
    expect(label(p.after)).toEqual([expect.any(String)])
    expect(label(p.after)).toEqual(label(p.before))
    planned(await planPromotion(p))
  })
})
