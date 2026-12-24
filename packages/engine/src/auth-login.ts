/**
 * GUI-side controller for OMP's interactive login flow (AuthStorage.login).
 *
 * OMP's login contract is built for a terminal: it hands back a localhost
 * "/launch" convenience URL alongside the real authorize URL, and it asks
 * questions through `onPrompt` — an API key for key-based providers, a
 * paste-the-code fallback racing the browser callback, GitHub Copilot's
 * enterprise-domain question. A GUI has to translate that contract:
 *
 * - The browser must open the real https authorize URL, not the localhost
 *   launch route (the host only opens https).
 * - Every prompt is BRIDGED to the UI as an `engine.auth` "prompt" event with
 *   a `promptId`; the host renders an input and answers through the
 *   `providers.loginAnswer` request. This is exactly the CLI's login UX,
 *   rendered in the app instead of a terminal.
 * - `onPrompt` must NEVER reject: OMP's manual-input race swallows the
 *   rejection and retries in an unthrottled `while (true)` loop — each turn
 *   re-invoking `onPrompt` and re-emitting a lifecycle frame. That loop is how
 *   a single Connect click could pin a CPU and grow the event pipe without
 *   bound. Cancellation goes through the flow's AbortSignal instead.
 * - Some providers may close an account that is used from a third-party tool.
 *   OMP asks people to accept that first (18.18+) and goes on only when the
 *   answer is "yes". The question reaches the UI with `confirm` set, so it can
 *   be asked with buttons; anything but that word still stops the sign-in.
 */
import { randomUUID } from "node:crypto";
import type { OAuthPrompt } from "@orchestrator/omp-adapter";

export interface AuthLifecycleEvent {
  type: "engine.auth";
  provider: string;
  status: "browser" | "progress" | "prompt" | "done" | "failed";
  url?: string;
  message?: string;
  promptId?: string;
  placeholder?: string;
  allowEmpty?: boolean;
  /** Mask what is typed. */
  secret?: boolean;
  /** A risk to accept. The answer that accepts it is "yes". */
  confirm?: boolean;
}

interface OmpAuthInfo {
  url?: string;
  launchUrl?: string;
  instructions?: string;
}

/** What a person reads after stopping a sign-in. No failure, so nothing is added to it. */
export const SIGN_IN_CANCELLED = "Sign-in was cancelled.";

/** The last line of OMP's risk question, which tells a terminal user what to type. */
const TYPE_YES = /\s*Type "yes" to accept the risk and continue\s*$/;

export interface LoginController {
  /** The controller object handed to OMP's AuthStorage.login. */
  ctrl: {
    signal: AbortSignal;
    onAuth: (info: OmpAuthInfo) => void;
    onProgress: (message: string) => void;
    onPrompt: (prompt: OAuthPrompt) => Promise<string>;
  };
  /**
   * Rejects with a clean, user-facing error when the flow is cancelled from
   * the UI. Race this against the login promise: OMP's own rejection in that
   * case is a wrapped cancellation, not something to show a person.
   */
  failure: Promise<never>;
  /**
   * Deliver the user's answer (or cancellation) for an outstanding prompt.
   * Returns false when the promptId is unknown or already answered.
   */
  answerPrompt: (promptId: string, answer: string | undefined, cancel: boolean) => boolean;
  /** Stop the whole flow, also while it only waits for the browser. */
  cancel: () => void;
  /**
   * Take typed answers out of a text. OMP puts the provider's whole reply in
   * the error for a refused key, and some providers quote the key there. A key
   * without a known shape would pass the general redaction into the log.
   */
  scrub: (text: string) => string;
}

/** Shorter answers are words like "yes", not credentials. */
const MIN_TYPED_SECRET = 8;

export function createLoginController(
  provider: string,
  emitLifecycle: (e: AuthLifecycleEvent) => void,
): LoginController {
  const abort = new AbortController();
  let rejectFailure!: (e: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  // The race in login() observes this promise; this guard only silences the
  // "unhandled rejection" warning when the login promise settles first.
  failure.catch(() => {});

  const pendingPrompts = new Map<string, (answer: string) => void>();
  const typed = new Set<string>();
  const scrub = (text: string): string => {
    let out = text;
    for (const answer of typed) out = out.replaceAll(answer, "[redacted]");
    return out;
  };

  // Upstream retry loops must never flood the event pipe: identical
  // consecutive frames are collapsed. Prompt frames carry a fresh promptId
  // each time, so a genuine re-ask (e.g. a rejected pasted code) still shows.
  let lastFrame = "";
  const emit = (e: AuthLifecycleEvent): void => {
    const key = `${e.status} ${e.url ?? ""} ${e.message ?? ""} ${e.promptId ?? ""}`;
    if (key === lastFrame) return;
    lastFrame = key;
    emitLifecycle(e);
  };

  const cancelFlow = (): void => {
    // Tear the whole flow down through its signal; a prompt that is still open
    // stays parked (a rejection would spin OMP's retry loop).
    rejectFailure(Object.assign(new Error(SIGN_IN_CANCELLED), { kind: "auth" }));
    abort.abort();
  };

  return {
    failure,
    cancel: cancelFlow,
    scrub,

    answerPrompt: (promptId, answer, cancel) => {
      const resolve = pendingPrompts.get(promptId);
      if (!resolve) return false;
      pendingPrompts.delete(promptId);
      if (cancel) {
        cancelFlow();
        return true;
      }
      const value = answer?.trim() ?? "";
      if (value.length >= MIN_TYPED_SECRET) typed.add(value);
      resolve(answer ?? "");
      return true;
    },

    ctrl: {
      signal: abort.signal,

      onAuth: (info) => {
        emit({
          type: "engine.auth",
          provider,
          status: "browser",
          // The real authorize URL. The launch URL is a localhost convenience
          // route for terminals; the host refuses to open non-https URLs.
          url: String(info?.url ?? info?.launchUrl ?? ""),
          message: info?.instructions ? String(info.instructions) : undefined,
        });
      },

      onProgress: (message) => {
        emit({
          type: "engine.auth",
          provider,
          status: "progress",
          message: scrub(String(message)),
        });
      },

      onPrompt: (prompt) => {
        // Backstop against a pathological upstream ask-loop: park silently
        // rather than flooding the UI with stacked questions. Structurally
        // OMP awaits each prompt, so this should never trigger.
        if (pendingPrompts.size >= 4) return new Promise<string>(() => {});
        const promptId = randomUUID();
        const confirm = prompt?.riskAcknowledgement === true;
        const message = String(prompt?.message ?? "This provider needs a value to continue.");
        return new Promise<string>((resolve) => {
          pendingPrompts.set(promptId, resolve);
          emit({
            type: "engine.auth",
            provider,
            status: "prompt",
            promptId,
            message: confirm ? message.replace(TYPE_YES, "") : message,
            placeholder: prompt?.placeholder ? String(prompt.placeholder) : undefined,
            allowEmpty: prompt?.allowEmpty === true,
            secret: prompt?.secret === true || undefined,
            confirm: confirm || undefined,
          });
        });
      },
    },
  };
}
