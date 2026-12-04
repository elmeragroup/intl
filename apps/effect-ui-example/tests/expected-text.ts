// What the page says in each language, written out by hand: the oracle the specs and the catalog test hold the app to.
// The translations are the POs'; money and dates are CLDR's, as Node's and Chromium's ICU write them: U+00A0 where CLDR
// puts a no-break space (between digit groups, and between an amount and its symbol). Finnish has no narrow symbol
// for the krone, so its amounts read `NOK`. The invoice is due at 11:30 on 20 March in Oslo, the default zone: already
// 21 March in Kiritimati, where the specs run the server, and still 19 March in Pago Pago, where they run the browser
// and the zone the zone cookie picks.

/** One locale's page. */
export type ExpectedText = {
  /** The document's title. */
  readonly title: string;
  /** The locale switcher's accessible name. */
  readonly language: string;
  /** The greeting, for Ingrid. */
  readonly greeting: string;
  /** The invoice line, by the zone its due date renders in. */
  readonly invoice: { readonly oslo: string; readonly pagoPago: string };
  /** The reminder button. */
  readonly addReminder: string;
  /** The reminder count, by count. */
  readonly reminders: Readonly<Record<0 | 1 | 2 | 1500, string>>;
};

/** Every locale's page, by the locale `<html lang>` names. */
export const EXPECTED_TEXT = {
  en: {
    title: "Customer portal",
    language: "Language",
    greeting: "Hello Ingrid, welcome back.",
    invoice: {
      oslo: "Your February invoice of kr 1,249.50 is due March 20, 2026.",
      pagoPago: "Your February invoice of kr 1,249.50 is due March 19, 2026.",
    },
    addReminder: "Add a reminder",
    reminders: { 0: "No reminders", 1: "1 reminder", 2: "2 reminders", 1500: "1,500 reminders" },
  },
  nb: {
    title: "Kundeportal",
    language: "Språk",
    greeting: "Hei Ingrid, velkommen tilbake.",
    invoice: {
      oslo: "Februarfakturaen din på 1 249,50 kr forfaller 20. mars 2026.",
      pagoPago: "Februarfakturaen din på 1 249,50 kr forfaller 19. mars 2026.",
    },
    addReminder: "Legg til en påminnelse",
    reminders: { 0: "Ingen påminnelser", 1: "1 påminnelse", 2: "2 påminnelser", 1500: "1 500 påminnelser" },
  },
  sv: {
    title: "Kundportal",
    language: "Språk",
    greeting: "Hej Ingrid, välkommen tillbaka.",
    invoice: {
      oslo: "Din februarifaktura på 1 249,50 kr förfaller 20 mars 2026.",
      pagoPago: "Din februarifaktura på 1 249,50 kr förfaller 19 mars 2026.",
    },
    addReminder: "Lägg till en påminnelse",
    reminders: { 0: "Inga påminnelser", 1: "1 påminnelse", 2: "2 påminnelser", 1500: "1 500 påminnelser" },
  },
  fi: {
    title: "Asiakasportaali",
    language: "Kieli",
    greeting: "Hei Ingrid, tervetuloa takaisin.",
    invoice: {
      oslo: "Helmikuun laskusi 1 249,50 NOK erääntyy 20. maaliskuuta 2026.",
      pagoPago: "Helmikuun laskusi 1 249,50 NOK erääntyy 19. maaliskuuta 2026.",
    },
    addReminder: "Lisää muistutus",
    reminders: { 0: "Ei muistutuksia", 1: "1 muistutus", 2: "2 muistutusta", 1500: "1 500 muistutusta" },
  },
} as const satisfies Readonly<Record<"en" | "nb" | "sv" | "fi", ExpectedText>>;
