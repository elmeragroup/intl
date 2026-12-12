// What each locale shows, for the specs in this directory and the catalog test. Oracle: the English source the app's
// code writes and the translations in src/intl/nb.po, src/intl/sv.po and src/intl/fi.po, which take Start's for every
// message the two apps share, with the formatted values CLDR gives for each locale, written out per case; Fuse's own
// strings (the sidebar toggle's name) are its dictionaries' (its components/*/intl/<locale>.js), which no catalog of
// the app feeds. Playwright's text matching collapses whitespace, no-break and narrow no-break spaces included, so the
// amounts' and times' U+00A0 and U+202F are written here as plain spaces, except in the overview's changes, which a
// spec compares character for character: CLDR puts U+00A0 between a number and its percent sign in nb, sv and fi. The
// server runs in Kiritimati and the browser in Pago Pago (playwright.config.ts); a date that reads Oslo's day and hour
// proves the configured zone won.

/** One locale's text, by what it names. */
export type ExpectedText = {
  /** The Accept-Language a browser in the locale sends: Chromium sends the context's locale, with a region. */
  readonly browserLocale: string;
  /** The language's own name, as the switcher's button reads it. */
  readonly language: string;
  /** The switcher's accessible name. */
  readonly languageLabel: string;
  /** The product's name, after each page's in the title. */
  readonly backOffice: string;
  readonly overview: string;
  readonly meteringPoints: string;
  readonly invoices: string;
  readonly settings: string;
  /** The 404 page's heading and its sentence. */
  readonly notFound: string;
  readonly notFoundDetail: string;
  /** Fuse's sidebar toggle, from Fuse's own dictionary. */
  readonly toggleSidebar: string;
  /** The command menu's button, its group of pages and what it says when nothing matches. */
  readonly search: string;
  readonly pages: string;
  readonly noMatch: string;
  /** The account menu's trigger, named for the signed-in user (src/data/signed-in.ts). */
  readonly accountMenu: string;
  /**
   * The overview's moment, 13:20 on 29 March 2026 in Oslo, by the zone it renders in: Oslo's, or Pago Pago's, where it
   * is 00:20 the same day (UTC−11 against Oslo's summer UTC+2). Kiritimati, the server's host zone, has 30 March.
   */
  readonly asOf: { readonly oslo: string; readonly pagoPago: string };
  readonly welcome: string;
  readonly alerts: string;
  readonly review: string;
  /** The price alert went out at 12:45, 35 minutes before the overview's moment: the activity list's newest entry. */
  readonly alertAge: string;
  /** The invoice run went out at 09:00 on 6 March in Oslo, 23 days before the moment: relative time rounds to weeks. */
  readonly sent: string;
  /** The run falls due at midnight on 20 March in Oslo. */
  readonly due: string;
  readonly invoiced: string;
  /** The five price areas, as the locale's conjunction list. */
  readonly areas: string;
  /** March's consumption against last year's: −3.98 %, which one fraction digit at most rounds to −4 %. */
  readonly consumptionChange: string;
  readonly solarChange: string;
  /** The consumption and solar cards' labels, which name the card a change sentence belongs to. */
  readonly kpiLabels: { readonly consumption: string; readonly solar: string };
  /** The skip link's name. */
  readonly skipToContent: string;
  /** The welcome's heading, which names the panel its sentences are in. */
  readonly welcomeTitle: string;
  /** The description lists' terms, which name the figure each gives: the run's on the overview and the invoices page. */
  readonly terms: {
    readonly sent: string;
    readonly due: string;
    readonly invoiced: string;
    readonly priceAreas: string;
    readonly billingPeriod: string;
  };
  /** February in Oslo, as a message of two days. */
  readonly period: string;
  readonly invoicedCount: string;
  /**
   * The first invoice's Sheet, INV-2602-0001 for Emma Solberg, kr 2,212.11 due at midnight on 20 March in Oslo, by the
   * zone it renders in: Pago Pago's 19 March is noon the day before.
   */
  readonly invoiceSheet: { readonly oslo: string; readonly pagoPago: string };
  /**
   * Fuse's DataTable pagination, from Fuse's own dictionary (components/data-table/intl/<locale>.js): 72 invoices at
   * 25 a page. It reads the Fuse locale only if Fuse's `LocaleProvider` reaches the page inside the shell's slot.
   */
  readonly fusePage: string;
  readonly pointsCount: string;
  readonly oneOfPoints: string;
  /** The first point's yearly consumption, which the count of one point shows beside it. */
  readonly annual: string;
  readonly unchanged: string;
  readonly unsaved: string;
  readonly save: string;
  readonly enterName: string;
  readonly enterEmail: string;
  readonly enterThreshold: string;
  /** The API's confirmation of the opening settings, from its catalog. */
  readonly saved: string;
  /** The API's answer to a body that is no draft, or a draft that does not parse. */
  readonly invalidSettings: string;
  /** The API's answer to a body past its limit. */
  readonly tooLarge: string;
};

