import { app } from "./app"

// Власні тексти застосунку. Тексти списку, картки й відмов дає платформа
// (`simetra/ui/model`), тут їх не повторюємо.
const en = {
  signInForbidden:
    "Sign-in was not accepted. Check what you entered and try again.",
  signInRateLimited: "Too many attempts. Wait a little and try again.",
  signInFault: "Something went wrong. Try again later.",
  email: "Email",
  password: "Password",
  code: "Code",
  signIn: "Sign in",
  sendCode: "Send code",
  signInWithCode: "Sign in with code",
  signInWith: (provider: string) => `Sign in with ${provider}`,
  signOut: "Sign out",
  invitation: "Invitation",
  acceptInvitation: "Accept invitation",
  invitationAccepted: "Invitation accepted.",
  updateRequired: "An app update is required",
  reload: "Reload the page",
  codeMailSubject: "Your sign-in code",
  codeMailText: (code: string) =>
    `Your sign-in code is ${code}. It expires in 10 minutes.`,
}

const uk: typeof en = {
  signInForbidden: "Увійти не вдалося. Перевірте введене й спробуйте ще раз.",
  signInRateLimited: "Забагато спроб. Зачекайте трохи й спробуйте ще раз.",
  signInFault: "Щось пішло не так. Спробуйте пізніше.",
  email: "Електронна пошта",
  password: "Пароль",
  code: "Код",
  signIn: "Увійти",
  sendCode: "Надіслати код",
  signInWithCode: "Увійти з кодом",
  signInWith: (provider) => `Увійти через ${provider}`,
  signOut: "Вийти",
  invitation: "Запрошення",
  acceptInvitation: "Прийняти запрошення",
  invitationAccepted: "Запрошення прийнято.",
  updateRequired: "Потрібне оновлення застосунку",
  reload: "Оновити сторінку",
  codeMailSubject: "Ваш код для входу",
  codeMailText: (code) => `Ваш код для входу: ${code}. Він діє 10 хвилин.`,
}

/** The texts of the application's own screens, in `defaultLocale` of the project. */
export const texts = { en, uk }[app.locale]
