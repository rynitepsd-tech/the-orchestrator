/**
 * Typed client for the engine sidecar.
 *
 * The webview never touches a process. Frames go out through a Tauri command
 * and come back as Tauri events, so the security boundary stays in Rust.
 */

import {
  type EngineErrorPayload,
  type EngineEventFrame,
  encodeFrame,
  isEngineEventFrame,
  isEngineResponse,
  PROTOCOL_VERSION,
  type ProductEvent,
  type RequestPayloads,
  type RequestType,
  type ResponsePayloads,
} from "@orchestrator/protocol";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

type EngineLifecycle = Extract<EngineEventFrame["event"], { type: `engine.${string}` }>;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: EngineErrorPayload) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The text of a failed request. The engine rejects with a plain `{ kind, message }`, not an Error. */
export function errorMessage(e: unknown): string {
  const message = (e as { message?: unknown } | undefined)?.message;
  return typeof message === "string" && message ? message : String(e);
}

export class EngineClient {
  #pending = new Map<string, Pending>();
  #seq = 0;
  #lastSequence = 0;
  #generation = 0;
  #unlisteners: UnlistenFn[] = [];

  onEvent: (e: ProductEvent) => void = () => {};
  onLifecycle: (e: EngineLifecycle) => void = () => {};
  /** Fired when the engine process itself starts, dies, or fails to launch. */
  onSupervisor: (e: {
    kind: string;
    code?: number | null;
    message?: string;
    detail?: string;
  }) => void = () => {};
  /** Fired when the event sequence skips, i.e. frames were lost. */
  onSequenceGap: () => void = () => {};

  async connect(): Promise<void> {
    // dispose() can run while listen() is still registering (React StrictMode
    // mounts twice). A listener that arrives late belongs to a closed
    // connection: keeping it would deliver every event twice.
    const generation = ++this.#generation;
    const keep = (unlisten: UnlistenFn) => {
      if (generation === this.#generation) this.#unlisteners.push(unlisten);
      else unlisten();
    };
    keep(await listen<string>("engine://frame", (ev) => this.#onFrame(ev.payload)));
    if (generation !== this.#generation) return;
    keep(
      await listen<any>("engine://supervisor", (ev) => {
        // A dead engine resets the stream; do not report a false gap after restart.
        if (ev.payload?.kind === "spawning") this.#lastSequence = 0;
        // A dead engine also answers nothing: fail in-flight requests NOW
        // instead of letting each spin out its full 120s timeout under an
        // offline banner.
        if (ev.payload?.kind === "exited" || ev.payload?.kind === "launch-failed") {
          this.#failPending("The engine stopped before responding.");
        }
        this.onSupervisor(ev.payload);
      }),
    );
  }

  #failPending(message: string): void {
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject({ kind: "engine", message, retryable: true });
    }
    this.#pending.clear();
  }

  dispose(): void {
    this.#generation++;
    for (const u of this.#unlisteners) u();
    this.#unlisteners = [];
    this.#failPending("The engine connection closed.");
  }

  #onFrame(line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return; // a malformed frame must never take down the UI
    }

    if (isEngineResponse(frame)) {
      const p = this.#pending.get(frame.requestId);
      if (!p) return;
      this.#pending.delete(frame.requestId);
      clearTimeout(p.timer);
      if (frame.ok) p.resolve(frame.result);
      else p.reject(frame.error);
      return;
    }

    if (isEngineEventFrame(frame)) {
      if (this.#lastSequence && frame.sequence > this.#lastSequence + 1) this.onSequenceGap();
      this.#lastSequence = frame.sequence;

      const e = frame.event as ProductEvent | EngineLifecycle;
      if (typeof e.type === "string" && e.type.startsWith("engine.")) {
        this.onLifecycle(e as EngineLifecycle);
      } else {
        this.onEvent(e as ProductEvent);
      }
    }
  }

  request<T extends RequestType>(
    type: T,
    payload: RequestPayloads[T],
    timeoutMs = 120_000,
  ): Promise<ResponsePayloads[T]> {
    const requestId = `r${++this.#seq}`;
    const frame = encodeFrame({ protocolVersion: PROTOCOL_VERSION, requestId, type, payload });

    return new Promise<ResponsePayloads[T]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject({ kind: "engine", message: `Request ${type} timed out.`, retryable: true });
      }, timeoutMs);

      this.#pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      invoke("engine_send", { frame }).catch((e) => {
        this.#pending.delete(requestId);
        clearTimeout(timer);
        reject({ kind: "engine", message: String(e) });
      });
    });
  }

  restart(): Promise<void> {
    return invoke("engine_restart");
  }
}

export const engine = new EngineClient();
