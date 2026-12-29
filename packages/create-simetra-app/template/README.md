# Simetra application template

A TanStack Start application over a Simetra metadata project. It is a
working host: sign-in, the data runtime, signals and the standard list and
card screens of the objects you declare in `metadata/`.

## Use it outside the Simetra monorepo

The template depends on `simetra` and `@simetrajs/designer` from npm. Its
scripts start the `simetra` command through the `bin` entry of the installed
`@simetrajs/designer`, so they work with the packed package as well as with
the workspace one.

```bash
pnpm install
pnpm generate     # compile metadata/ → generated/ (runtime and client catalogs, interface code names, entity types, object form imports)
pnpm db:setup     # prepare the development database (see below)
pnpm build
```

Prereleases from `main` are published under the `next` dist-tag: install
`simetra@next` and `@simetrajs/designer@next` together, both at the same
version.

### Start without the demo objects

The template ships the demo catalogs `Client`, `Contract` and `Country`, the warehouse
sample (see "Try the warehouse sample"), their roles, their routes and a seed
script. The host code does not name them: everything it knows about them is in
`src/demo-config.ts` (the residency of objects, the page after sign-in, the
menu and the icons).

```bash
node scripts/strip-demo.mjs
```

Run it once: a second run refuses, so it never overwrites your files. The script removes the demo metadata, the routes, `scripts/seed.mjs` and the
`seed` script, writes an empty `src/demo-config.ts`, then regenerates the
catalogs, the map of object modules and the route tree. The `PersonalVariants` catalog and its role
`PersonalVariantOwner` are not demo objects and stay. Add your own metadata and routes afterwards, and
fill `src/demo-config.ts` when you need residency, or when `tsc` names an icon
missing from `FRAME`. The menu shows your `Subsystem` objects: each one that no
other contains is a section, or name in `FRAME.menu` the one whose nested
subsystems are the sections. An object is
visible in the catalogs only when some role reads it, so declare a role together
with your first catalog.

The files in `test/` name the demo objects: delete or adapt them in your copy.

## Check the metadata in CI

`pnpm metadata:check` compiles `metadata/`. Alone it compares with `HEAD`, so it
does not see a forbidden change that is already committed. In CI name the main
branch: the command compares with the common ancestor of the two.

```bash
pnpm metadata:check --base origin/main
```

The template ships no CI file: the choice of CI is yours. The step for GitHub
Actions, on `pull_request` and on `push` to the main branch:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0 # the common ancestor needs the history
# … install Node, pnpm and the dependencies …
- env:
    BASE: ${{ github.event_name == 'pull_request' && format('origin/{0}', github.base_ref) || github.event.before }}
  run: |
    # All zeros: the first push of a branch, there is no base yet
    if [[ $BASE =~ ^0+$ ]]; then
      pnpm metadata:check
    else
      pnpm metadata:check --base "$BASE"
    fi
