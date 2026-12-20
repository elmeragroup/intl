// The catalog key's reserved character. `keyOf` (`@elmeragroup/intl/internal/message`) joins a context and its source
// with U+0004, so a source or context holding it could spell another message's key: "verb\u0004Open" with no context is
// the key of "Open" in context "verb". The extractor refuses it in a declaration and `parsePo` in a msgid or msgctxt,
// before either reaches a key; a translation may hold it.

/**
 * Why a message's source or context cannot be read as written: it holds the catalog key's separator.
 *
 * @param holder - What holds the text, as the failure names it (`msg()'s context`, `msgid "verb\u0004Open"`).
 * @param text - The source or context; undefined for no context.
 * @returns The failure's message, or undefined when the text holds no separator.
 */
export function keySeparatorFailure(holder: string, text: string | undefined): string | undefined {
  return text?.includes("\u0004") === true
    ? `${holder} holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character`
    : undefined;
}
