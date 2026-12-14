import type { Batch, MetadataRef, RuntimeCatalog } from "simetra/model"

/** The guard refused a batch that writes rights without permission; carries the object. */
export class AgentWriteRefused extends Error {
  readonly object: MetadataRef

  constructor(object: MetadataRef) {
    super("catalog.rights-write-refused")
    this.name = "AgentWriteRefused"
    this.object = object
  }
}

/**
 * The rights-write guard: a pure function over the runtime catalog and a batch,
 * so an adapter can call it before opening a pool. It refuses when any
 * operation of the batch (not only the first) touches a rights system catalog
 * (its operations have the `administerRights` context), creates a scope root
 * with a creator, issues an invitation, provisions a service user, or issues
 * or revokes a principal key. An object outside the catalog is
 * skipped: the runtime schema rejects it. Without `rightsWrite` the refusal
 * comes before the database.
 */
// T1 ставить контекст `administerRights` саме ролям `rightsRoles` і
// `roleAssignments`, тож окремої ознаки в каталозі немає. Корінь із творцем
// пише членство й призначення творця, тож змінює права. Видача запрошення
// йде під контекстом `update` довідника членства, але дає секрет входу до
// тенанта з ролями набору видачі — запис прав (спека запрошень §4, крок 2). Провізія йде під
// власним контекстом `provisionPrincipal`, а не `administerRights`, тож
// загальна гілка її не ловить, а вмикає вона права службового користувача
// (Р-ПМ1-10).
export function agentWriteRefusal(
  catalog: RuntimeCatalog,
  batch: Batch,
  permissions: { rightsWrite: boolean }
): { object: MetadataRef } | undefined {
  if (permissions.rightsWrite) return undefined
  for (const op of batch) {
    if (op.action === "issueInvitation") return { object: op.object }
    if (op.action === "provisionPrincipal") return { object: op.object }
    // Ключ принципала — вхід службового користувача з його правами; спека
    // ключів §5.3 називає видачу, відкликання тут — та сама гілка: ключами
    // керує застосунок, а не агент.
    if (op.action === "issuePrincipalKey") return { object: op.object }
    if (op.action === "revokePrincipalKey") return { object: op.object }
    const object = catalog.objects.find(
      (o) => o.kind === op.object.kind && o.name === op.object.name
    )
    if (object === undefined) continue
    const operations = Object.values(object.operations ?? {})
    if (operations.some((target) => target.context === "administerRights"))
      return { object: op.object }
    if (
      op.action === "create" &&
      object.operations?.create?.root?.membership !== undefined
    )
      return { object: op.object }
  }
  return undefined
}
