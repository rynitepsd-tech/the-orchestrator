/**
 * First-run setup, as a full-window takeover: nothing behind it is usable yet,
 * so nothing behind it is shown.
 *
 * Three real steps between a welcome and a summary: connect providers, create
 * a default preset (primary model + two advisors), optionally add a second
 * preset. Everything it writes is Orchestrator-local (prefs); skipping is
 * always allowed and presets can be managed later in Settings → Presets.
 */

import type { JSX, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { engine } from "../engine-client";
import { effortName, modelLabel } from "../lib/models";
import type { SessionPreset } from "../lib/prefs";
import { useStore } from "../store";
import { AlertIcon, CheckIcon, CloseIcon, PlusIcon } from "./icons";
import { PresetForm, RECOMMENDED_ADVISORS } from "./PresetForm";
import { Providers } from "./Settings";
import { Modal } from "./ui/Modal";
import { OrbitMark, ProviderIcon } from "./ui/marks";

const WELCOME = 0;
const CONNECT = 1;
const FIRST_PRESET = 2;
const SECOND_PRESET = 3;
const DONE = 4;

/** The steps that ask for something; the welcome and the summary do not count. */
const STEPS = [
  { at: CONNECT, label: "Providers" },
  { at: FIRST_PRESET, label: "Default preset" },
  { at: SECOND_PRESET, label: "Second preset" },
];

export function Onboarding(): JSX.Element {
  const models = useStore((s) => s.models);
  const presets = useStore((s) => s.prefs.presets);
  const connected = useStore((s) => s.providers.filter((p) => p.authenticated).length);
  const addPreset = useStore((s) => s.addPreset);
  const updatePrefs = useStore((s) => s.updatePrefs);

  const [step, setStep] = useState(WELCOME);
  // Preset steps stay mounted once visited, so going back, or off to connect a
  // provider, never costs what was filled in.
  const [visited, setVisited] = useState(WELCOME);
  // Forces a fresh PresetForm when the user adds "one more" preset.
  const [formGen, setFormGen] = useState(0);
  const pageRef = useRef<HTMLDivElement>(null);
  /** The step "Connect" was clicked on, to return to. */
  const cameFrom = useRef<number>(undefined);
  const stepRef = useRef(step);
  stepRef.current = step;

  // The button that changed the step may be gone with it. Without this, focus
  // falls to <body> and Tab walks into the window behind.
  useEffect(() => {
    setVisited((v) => Math.max(v, step));
    pageRef.current?.scrollTo({ top: 0 });
    pageRef.current?.focus({ preventScroll: true });
  }, [step]);

  useEffect(
    () =>
      useStore.subscribe((s, was) => {
        // Shortcuts and menus still work, and would open these unseen.
        if (s.paletteOpen) s.setPalette(false);
        if (s.newSessionOpen) s.setNewSession(false);
        if (s.mainView === was.mainView || s.mainView === "sessions") return;
        s.setMainView("sessions");
        // "Connect" next to a model leads to Settings. The same list is one
        // step away in here.
        if (s.mainView !== "settings" || s.settingsSection !== "providers") return;
        if (stepRef.current === CONNECT) return;
        cameFrom.current = stepRef.current;
        setStep(CONNECT);
      }),
    [],
  );

  const finish = () => updatePrefs({ setupComplete: true });
  // A tick means it happened, not that the page went by.
  const settled: Record<number, boolean> = {
    [CONNECT]: connected > 0,
    [FIRST_PRESET]: presets.length > 0,
    [SECOND_PRESET]: presets.length > 1,
  };

  return (
    <Modal label="Setup" className="onb">
      <header className="onb-bar" data-tauri-drag-region>
        <ol className="onb-progress" aria-label="Setup steps" data-tauri-drag-region>
          {STEPS.map((s, i) => {
            const done = step > s.at && settled[s.at];
            return (
              <li
                key={s.at}
                className={done ? "done" : step === s.at ? "current" : undefined}
                aria-current={step === s.at ? "step" : undefined}
              >
                <span className="onb-progress-mark">
                  {done ? <CheckIcon size={11} strokeWidth={2.75} /> : i + 1}
                </span>
                {s.label}
                {done && <span className="visually-hidden"> (done)</span>}
              </li>
            );
          })}
        </ol>
        {step !== DONE && (
          <button type="button" className="btn small btn-ghost onb-skip" onClick={finish}>
            Skip setup
          </button>
        )}
      </header>

      <div ref={pageRef} className="onb-page" tabIndex={-1}>
        {step === WELCOME && (
          <div className="onb-hero">
            <Orbit />
            <h1 className="onb-hero-title">Welcome to The Orchestrator</h1>
            <p className="onb-lead">
              One primary model does the work. Advisor models from other providers read along and
              speak up when something looks wrong.
            </p>
            <button
              type="button"
              className="btn btn-primary onb-cta"
              onClick={() => setStep(CONNECT)}
            >
              Get started
            </button>
            <EngineStatus />
          </div>
        )}

        {step === CONNECT && (
          <div className="onb-col onb-providers">
            <StepHead title="Connect your providers">
              Sign in to the ones you use. With two, one can review the other's work. If you have
              run <code>omp</code> before, you may already be connected.
            </StepHead>
            <EngineStatus quiet />
            <Providers />
          </div>
        )}

        {Math.max(step, visited) >= FIRST_PRESET && (
          <div className="onb-col onb-form" hidden={step !== FIRST_PRESET}>
            <StepHead title="Choose who does the work">
              A preset is a one-click session template: a primary model, and the advisors that
              review it. Start with these two advisors and change anything you like.
            </StepHead>
            <EngineStatus quiet />
            <PresetForm
              models={models}
              initial={{ name: "Main", advisors: RECOMMENDED_ADVISORS }}
              saveLabel="Save and continue"
              onSave={(p) => {
                addPreset(p);
                setStep(SECOND_PRESET);
              }}
            />
          </div>
        )}

        {Math.max(step, visited) >= SECOND_PRESET && (
          <div
            className={`onb-col onb-form${formGen > 0 ? " again" : ""}`}
            hidden={step !== SECOND_PRESET}
          >
            <StepHead title={formGen === 0 ? "Add one for quick jobs" : "Add another preset"}>
              Two presets cover most days: a thorough one for deep work, and a fast, cheap one for
              quick questions. Add as many as you like.
            </StepHead>
            {presets.length > 0 && (
              <div className="onb-saved" role="status">
                <span>Saved</span>
                {presets.map((p) => (
                  <span key={p.name} className="chip">
                    <CheckIcon size={11} strokeWidth={2.5} />
                    {p.name}
                  </span>
                ))}
              </div>
            )}
            <EngineStatus quiet />
            <PresetForm
              key={formGen}
              models={models}
              initial={{ name: formGen === 0 ? "Quick" : "", advisors: [] }}
              saveLabel="Save preset"
              onSave={(p) => {
                addPreset(p);
                setFormGen((g) => g + 1);
                pageRef.current?.scrollTo({ top: 0 });
              }}
            />
          </div>
        )}

        {step === DONE && (
          <div className="onb-hero">
            <OrbitMark size={72} className="onb-mark" />
            <h1 className="onb-hero-title">You’re set</h1>
            <p className="onb-lead">
              {presets.length > 0
                ? "Describe a task on the home screen, pick a preset, and it starts."
                : "Describe a task on the home screen and it starts with your OMP defaults. You can create presets any time in Settings."}
            </p>
            {presets.length > 0 && (
              <div className="onb-crews">
                {presets.map((p) => (
                  <PresetCrew key={p.name} preset={p} />
                ))}
              </div>
            )}
            <button type="button" className="btn btn-primary onb-cta" onClick={finish}>
              Start using The Orchestrator
            </button>
            <p className="onb-keys">
              <span>
                <kbd className="kbd">⌘N</kbd> New session
              </span>
              <span>
                <kbd className="kbd">⌘,</kbd> Presets and providers
              </span>
            </p>
          </div>
        )}
      </div>

      {step > WELCOME && step < DONE && (
        <footer
          className={`onb-foot${step === FIRST_PRESET || (step === SECOND_PRESET && formGen === 0) ? " with-save" : ""}`}
        >
          <button type="button" className="btn btn-ghost" onClick={() => setStep(step - 1)}>
            Back
          </button>
          <span className="spacer" />
          {step === CONNECT && (
            <>
              <span className="hint onb-foot-note">
                {connected > 0
                  ? `${connected} connected`
                  : "You can also connect one later, in Settings"}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setStep(cameFrom.current ?? FIRST_PRESET);
                  cameFrom.current = undefined;
                }}
              >
                Continue
              </button>
            </>
          )}
          {step === FIRST_PRESET && (
            <button type="button" className="btn btn-ghost" onClick={() => setStep(SECOND_PRESET)}>
              Skip this step
            </button>
          )}
          {step === SECOND_PRESET && (
            <button
              type="button"
              className={`btn ${formGen > 0 ? "btn-primary" : "btn-ghost"}`}
              onClick={() => setStep(DONE)}
            >
              {formGen > 0 ? "Continue" : "Skip this step"}
            </button>
          )}
        </footer>
      )}
    </Modal>
  );
}

