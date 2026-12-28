import type { ReportNode } from "../runtime/report"

/** Дерево з однієї гілки: кожне поле — усередині попереднього. */
export const nested = (...nodes: readonly ReportNode[]): ReportNode[] =>
  nodes.reduceRight<ReportNode[]>(
    (inside, node) => [
      { ...node, ...(inside.length === 0 ? {} : { rows: inside }) },
    ],
    []
  )