```

What the comparison refuses, and other CI systems:
`node_modules/@simetrajs/designer/skills/simetra-metadata/references/project-setup.md`.

## Interface language

`defaultLocale` (`"uk"` or `"en"`) in `metadata/project.meta.json` sets one
language for every screen. A project without it is in Ukrainian. Run `pnpm generate`
after a change. The texts of the application's own screens are in `src/texts.ts`;
the menu shows the `title` of each subsystem and object.

The browser tab ends with the `title` of the project. The platform routes name
their tab themselves; put `<PageTitle>` of `simetra/ui` on a page of your own.

## Styles and theme

The root route (`src/routes/__root.tsx`) links the platform stylesheet, the
Geist font and `src/app.css`: the page background and the layout of the home
page and of the sign-in screens. The menu and the bar are `AppFrame` of `simetra/shell`
(`src/root-view.tsx`); a route with `staticData: { simetraFrame: false }` has none.
To change the look, override the theme tokens in `src/app.css`; the [`simetra` README](https://www.npmjs.com/package/simetra)
describes the tokens, the `<html>` attributes, the row height, Tailwind and the
supported browsers.

With Tailwind, your stylesheet with the `@layer` line must load before the
platform stylesheet (put its link first in the root route), or import
`simetra/ui/styles.css` itself after that line.

Supported browsers: Chrome 123, Safari 17.5 and Firefox 128 or newer. Older
ones are not fully supported. The template's build lowers `light-dark()`, so
colours there may be inexact.

## Development database

`pnpm dev` starts the dev server with `.env.dev` loaded, the file `pnpm db:dev up` writes; `pnpm dev-user`, `pnpm seed`, `pnpm accounts:import` and `pnpm test:db` read it the same way. A variable already set in the environment wins over the file.

The quickest way is the development stack: `pnpm db:dev up`, then `pnpm db:setup`
(see `docs/dev-stack.md`; what a cluster must offer is in
`docs/cluster-requirements.md`). Before the first `pnpm dev-user` or `pnpm seed`,
mark the application database as a development one, once, as a superuser:

```sql
ALTER DATABASE app SET simetra.environment = 'development';
```

No script does this for you: a loopback address can be a tunnel to somebody
else's database, so a person decides. The rest of this section describes `db:setup`
against a database you run yourself.

`pnpm db:setup` needs four connection strings in the environment (never in
arguments, `ps` shows them):

| Variable                         | Role                                              |
| -------------------------------- | ------------------------------------------------- |
| `SIMETRA_SUPERUSER_DATABASE_URL` | creates the roles and the `better_auth` schema    |
| `SIMETRA_AUTH_DATABASE_URL`      | `simetra_auth`: Better Auth migration and runtime |
| `SIMETRA_OWNER_DATABASE_URL`     | `simetra_owner`: `plan` and `apply`               |
| `SIMETRA_RUNTIME_DATABASE_URL`   | `simetra_runtime`: the server runtime             |

All hosts must be loopback: the script refuses any other server.

`apply` refuses plan items that destroy or reinterpret data (drift, deletions,
repairs), and rights wider than the database gives now (`access:` items), unless
you name them. Name them in `SIMETRA_DB_SETUP_ALLOW`, the value of
`simetra apply --allow` (for example `drift,access:app.client`):

```bash
SIMETRA_DB_SETUP_ALLOW=drift pnpm db:setup
```

`pnpm test:db` reads `.env.dev` (`pnpm db:dev up && pnpm db:setup`) and needs
`SIMETRA_SUPERUSER_DATABASE_URL` and the `SIMETRA_*_DEV_PASSWORD` variables;
`SIMETRA_TEST_TAG` is optional. Without them it refuses with
`template.test-env-missing` or `template.test-env-invalid`.

## Give the first role

A new user has only the roles assigned to every user. The first global role of a
new database comes from the maintenance tool, once; it refuses with
`maintenance.not-first` when a global assignment exists. Take the id of the user
from `app.users` and connect as the login that applied the plan. With the
development stack, load `.env.dev` first; otherwise set
`SIMETRA_OWNER_DATABASE_URL` yourself:

```bash
set -a; . ./.env.dev; set +a # development stack only
SIMETRA_DATABASE_URL="$SIMETRA_OWNER_DATABASE_URL" pnpm exec simetra rights-maintenance \
  '{"action":"firstGlobalAssignment","user":"<user id>","role":"Administrator"}' metadata --yes
