import { afterAll, afterEach, onTestFinished, TestRunner, vi } from "vitest"
import {
  expectFileConnectionRoles,
  expectFileEndRoles,
  useTestHooks,
} from "../../../../simetra/test/db/connection"
import { expectNoLeftoverShadows, reportDropRetries } from "./shadows"

/**
 * setupFile DB-проєкту designer: тіні двигуна несуть тег прогону, а їхні
 * провізії записує облік файлу (`./shadows`). Обгортка
 * `provisionTemplateShadow` додає тег прогону, коли викликач свого не дав
 * (тег — турбота тестів, за ним прибиральник упізнає свої бази, тож опцією
 * адаптера він не є), записує ім'я тіні в облік, а невдалий `DROP` її
 * прибирання — під іменем тіні; перед `DROP` прибирання чекає, доки бекенди
 * прогону підуть із тіні (`awaitRunBackends`), а `DROP`, відхилений з
 * `42501`, повторює до трьох разів і записує кожен повтор
 * (`retryDropOnSuperuserBackend`); решта — без змін. Саму прив'язку цього
 * ланцюжка тест не охоплює: поведінку кожної ланки тримає
 * `leftover-shadows.test.ts`, а проводку в `provisionTemplateShadow` — лише
 * прогін двадцяти запусків без осиротілих тіней.
 */
vi.mock(
  "../../schema-engine/pg-delta/template-shadow",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../schema-engine/pg-delta/template-shadow")
      >()
    const {
      awaitRunBackends,
      recordDropFailures,
      recordProvision,
      retryDropOnSuperuserBackend,
    } = await import("./shadows")
    const { shadowSuffix } = await import("../../../../simetra/test/support")
    return {
      ...actual,
      provisionTemplateShadow: (
        baseUrl: string,
        template: string,
        opts?: Parameters<typeof actual.provisionTemplateShadow>[2]
      ) =>
        recordProvision(
          actual
            .provisionTemplateShadow(baseUrl, template, {
              ...opts,
              uniqueSuffix: opts?.uniqueSuffix ?? shadowSuffix(),
            })
            .then(awaitRunBackends)
            .then((shadow) => retryDropOnSuperuserBackend(shadow))
            .then(recordDropFailures)
        ),
    }
  }
)

// Після кожного файлу, а не після кожного тесту: у файлі з конкурентними
// тестами живі тіні сусідніх тестів дали б `afterEach` хибну тривогу
afterAll(expectNoLeftoverShadows)
// Повтор, що вдався, тіні не лишає: рядок про нього — єдиний слід гонки
afterAll(reportDropRetries)

// Дрейф ролі (спека профілю §10.3, запобіжник 3): клієнтів, відкритих
// хелпером у тесті, перевіряє `onTestFinished` хелпера; тут — відкриті поза
// тестом, після кожного послідовного тесту, а нове з'єднання з адреси тестів
// — наприкінці файлу
useTestHooks({
  current: () => TestRunner.getCurrentTest(),
  onFinished: (check) => onTestFinished(check),
})
afterEach(({ task }) => expectFileConnectionRoles(task))
afterAll(expectFileEndRoles)