function StepHead({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <div className="onb-head">
      <h1>{title}</h1>
      <p>{children}</p>
    </div>
  );
}

/** The app icon, opened up and labelled: it is a picture of how a session works. */
function Orbit(): JSX.Element {
  return (
    <div className="onb-orbit">
      <span className="onb-ring" />
      <span className="onb-node hub">
        <ProviderIcon provider="anthropic" size={26} />
      </span>
      <span className="onb-node top">
        <ProviderIcon provider="openai" size={20} />
      </span>
      <span className="onb-node left">
        <ProviderIcon provider="google" size={19} />
      </span>
      <span className="onb-node right">
        <PlusIcon size={19} strokeWidth={2.25} />
      </span>
      <span className="onb-label hub">
        <strong>Primary agent</strong>
        Does the work
      </span>
      <span className="onb-label top">
        <strong>Reviewer</strong>
        Catches bugs and risky changes
      </span>
      <span className="onb-label left">
        <strong>Architect</strong>
        Questions the approach
      </span>
      <span className="onb-label right">
        <strong>Your own</strong>
        Watches what you ask it to
      </span>
    </div>
  );
}

/**
 * What the engine is doing. The app's own banners are behind this window, so
 * a failed engine has to be explained, and fixed, from here.
 */
function EngineStatus({ quiet }: { quiet?: boolean }): JSX.Element | null {
  const stage = useStore((s) => s.engineStage);
  const info = useStore((s) => s.engineInfo);
  const error = useStore((s) => s.engineError);
  const setError = useStore((s) => s.setEngineError);

  if (stage === "offline")
    return (
      <div className="banner onb-banner" role="alert">
        <AlertIcon size={15} />
        <div className="banner-body">
          <strong>The OMP engine is not running. You can still finish setup.</strong>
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
    );
  if (error)
    return (
      <div className="banner onb-banner" role="alert">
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
    );
  if (stage === "ready")
    return quiet ? null : (
      <p className="onb-status" role="status">
        <span className="dot ok" />
        Engine ready{info?.ompVersion && `, OMP ${info.ompVersion}`}
      </p>
    );
  return (
    <p className="onb-status" role="status">
      <OrbitMark size={16} spinning />
      Starting the OMP engine
    </p>
  );
}

/** A saved preset as a line-up: who works, who reviews. */
function PresetCrew({ preset }: { preset: SessionPreset }): JSX.Element {
  const models = useStore((s) => s.models);
  const advisors = preset.advisors.filter((a) => a.enabled);
  return (
    <div className="onb-crew">
      <span className="onb-crew-name truncate" title={preset.name}>
        {preset.name}
      </span>
      <span className="onb-crew-who">
        <span className="crew-member">
          <ProviderIcon model={preset.model} size={14} />
          {modelLabel(models, preset.model)}
          {preset.thinkingLevel && (
            <span className="crew-detail">{effortName(preset.thinkingLevel)}</span>
          )}
        </span>
        {advisors.map((a) => (
          <span key={a.id} className="crew-member advisor" title={modelLabel(models, a.model)}>
            <ProviderIcon model={a.model} size={14} />
            {a.name}
          </span>
        ))}
        {advisors.length === 0 && <span className="hint">No advisors</span>}
      </span>
    </div>
  );
}
