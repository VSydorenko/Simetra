import {
  PROVIDER_EXPRESSION_FUNCTIONS,
  PROVIDER_FUNCTIONS,
  type DatabaseProvider,
} from "simetra/model"

/**
 * Функції сесії іншого профілю (`sql.provider-function-foreign`, спека
 * маршруту §5.5): `схема.ім'я` з `PROVIDER_FUNCTIONS` будь-якого іншого
 * профілю, яких профіль проєкту не має, зі значенням — профіль, якому вони
 * належать. Перелік береться з таблиці моделі, а не з імен у коді перевірки:
 * новий профіль чи функція в `PROVIDER_FUNCTIONS` потрапляє сюди сам.
 */
export function foreignProviderFunctions(
  provider: DatabaseProvider | undefined
): ReadonlyMap<string, DatabaseProvider> {
  const own = new Set<string>(
    provider === undefined
      ? []
      : [
          ...PROVIDER_FUNCTIONS[provider],
          ...PROVIDER_EXPRESSION_FUNCTIONS[provider].map((f) => f.name),
        ]
  )
  const foreign = new Map<string, DatabaseProvider>()
  for (const [profile, names] of Object.entries(PROVIDER_FUNCTIONS) as [
    DatabaseProvider,
    readonly string[],
  ][]) {
    if (profile === provider) continue
    for (const name of names) if (!own.has(name)) foreign.set(name, profile)
  }
  return foreign
}