/** Every locale's text, by the locale `<html lang>` names. */
export const EXPECTED = {
  en: {
    browserLocale: "en-US",
    language: "English",
    languageLabel: "Language",
    backOffice: "Back office",
    overview: "Overview",
    meteringPoints: "Metering points",
    invoices: "Invoices",
    settings: "Settings",
    notFound: "Not found",
    notFoundDetail: "No page lives at this address.",
    toggleSidebar: "Toggle sidebar",
    search: "Search",
    pages: "Pages",
    noMatch: "No page or action matches.",
    accountMenu: "Account menu for Ingrid Haugen",
    asOf: { oslo: "Data as of Mar 29, 2026, 1:20 PM", pagoPago: "Data as of Mar 29, 2026, 12:20 AM" },
    welcome: "Hello Ingrid, you have 6 overdue invoices.",
    alerts: "Price alerts go to your email.",
    review: "Review February's invoices before they fall due.",
    alertAge: "35 minutes ago",
    sent: "3 weeks ago",
    due: "Due on March 20, 2026",
    invoiced: "kr 147,433.92",
    areas: "NO1, NO2, NO3, NO4, and NO5",
    consumptionChange: "-4% against last year",
    solarChange: "+4.5% against last year",
    kpiLabels: { consumption: "Consumption, March 1–28", solar: "Solar production, March 1–28" },
    welcomeTitle: "Welcome back",
    skipToContent: "Skip to content",
    terms: {
      sent: "Sent",
      due: "Due",
      invoiced: "Invoiced",
      priceAreas: "Price areas",
      billingPeriod: "Billing period",
    },
    period: "February 1 – February 28",
    invoicedCount: "72 invoices for kr 147,433.92",
    invoiceSheet: {
      oslo: "Emma Solberg, February 2026. kr 2,212.11 due on March 20, 2026.",
      pagoPago: "Emma Solberg, February 2026. kr 2,212.11 due on March 19, 2026.",
    },
    fusePage: "Page 1 of 3",
    pointsCount: "480 metering points",
    oneOfPoints: "1 metering point of 480",
    annual: "· 17,290 kWh a year",
    unchanged: "All changes saved",
    unsaved: "Unsaved changes",
    save: "Save settings",
    enterName: "Enter your name.",
    enterEmail: "Enter an email address such as name@example.com.",
    enterThreshold: "Enter a whole number of øre from 1 to 999.",
    saved: "Saved: Spot by default, 14-day terms, price alerts above 150 øre/kWh and no weekly report.",
    invalidSettings: "These settings were not saved: a field needs fixing.",
    tooLarge: "These settings were not saved: the request is too large.",
  },
  nb: {
    browserLocale: "nb-NO",
    language: "Norsk bokmål",
    languageLabel: "Språk",
    backOffice: "Kundesenter",
    overview: "Oversikt",
    meteringPoints: "Målepunkter",
    invoices: "Fakturaer",
    settings: "Innstillinger",
    notFound: "Ikke funnet",
    notFoundDetail: "Det finnes ingen side på denne adressen.",
    toggleSidebar: "Vis eller skjul sidepanelet",
    search: "Søk",
    pages: "Sider",
    noMatch: "Ingen side eller handling passer.",
    accountMenu: "Kontomeny for Ingrid Haugen",
    asOf: { oslo: "Data per 29. mars 2026, 13:20", pagoPago: "Data per 29. mars 2026, 00:20" },
    welcome: "Hei Ingrid, du har 6 forfalte fakturaer.",
    alerts: "Prisvarsler sendes til e-posten din.",
    review: "Gå gjennom fakturaene for februar før de forfaller.",
    alertAge: "for 35 minutter siden",
    sent: "for 3 uker siden",
    due: "Forfaller 20. mars 2026",
    invoiced: "147 433,92 kr",
    areas: "NO1, NO2, NO3, NO4 og NO5",
    consumptionChange: "\u22124\u00A0% mot i fjor",
    solarChange: "+4,5\u00A0% mot i fjor",
    kpiLabels: { consumption: "Forbruk, 1.–28. mars", solar: "Solproduksjon, 1.–28. mars" },
    welcomeTitle: "Velkommen tilbake",
    skipToContent: "Hopp til innholdet",
    terms: {
      sent: "Sendt",
      due: "Forfall",
      invoiced: "Fakturert",
      priceAreas: "Prisområder",
      billingPeriod: "Faktureringsperiode",
    },
    period: "1. februar – 28. februar",
    invoicedCount: "72 fakturaer på 147 433,92 kr",
    invoiceSheet: {
      oslo: "Emma Solberg, februar 2026. 2 212,11 kr forfaller 20. mars 2026.",
      pagoPago: "Emma Solberg, februar 2026. 2 212,11 kr forfaller 19. mars 2026.",
    },
    fusePage: "Side 1 av 3",
    pointsCount: "480 målepunkter",
    oneOfPoints: "1 målepunkt av 480",
    annual: "· 17 290 kWh i året",
    unchanged: "Alle endringer er lagret",
    unsaved: "Endringer som ikke er lagret",
    save: "Lagre innstillingene",
    enterName: "Skriv inn navnet ditt.",
    enterEmail: "Skriv inn en e-postadresse, for eksempel navn@example.com.",
    enterThreshold: "Skriv inn et helt antall øre fra 1 til 999.",
    saved:
      "Lagret: Spotpris som standard, 14 dagers betalingsfrist, prisvarsler over 150 øre/kWh og ingen ukerapport.",
    invalidSettings: "Innstillingene ble ikke lagret: et felt må rettes.",
    tooLarge: "Innstillingene ble ikke lagret: forespørselen er for stor.",
  },
  sv: {
    browserLocale: "sv-SE",
    language: "Svenska",
    languageLabel: "Språk",
    backOffice: "Kundcenter",
    overview: "Översikt",
    meteringPoints: "Mätpunkter",
    invoices: "Fakturor",
    settings: "Inställningar",
    notFound: "Hittades inte",
    notFoundDetail: "Det finns ingen sida på den här adressen.",
    toggleSidebar: "Visa eller dölj sidopanelen",
    search: "Sök",
    pages: "Sidor",
    noMatch: "Ingen sida eller åtgärd matchar.",
    accountMenu: "Kontomeny för Ingrid Haugen",
    // CLDR's Swedish joins a medium date and a short time with a space, no comma.
    asOf: { oslo: "Data per 29 mars 2026 13:20", pagoPago: "Data per 29 mars 2026 00:20" },
    welcome: "Hej Ingrid, du har 6 förfallna fakturor.",
    alerts: "Prislarm skickas till din e-post.",
    review: "Gå igenom februarifakturorna innan de förfaller.",
    alertAge: "för 35 minuter sedan",
    sent: "för 3 veckor sedan",
    due: "Förfaller 20 mars 2026",
    invoiced: "147 433,92 kr",
    areas: "NO1, NO2, NO3, NO4 och NO5",
    consumptionChange: "\u22124\u00A0% jämfört med i fjol",
    solarChange: "+4,5\u00A0% jämfört med i fjol",
    kpiLabels: { consumption: "Förbrukning, 1–28 mars", solar: "Solelsproduktion, 1–28 mars" },
    welcomeTitle: "Välkommen tillbaka",
    skipToContent: "Hoppa till innehållet",
    terms: {
      sent: "Skickades",
      due: "Förfallodag",
      invoiced: "Fakturerat",
      priceAreas: "Prisområden",
      billingPeriod: "Faktureringsperiod",
    },
    period: "1 februari – 28 februari",
    invoicedCount: "72 fakturor på 147 433,92 kr",
    invoiceSheet: {
      oslo: "Emma Solberg, februari 2026. 2 212,11 kr förfaller 20 mars 2026.",
      pagoPago: "Emma Solberg, februari 2026. 2 212,11 kr förfaller 19 mars 2026.",
    },
    fusePage: "Sida 1 av 3",
    pointsCount: "480 mätpunkter",
    oneOfPoints: "1 mätpunkt av 480",
    annual: "· 17 290 kWh per år",
    unchanged: "Alla ändringar är sparade",
    unsaved: "Osparade ändringar",
    save: "Spara inställningarna",
    enterName: "Ange ditt namn.",
    enterEmail: "Ange en e-postadress, till exempel namn@example.com.",
    enterThreshold: "Ange ett heltal öre från 1 till 999.",
    saved:
      "Sparat: Spotpris som standard, 14 dagars betalningsvillkor, prislarm över 150 öre/kWh och ingen veckorapport.",
    invalidSettings: "Inställningarna sparades inte: ett fält behöver rättas.",
    tooLarge: "Inställningarna sparades inte: begäran är för stor.",
  },
  fi: {
    browserLocale: "fi-FI",
    language: "Suomi",
    languageLabel: "Kieli",
    backOffice: "Asiakaskeskus",
    overview: "Yleiskatsaus",
    meteringPoints: "Käyttöpaikat",
    invoices: "Laskut",
    settings: "Asetukset",
    notFound: "Ei löytynyt",
    notFoundDetail: "Tässä osoitteessa ei ole sivua.",
    toggleSidebar: "Näytä tai piilota sivupalkki",
    search: "Haku",
    pages: "Sivut",
    noMatch: "Yksikään sivu tai toiminto ei vastaa hakua.",
    accountMenu: "Tilivalikko: Ingrid Haugen",
    // CLDR's Finnish medium date is numeric, and its times take a period: 13.20, and 0.20 with no leading zero.
    asOf: { oslo: "Tilanne 29.3.2026 klo 13.20", pagoPago: "Tilanne 29.3.2026 klo 0.20" },
    welcome: "Hei Ingrid, sinulla on 6 erääntynyttä laskua.",
    alerts: "Hintahälytykset lähetetään sähköpostiisi.",
    review: "Tarkista helmikuun laskut ennen kuin ne erääntyvät.",
    alertAge: "35 minuuttia sitten",
    sent: "3 viikkoa sitten",
    due: "Erääntyy 20. maaliskuuta 2026",
    // Finnish has no narrow symbol for the krone: CLDR writes its code.
    invoiced: "147 433,92 NOK",
    areas: "NO1, NO2, NO3, NO4 ja NO5",
    consumptionChange: "\u22124\u00A0% viime vuoteen verrattuna",
    solarChange: "+4,5\u00A0% viime vuoteen verrattuna",
    kpiLabels: { consumption: "Kulutus, 1.–28.3.", solar: "Aurinkosähkö, 1.–28.3." },
    welcomeTitle: "Tervetuloa takaisin",
    skipToContent: "Siirry sisältöön",
    terms: {
      sent: "Lähetetty",
      due: "Eräpäivä",
      invoiced: "Laskutettu",
      priceAreas: "Hinta-alueet",
      billingPeriod: "Laskutuskausi",
    },
    period: "1. helmikuuta – 28. helmikuuta",
    invoicedCount: "72 laskua, yhteensä 147 433,92 NOK",
    invoiceSheet: {
      oslo: "Emma Solberg, helmikuu 2026. 2 212,11 NOK erääntyy 20. maaliskuuta 2026.",
      pagoPago: "Emma Solberg, helmikuu 2026. 2 212,11 NOK erääntyy 19. maaliskuuta 2026.",
    },
    fusePage: "Sivu 1/3",
    pointsCount: "480 käyttöpaikkaa",
    oneOfPoints: "1 käyttöpaikka / 480",
    annual: "· 17 290 kWh vuodessa",
    unchanged: "Kaikki muutokset on tallennettu",
    unsaved: "Tallentamattomia muutoksia",
    save: "Tallenna asetukset",
    enterName: "Anna nimesi.",
    enterEmail: "Anna sähköpostiosoite, esimerkiksi nimi@example.com.",
    enterThreshold: "Anna kokonaisluku 1–999 (äyriä).",
    saved:
      "Tallennettu: oletuksena Pörssisähkö, maksuaika 14 päivää, hintahälytykset yli 150 äyri/kWh eikä viikkoraporttia.",
    invalidSettings: "Asetuksia ei tallennettu: yksi kenttä on korjattava.",
    tooLarge: "Asetuksia ei tallennettu: pyyntö on liian suuri.",
  },
} as const satisfies Readonly<Record<string, ExpectedText>>;

/** A locale the app serves. */
export type Locale = keyof typeof EXPECTED;

/** Every locale the app serves, English first. */
export const LOCALES = ["en", "nb", "sv", "fi"] as const satisfies ReadonlyArray<Locale>;

/** A page of the app, by the path it lives at and the key of its name in `EXPECTED`. */
export const PAGES = [
  { path: "/", name: "overview" },
  { path: "/invoices", name: "invoices" },
  { path: "/metering-points", name: "meteringPoints" },
  { path: "/settings", name: "settings" },
] as const satisfies ReadonlyArray<{ readonly path: string; readonly name: keyof ExpectedText }>;

/**
 * The document's title on a page: the page's name, then the product's.
 *
 * @param text - The locale's text.
 * @param page - The page's name.
 * @returns The title.
 */
export function titleOf(text: ExpectedText, page: string): string {
  return `${page} · ${text.backOffice}`;
}
