# Effect UI example

`@elmeragroup/intl/ui` on [`effect/ui`](https://effect.website), Effect's UI framework: a page the
server renders on Node in the request's language, which the browser then hydrates and keeps
translated, in English (the source language), Norwegian Bokmål, Swedish and Finnish. It is the
recommended setup from the package's [Effect UI](../../packages/intl/README.md#effect-ui) section,
as the [Next.js](../next-example) and [TanStack Start](../start-example) examples are for their
hosts.

**Deliberately barebones.** The page is plain HTML with a few lines of CSS: no Fuse, no design
system, no component kit. Elmera's Fuse design system native to Effect is still in motion, so this
example shows only the intl setup, and holds nothing a move onto that design system would have to
undo. `/ui` is experimental while `effect/ui` is unstable, and so is this example.

Node runs the server as written (`node src/main.ts`, types stripped), so every relative import
names its `.ts` file and the source holds only syntax Node can erase (`erasableSyntaxOnly`). Vite
bundles the client, and its plugin compiles the catalogs the client imports.

From the repository root, through turbo, which builds the package the app links first (a fresh
checkout has no `dist`):

```sh
pnpm turbo run dev --filter=@elmeragroup/effect-ui-example      # :3034 (or PORT): src/dev.ts builds the client to dist-dev, then serves; elmera-intl extract --watch
pnpm turbo run test:run --filter=@elmeragroup/effect-ui-example # check the catalogs, then the Vitest unit tests
pnpm --filter @elmeragroup/effect-ui-example exec playwright install chromium   # once: the browser the specs run in
pnpm turbo run e2e --filter=@elmeragroup/effect-ui-example      # build the client (which checks), then the Playwright specs
```

The page greets a customer by name, shows an invoice's amount and due date in the app's named
styles, counts reminders with a button (a plural that re-renders in the browser), and switches the
language with a button per language.

## Where each feature lives

| Feature                                                                                                                      | File                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| CLI config: sources, catalogs, locales, formats                                                                              | [elmera-intl.json](elmera-intl.json)                                                                 |
| CLI scripts: `intl:extract`, `intl:check`, `extract --watch` beside `dev`                                                    | [package.json](package.json)                                                                         |
| Catalogs: the POs translators edit                                                                                           | [src/intl/nb.po](src/intl/nb.po), [src/intl/sv.po](src/intl/sv.po), [src/intl/fi.po](src/intl/fi.po) |
| Named formats, one module both sides import: a long date, kroner                                                             | [src/intl/formats.ts](src/intl/formats.ts)                                                           |
| Locale and zone policy: the cookies, then Accept-Language through `negotiateLocale` (`/core`), then English and Oslo         | [src/intl/locale.ts](src/intl/locale.ts), [test/locale.test.ts](test/locale.test.ts)                 |
| The server's `ServerAdapter`, over catalogs `loadCatalog` (`/compile`) compiles once at start                                | [src/intl/adapter.ts](src/intl/adapter.ts)                                                           |
| The app root: the config in its props (`IntlConfigSchema`), `IntlProvider` around its view, the title and `lang` in its head | [src/app.ts](src/app.ts) (`App`)                                                                     |
| Readers: `intlOf(h.reads.intl).t(…)` where they render; a placeholder and two named styles                                   | [src/app.ts](src/app.ts) (`Invoice`)                                                                 |
| A Model that holds a count, never text, and a view that translates it in the language's plural forms                         | [src/app.ts](src/app.ts) (`Reminders`)                                                               |
| The locale switch: an effect/ui Command over `createLocaleSwitcher` (`/core`) that sets the cookie and reloads               | [src/locale-switch.ts](src/locale-switch.ts), [src/app.ts](src/app.ts) (`LocaleSwitcher`)            |
| The page route: `resolveIntlConfig` (`/core`), `HtmlServer.renderToHtml` with `includeProps`, `HtmlServer.document`          | [src/server.ts](src/server.ts)                                                                       |
| The client: `decodeProps`, the locale's `*.po` import, the same `formats`, `hydrateEffect`                                   | [src/client.ts](src/client.ts), [vite.config.ts](vite.config.ts)                                     |
| The entry points: the server on `PORT` (`NodeRuntime.runMain`); in dev, the client build before it                           | [src/main.ts](src/main.ts), [src/dev.ts](src/dev.ts)                                                 |
| Vitest: the catalog check as a global setup; each compiled catalog's plural forms                                            | [vitest.config.ts](vitest.config.ts), [test/catalog.test.ts](test/catalog.test.ts)                   |
| Playwright: the server's page in four languages before any JavaScript, hydration, the counter, the switch; the expected text | [tests/intl.spec.ts](tests/intl.spec.ts), [tests/expected-text.ts](tests/expected-text.ts)           |

## Notes

- **Only the request's choice crosses the wire.** The root's props are encoded with
  `IntlConfigSchema`, so the SSR state carries `{ locale, timeZone }` and nothing else. The client
  attaches its own compiled catalog and the same `formats` module (`{ ...intl, catalog, formats }`).
  A client that forgets `formats` renders `{total, number, price}` as a plain number and the
  overridden `short` date as the built-in one, unlike the server; the hydration spec catches it.
- **Models hold data, views translate.** The reminder count is a number in the Model, and the
  switcher's Model is empty: the text is translated where it renders, so a replayed message log never
  carries a translation.
- **Buttons wait for the client.** The server renders the reminder and language buttons
  `disabled`, since a click before the client bundle runs would do nothing, and each component
  enables its buttons once hydration adopts them (an `onMount` that runs only in the browser).
- **The bundle is revalidated on every load.** `client.js` keeps its name across builds, so the
  server sends the bundle with `Cache-Control: max-age=0`: the browser asks again each time (a
  `304` while it is unchanged) and never runs an old build against new catalogs.
- **The switch reloads.** A click stores the locale in a cookie named for the app (browsers share
  cookies across ports on one host) and reloads, so the server renders the new language and the
  client loads its catalog. `createLocaleSwitcher` lets the latest click win. The page sends
  `Cache-Control: private, no-store`, since its text depends on the cookies and Accept-Language.
- **Dates are Oslo's, wherever the server and browser run**, unless the zone cookie names another
  IANA zone (`UTC` included; a numeric offset such as `+01:00` is refused, since the browser formats
  with the zone again when it hydrates). The invoice is due at 11:30 on 20 March in Oslo; the specs
  run the server in Kiritimati, where it is already 21 March, and the browser in Pago Pago, where it
  is still 19 March.
- **Dev compiles the catalogs as they are; the build checks them.** `pnpm dev` runs `src/dev.ts`,
  which `node --watch-path=src` restarts on any change under `src`, a PO included, and which
  rebuilds itself on a change to `vite.config.ts` or `elmera-intl.json` (its header says why). Each
  time it copies `src` and the configs into a snapshot under `.cache/dev`, builds the client from it
  with `intlCatalogs()` (development mode) into `dist-dev` and only then starts the snapshot's server
  over it, so the page is never served before its bundle, both sides read the same POs and
  `formats.ts` however you save meanwhile, and both render the same text while a new message waits
  for its translation (it renders its English source), as the other hosts' dev servers do. A failed
  build waits for the next save. `dist-dev` keeps dev away from the production build in `dist`, and
  keeps earlier builds' hashed chunks for a page that loaded before a rebuild. `pnpm build` uses `intl()`,
  which fails on a missing translation or a catalog out of sync with the source.
- **Two compilers, one result.** The server compiles the POs with `loadCatalog` at start (no
  bundler runs it), and the client's bundle compiles them through the Vite plugin; the hydration
  spec proves both render the same text. English is the source catalog, `nb.po`'s msgids.
- **Not shown:** a design system, routing (`effect/ui`'s `Router`), queries, and in-place locale
  switching without a reload.
- **Type-check** reads the package's built declarations (`tsrs --noEmit --customConditions null`)
  under Node's own resolution (`--module NodeNext --moduleResolution NodeNext`), as an app installing
  it from npm and running its server unbundled does; the client's `*.po` imports type through
  `@elmeragroup/intl/po`. The tsconfig keeps the workspace's Bundler resolution for the editor and
  lint, which read the package's source.
