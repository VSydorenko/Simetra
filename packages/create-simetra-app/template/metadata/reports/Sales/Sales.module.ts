import { defineReportModule } from "simetra/model"

export default defineReportModule({
  fields: {
    // Місце товару серед усіх продажів, а не серед `ids`: розшифровка питає про
    // менше товарів, і клас, порахований серед них, у ній став би іншим
    async abcClass({ ctx, ids }) {
      const { groups } = await ctx.read({
        register: { kind: "AccumulationRegister", name: "Sales" },
        source: { virtualTable: "turnovers", from: null, to: null },
        groupBy: [{ attribute: "product" }],
        sum: ["quantity"],
      })
      const sold = groups
        .map(({ key, sum }) => ({
          product: String(key.product),
          quantity: Number(sum?.quantity),
        }))
        .sort(
          (a, b) => b.quantity - a.quantity || (a.product < b.product ? -1 : 1)
        )
      const total = sold.reduce((sum, { quantity }) => sum + quantity, 0)
      const classes = new Map<string, string>()
      let before = 0
      for (const { product, quantity } of sold) {
        const share = before / total
        classes.set(product, share < 0.8 ? "A" : share < 0.95 ? "B" : "C")
        before += quantity
      }
      return new Map(ids.map((id) => [id, classes.get(id) ?? "C"]))
    },
  },
})
