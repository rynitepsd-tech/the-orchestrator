/** Problems that affect the whole app, in one place above every view. */

import type { JSX } from "react";
import { engine } from "../engine-client";
import { providerLabel, signInExpired, useStore } from "../store";
import { AlertIcon, CloseIcon, KeyIcon } from "./icons";

export function EngineBanners(): JSX.Element | null {
  const stage = useStore((s) => s.engineStage);
  const error = useStore((s) => s.engineError);
  const setError = useStore((s) => s.setEngineError);
  const providers = useStore((s) => s.providers);
  const mainView = useStore((s) => s.mainView);
  const openSettings = useStore((s) => s.openSettings);

  // The engine refuses sessions on a dead sign-in: say why, route to the fix.
  const dead =
    mainView === "settings" ? [] : providers.filter((p) => !p.authenticated && p.disabledCause);
  const expired = dead.every((p) => signInExpired(p.disabledCause));
  const offline = stage === "offline";
  if (!offline && !error && dead.length === 0) return null;

  return (
    <div className="banners">
      {dead.length > 0 && (
        <div className="banner warn" role="alert">
          <KeyIcon size={15} />
          <div className="banner-body">
            <strong>
              {dead.map((p) => providerLabel(p.name)).join(", ")}{" "}
              {expired
                ? `sign-in expired, so ${dead.length === 1 ? "its" : "their"} sessions are blocked.`
                : `${dead.length === 1 ? "needs" : "need"} you to sign in again before ${
                    dead.length === 1 ? "its" : "their"
                  } sessions can run.`}
            </strong>
            <p>
              {expired
                ? "Requests through an expired sign-in can be billed to your API credits instead of your subscription. Reconnect to carry on."
                : (dead.length === 1 && dead[0].disabledCause) || "Settings has the details."}
            </p>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn small" onClick={() => openSettings("providers")}>
              Reconnect in Settings
            </button>
          </div>
        </div>
      )}
      {offline && (
        <div className="banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">
            <strong>The OMP engine is not running.</strong>
            <p>{error?.message ?? "It exited unexpectedly."}</p>
            {error?.detail && (
              <details>
                <summary>Details</summary>
                <pre className="tool-output">{error.detail}</pre>
              </details>
            )}
          </div>
          <div className="banner-actions">
            <button type="button" className="btn small" onClick={() => void engine.restart()}>
              Restart engine
            </button>
          </div>
        </div>
      )}
      {error && !offline && (
        <div className="banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">{error.message}</div>
          <div className="banner-actions">
            <button
              type="button"
              className="icon-btn small"
              title="Dismiss"
              onClick={() => setError(undefined)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
