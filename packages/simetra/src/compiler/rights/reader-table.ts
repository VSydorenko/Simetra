import { PROMOTION_BUILDERS, type ReaderRow } from "./reader-types"

// --- Таблиця класів ---------------------------------------------------------

/**
 * Читачі прав і їхні вердикти (`docs/architecture/rights-administration.md`
 * «Аналіз прав»). Новий читач додає рядок, інакше страж
 * (`rights-readers.test.ts`) червоний.
 */
export const RIGHTS_READERS: readonly ReaderRow[] = [
  {
    reader: "access:policy:public.<membership>.<membership>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "app:setFunction",
    verdicts: { serviceLevel: { class: "exempt", reason: "appBoundary" } },
  },
  {
    reader: "catalogCommand:function:invitation_accept(bytea)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "catalogCommand:function:invitation_put(uuid,bytea)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "catalogCommand:function:principal_enroll(bytea,bytea)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "catalogCommand:function:principal_key_put(uuid,bytea)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "catalogCommand:function:principal_provision(uuid,uuid,text,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_admit(text,uuid,uuid)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_delete(uuid,int8)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_lock(text,uuid,int8,jsonb,text[])",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_mark_deletion(uuid,int8,bool)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_save(jsonb,int8,jsonb)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "catalogCommand:function:public.<membership>_admit(text,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "catalogCommand:function:public.<membership>_delete(uuid,int8)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_invitation_issue(uuid,bytea)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_lock(text,uuid,int8,jsonb,text[])",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_mark_deletion(uuid,int8,bool)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_principal_provision(uuid,uuid,text,text)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_save(jsonb,int8,jsonb)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_admit(text,uuid,uuid)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_delete(uuid,int8)",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_lock(text,uuid,int8,jsonb,text[])",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_mark_deletion(uuid,int8,bool)",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_save(jsonb,int8,jsonb)",
    verdicts: {
      serviceLevel: {
        class: "readJudged",
        relations: ["referenceUnderRls", "rowUnderCheck"],
      },
    },
  },
  {
    reader: "catalogCommand:function:public.<table>_admit(text,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "catalogCommand:function:public.<table>_save(jsonb,int8,jsonb)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["referenceUnderRls"] },
    },
  },
  {
    // Перевірка цілі посилання під RLS ролі команд і межа тенанта набору
    // (`scopeRight`). Не `writeJudged`: множину межі може давати функція
    // застосунку, тож рівень службового актора судить читання, обгорткою
    // `rights_service_scope`, як у політиках `<table>_scope_*`.
    reader:
      "catalogCommand:function:public.<table>_write(jsonb,jsonb,jsonb,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "effects:function:public.<membership>_simetra_effects()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "membership:function:public.<membership>_member_scopes()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "membership:function:public.<membership>_my_member(uuid)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rights:function:rights_container_held_of(uuid,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_container_held(text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_detail_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_dimension_values_live(uuid)",
    verdicts: { serviceLevel: { class: "exempt", reason: "dimensionNarrows" } },
  },
  {
    reader: "rights:function:rights_member(uuid,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine_live()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine(text,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_my_scopes_live()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_my_scopes()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set_live(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set_of(uuid,uuid)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "membership:function:rights_scope_set(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scopes_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_visible_users_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_visible_users()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_who(text,text,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsClientSnapshot:function:rights_client_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsExplain:function:rights_explain(text,uuid,uuid)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "rightsGuards:function:public.<globalAssignments>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<globalAssignments>_simetra_rights()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_delete()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_insert()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_update()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<scopeAssignments>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<scopeAssignments>_simetra_rights()",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "rightsGuards:function:public.<table>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<users>_simetra_rights_<users>_insert()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<users>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:rights_tx_check()",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "rightsSignal:function:public.<globalAssignments>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rightsSignal:function:public.<membership>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsSignal:function:public.<scopeAssignments>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "exempt", reason: "signalFanOut" } },
  },
  {
    reader: "rightsSignal:function:public.<table>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "exempt", reason: "signalFanOut" } },
  },
  {
    reader: "signal:function:signal_topic_allowed(text,bool)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  // --- Запити застосування (T2): точка входу + фаза чи дія + мітка ---
  ...t2(
    "writeJudged",
    "rightsSources:input:holders.global",
    "rightsSources:catalog.global:id",
    "rightsSources:catalog.global:scope",
    "maintenance:firstGlobalAssignment:assigned",
    "maintenance:firstGlobalAssignment:effective",
    "maintenance:restoreGlobalFullAccess:holder",
    "maintenance:restoreGlobalFullAccess:effective",
    ...promotion("globalAssignments", "membershipCatalog")
  ),
  ...t2(
    "readJudged",
    "rightsSources:input:holders.scope",
    "rightsSources:catalog.scope:scope",
    "maintenance:tenantFullAccess:holder",
    "maintenance:tenantFullAccess:effective"
  ),
  ...t2(
    "applyTimeFacts",
    "rightsSources:catalog.scope:id",
    "rightsSources:sources:unknown_key",
    "rightsSources:sources:unknown_key#2",
    "maintenance:tenantFullAccess:member",
    "maintenance:member:member",
    ...promotion(
      "membershipSource",
      "scopeAssignments",
      "scopedSource",
      "globalSource"
    )
  ),
]

/**
 * Рядки ярусу `tier`: страж T1 судить одиниці компілятора, страж T2 —
 * запити застосування, і кожен бачить застарілим лише рядок свого ярусу.
 */
export function readerRows(tier: "T1" | "T2"): readonly ReaderRow[] {
  return RIGHTS_READERS.filter((row) => (row.tier ?? "T1") === tier)
}

/** Рядки запитів T2 одного вердикту. */
function t2(
  verdict: "readJudged" | "writeJudged" | "applyTimeFacts",
  ...readers: string[]
): ReaderRow[] {
  return readers.map((reader) => ({
    reader,
    tier: "T2",
    verdicts: {
      serviceLevel:
        verdict === "applyTimeFacts"
          ? { class: "exempt", reason: verdict }
          : { class: verdict },
    },
  }))
}

/** Будівники даних промоції над таблицею кожного виду `kinds`. */
function promotion(...kinds: string[]): string[] {
  return kinds.flatMap((kind) =>
    PROMOTION_BUILDERS.map((builder) => `promotion:${builder}:<${kind}>`)
  )
}
