/**
 * Необов'язкове поле лише тоді, коли воно є: відсутній ключ, а не `undefined`,
 * тримає JSON і рівність записів каталогу однаковими.
 */
export const present = <K extends string, V>(
  key: K,
  value: V | undefined
): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>)