```

`Administrator` has full access. It gives every other global role, such as
`WarehouseKeeper`, with a `create` command on the `GlobalRoleAssignments`
catalog: `subject` is the user id, `archetype` is the role id from
`metadata/roles/`. After `strip-demo.mjs` the project has neither role: declare a
global role of your own first.

## Try the warehouse sample

The sample is the `Product` catalog, the documents `GoodsReceipt` and
`GoodsIssue` with lines, the balance register `Stock` and the turnover register
`Sales`, a report over each of them, and the information register
`ProductPrices` — a price per product and day. The sales report has a
field the code of the application computes, the ABC class of a product
(`Sales.module.ts`). The menu opens each register as a list of its records or
movements. `pnpm seed` adds a few products with prices and
two contracts for every client, and no stock: stock comes only from a posted
receipt. A goods issue has a `contract` field with
`"choice": { "owner": "client" }`: once a client is chosen, the field offers only
that client's contracts.

1. Sign in as a user with `Administrator` or `WarehouseKeeper`.
2. Open "Goods receipts" and create a receipt with a date and a line.
3. Press "Save and post". The card then says "Posted"; "Undo posting" takes the
   movements back. "Save" keeps the document without posting it.
4. Create and post a goods issue the same way. Ask for more than there is: the
   card names the product, the resource and the register that fall short. A
   line of an issue also has a price, which posting requires: it comes from
   `ProductPrices` on the date of the document. The amounts fill in when you
   leave the quantity or the price.
5. Set a price of 0, or choose a client without a contract, and post: the reason
   stands at the price or at the contract. `GoodsIssue.module.ts` refuses with its
   own words, and the draft can still be saved.

Posting writes the movements that `posting.movements` of the document declares.
The modules next to the documents (`GoodsReceipt.module.ts`, `GoodsIssue.module.ts`)
then read the balance and refuse with
`command.rejected`, `reason` `stock-shortage` and the product in `shortage`, when
an issue takes more than there is or an undone receipt is already issued.

The amounts of a goods issue have one formula, `goods-issue-amounts.ts` next to
the document, used in two places. `beforeWrite` in `GoodsIssue.module.ts` counts
the amounts on every write of the lines and ignores the ones it was sent.
`GoodsIssue.form.ts`, declared by `presentation.changeHandler`, is the form code
that counts them from the entered values. The formula goes to the browser, so
keep server imports out of both files.

## Refuse a write from a `beforeWrite` hook

A hook refuses a write with `ctx.reject(code, { path?, message? })`. The client
gets `command.rejected` with your `code` as `reason`, the `object` of the phase and
one item in `problems`: the `code`, the optional logical `path` of the attribute
(`<section>.<index>.<attribute>` for a row of a tabular section, the index from 0) and
your `message`:

```ts
beforeWrite({ ctx, draft }) {
  if (Number(draft.values?.amount) < 0)
    ctx.reject("amount-negative", {
      path: "amount",
      message: {
        uk: "Сума не може бути від'ємною",
        en: "The amount cannot be negative",
      },
    })
  return draft
}
```

The person reads `message` as you wrote it, in their language: at the field or
the cell `path` names, else above the form. Everyone who gets the refusal reads
it, so put no data into it that the person may not see. Without `message` the
card shows a general text. An exception thrown from a hook is not a refusal: the
client gets `command.internal` and the exception goes to the log.

`ctx.reject` stops at the first reason. Rules the person should see together go to
the `fillCheck` hook, which returns them as a list.

## First sign-in of an imported user

Accounts imported with `pnpm accounts:import --file <path>`, with
`SIMETRA_AUTH_DATABASE_URL` set (the
route from Supabase is in the `simetra-adoption` skill) have no password.
The command prints the target host and database before it writes.
The user signs in in one of two ways:

- **Google, with implicit linking.** The first Google sign-in links to the
  imported account when Google reports the email as verified and the imported
  account is marked `emailVerified`. An unverified account is refused, and so
  is an email that is not in the users when sign-up is closed
  (`SIMETRA_SIGN_UP`). A user who already has a Google account never gets a
  second one: the sign-in is refused with `oauth_provider_already_linked`.
- **An email code.** It needs a mail transport; without one the host does not
  offer this method, so production without a transport has Google only.

The accounts file holds personal data: do not commit it, and delete it after
the import.

## Sign-in limit in end-to-end tests

Better Auth counts sign-in attempts per real socket address in
`better_auth."rateLimit"`: `/sign-in/email` allows 5 attempts in 60 seconds.
A test suite that signs in many users from one address meets `429` after the
fifth. Sign each user in once and reuse the session cookie, or clear the table
between files:

```sql
TRUNCATE better_auth."rateLimit";
```

A forged `X-Forwarded-For` does not change the counter; only the address of
the socket (or of a trusted proxy) does.

## Database pools

Both pools (`simetra_runtime` and `simetra_auth`) listen to the `error` event
and log it with the `[simetra]` prefix. Without a listener, a dropped idle
connection (a database restart) crashes the Node process.
