import { describe, expect, it } from "vitest"
import runtimeCatalog from "../../template/generated/runtime-catalog.json" with { type: "json" }

describe("каталог шаблону: ціни товарів", () => {
  // Ціну з екрана регістра вводить людина напряму, без документа: від'ємну має
  // спинити база, тож звіряємо обмеження каталогу, а не ключ файлу метаданих.
  it("тримає ціну невід'ємною обмеженням бази", () => {
    const prices = runtimeCatalog.registers.find(
      ({ name }) => name === "ProductPrices"
    )
    expect(prices?.constraints).toContainEqual({
      name: "product_prices_price_bounds",
      kind: "check",
      columns: ["price"],
    })
  })
})
