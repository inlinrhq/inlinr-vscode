// The question asked when the editor starts on a machine with no inlinr
// connection. Without it, a new install shows only "inlinr - sign in" in the
// status bar, which is easy to miss: someone signs up on inlinr.com, installs
// the extension and never sees anything arrive. No vscode import, so the
// rule is tested on its own; extension.ts passes the editor's pieces in.

export type Store = {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void> | Promise<void>;
};

export const SIGN_IN = "Sign in";
export const LATER = "Later";
export const NEVER = "Don't ask again";

export const MESSAGE =
  "Connect inlinr to start tracking your coding time: approve this editor in your browser, once for the whole machine.";

/** Asked at most once a day after Later or a closed notification. */
export const ASK_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;

const ASKED_AT = "connectPrompt.askedAt";
const NEVER_ASK = "connectPrompt.never";

export function shouldAsk(f: {
  connected: boolean;
  enabled: boolean;
  never: boolean;
  askedAt: number | undefined;
  now: number;
}): boolean {
  if (f.connected || !f.enabled || f.never) return false;
  return f.askedAt === undefined || f.now - f.askedAt >= ASK_AGAIN_AFTER_MS;
}

export async function maybeAskToConnect(deps: {
  store: Store;
  /** True when the machine holds a device token, whichever plugin saved it. */
  connected: () => Promise<boolean>;
  /** The `inlinr.enabled` setting: off, this editor tracks nothing. */
  enabled: () => boolean;
  /** Shows the notification; undefined when it is closed unanswered. */
  ask: (
    message: string,
    ...choices: string[]
  ) => PromiseLike<string | undefined> | Promise<string | undefined>;
  signIn: () => unknown;
  now?: () => number;
}): Promise<void> {
  const now = deps.now ?? Date.now;
  if (
    !shouldAsk({
      connected: await deps.connected(),
      enabled: deps.enabled(),
      never: deps.store.get<boolean>(NEVER_ASK) === true,
      askedAt: deps.store.get<number>(ASKED_AT),
      now: now(),
    })
  ) {
    return;
  }
  // Written before the answer: a window closed while the notification is
  // open must not ask again at the next start the same day.
  await deps.store.update(ASKED_AT, now());
  const choice = await deps.ask(MESSAGE, SIGN_IN, LATER, NEVER);
  if (choice === SIGN_IN) {
    // Signed in from the Claude Code plugin or the CLI while the
    // notification waited: nothing left to do.
    if (await deps.connected()) return;
    deps.signIn();
  } else if (choice === NEVER) {
    await deps.store.update(NEVER_ASK, true);
  }
}
