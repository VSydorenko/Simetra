// Селектори документованих маркерів стану подання (спека «Споживач поза
// монорепо» §5.5). Розбіжність з маркерами T5/T6 ловить сам e2e: селектор не
// збігся б, і тест упав би за тайм-аутом — дзеркального тесту немає.
const HYDRATED = "html[data-hydrated]"
const SETTLED = '[data-view-state="ready"][data-writes="idle"]'

/**
 * CSS selectors of the documented view-state markers, for waiting in browser
 * tests instead of timers. `hydrated` matches once hydration has finished;
 * `listReady` and `cardReady` match a hydrated page whose list or card region
 * has loaded data and has no write in flight.
 */
export const VIEW_SELECTORS = {
  hydrated: HYDRATED,
  listReady: `${HYDRATED} [data-region="list"]${SETTLED}`,
  cardReady: `${HYDRATED} [data-region="card"]${SETTLED}`,
} as const
