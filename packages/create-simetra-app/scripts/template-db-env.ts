// Міст DB-тестів шаблону в монорепо (Р-974-3): globalSetup між сторожем пулу
// й власною зв'язкою шаблону (`template/test/global-setup.ts`). Сторож уже
// взяв вільний стек і поставив тег прогону; міст подає зв'язці той самий
// контракт середовища, що `.env.dev` споживача, але зі стека пулу. Воркери
// стартують після globalSetup, тож успадковують ці змінні.
import { loginSecrets } from "../../../scripts/db-stack.mjs"
import { runTag, testSuperuserUrl } from "../../simetra/test/db/connection"

export default function setup(): void {
  // Як у `.env.dev`, URL веде на базу застосунку стека, а не `postgres`:
  // зв'язка сама бере базу обслуговування того самого сервера
  process.env.SIMETRA_SUPERUSER_DATABASE_URL = testSuperuserUrl()
  Object.assign(process.env, loginSecrets())
  // Тег сторожа в іменах баз: прибиральник і звірка стека впізнають їх як
  // бази цього прогону
  process.env.SIMETRA_TEST_TAG = runTag()
}
