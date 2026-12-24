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
  /**
   * A session keeps its id in the app for as long as it is open, while the
   * engine gives every process it starts for that session a new one. Only the
   * requests and events that pass here know both.
   */
  #engineId = new Map<string, string>();
  /** The session each engine id stands for, or null for a process that was replaced. */
  #appId = new Map<string, string | null>();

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
        const kind = ev.payload?.kind;
        // A dead engine resets the stream; do not report a false gap after restart.
        if (kind === "spawning") this.#lastSequence = 0;
        // A dead engine also answers nothing: fail in-flight requests NOW
        // instead of letting each spin out its full 120s timeout under an
        // offline banner. A restart that was asked for announces no exit, only
        // the process that takes its place.
        if (kind === "exited" || kind === "launch-failed" || kind === "spawning") {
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
        return;
      }
      const { sessionId } = e as ProductEvent;
      const owner = this.#appId.get(sessionId);
      if (owner !== null) this.onEvent({ ...(e as ProductEvent), sessionId: owner ?? sessionId });
    }
  }

  request<T extends RequestType>(
    type: T,
    payload: RequestPayloads[T],
    timeoutMs = 120_000,
  ): Promise<ResponsePayloads[T]> {
    const requestId = `r${++this.#seq}`;
    const { sessionId } = payload as { sessionId?: string };
    const engineId = sessionId && this.#engineId.get(sessionId);
    const frame = encodeFrame({
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      type,
      payload: engineId ? { ...payload, sessionId: engineId } : payload,
    });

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

  /** From now on, `sessionId` is the process that the engine calls `engineId`. */
  adopt(sessionId: string, engineId: string): void {
    this.#appId.set(this.#engineId.get(sessionId) ?? sessionId, null);
    this.#engineId.set(sessionId, engineId);
    this.#appId.set(engineId, sessionId);
  }

  restart(): Promise<void> {
    return invoke("engine_restart");
  }
}

export const engine = new EngineClient();
