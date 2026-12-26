import { createFileRoute, Link } from "@tanstack/react-router"
import { useDataRuntime } from "simetra/data/react"
import { HomeSections } from "simetra/shell"
import { PageTitle } from "simetra/ui"
import { ApplicationName } from "../entry-page"
import { frame } from "../frame"
import { texts } from "../texts"

function Home() {
  // Без рантайму даних немає ні рамки, ні розділів
  const signedIn = useDataRuntime() !== undefined
  return (
    <main className={signedIn ? "app-home" : "app-page"}>
      <PageTitle />
      {signedIn ? (
        <>
          <h1>
            <ApplicationName />
          </h1>
          <HomeSections frame={frame} />
        </>
      ) : (
        <Link to="/login">{texts.signIn}</Link>
      )}
    </main>
  )
}

export const Route = createFileRoute("/")({ component: Home })
