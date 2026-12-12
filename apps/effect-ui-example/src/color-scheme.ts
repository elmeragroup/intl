/** The head script and Fuse's browser layer must read the same stored preference. */
export const COLOR_SCHEME = { storageKey: "effect-ui-example-color-scheme" } as const;

/** The browser layer is listening, so the head script can stop following the system. */
export const COLOR_SCHEME_READY = "effect-ui-example:color-scheme-ready";
