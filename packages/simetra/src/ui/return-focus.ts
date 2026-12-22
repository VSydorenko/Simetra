/**
 * Puts the focus back after its element has left the page: on the first of
 * `targets` that is in the document. Does nothing while the focus is somewhere:
 * a person who already works elsewhere keeps the place.
 */
// Одна функція для списку й картки (спека візуальної мови §5.10). Кличеться,
// коли елемента вже немає: до того цілі ще можуть змінитись.
export function returnFocus(
  ...targets: readonly (HTMLElement | null | undefined)[]
): void {
  const active = document.activeElement
  if (active !== null && active !== document.body) return
  targets
    .find((target) => target?.isConnected === true)
    ?.focus({
      // Видиме не рухається: сусідній рядок стоїть там, де був зниклий.
      preventScroll: true,
    })
}
