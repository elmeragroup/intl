// The visitor's platform, as the command menu's shortcut hint names its modifier: ⌘ on Apple's platforms, Ctrl
// elsewhere. The server reads it from the request's User-Agent and passes it in the root's props, so the hint the
// server renders is the one the client hydrates and keeps: the browser never relabels it.
import * as Schema from "effect/Schema";

/** Apple's platforms, whose shortcut modifier is ⌘, or any other, whose modifier is Ctrl. */
export const PlatformSchema = Schema.Literals(["Apple", "Other"]);

/** The visitor's platform. */
export type Platform = typeof PlatformSchema.Type;

// macOS, iOS and iPadOS, as their browsers name themselves. iPadOS's Safari asks for desktop pages as a Mac, which this
// reads as Apple too.
const APPLE = /Macintosh|Mac OS X|iPhone|iPad|iPod/u;

/**
 * The platform a User-Agent names.
 *
 * @param userAgent - The request's `User-Agent`, if it sent one.
 * @returns `Apple` for Apple's platforms, `Other` for the rest and for a request without one.
 */
export function platformOf(userAgent: string | undefined): Platform {
  return userAgent !== undefined && APPLE.test(userAgent) ? "Apple" : "Other";
}
