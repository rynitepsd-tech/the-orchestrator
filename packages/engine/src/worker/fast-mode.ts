/** What the host has to know about fast mode besides on and off. */
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
// The engine does not depend on pi-ai itself. OMP passes all of it on here for
// extensions, from the same copy it runs on.
import {
  getEnvApiKey,
  getEnvApiKeyName,
} from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";

type AuthStorage = AgentSession["modelRegistry"]["authStorage"];

/**
 * Whether fast mode can move `provider` from a subscription to an API key.
 *
 * Since OMP 19.2.1, a request with a service tier that no signed-in account
 * offers takes an API key before the subscription: one that is stored, or the
 * provider's environment variable. That bills per token. A key OMP uses ahead
 * of any login (`models.yml`) is no change, so that is a no.
 */
export function mayUseApiKey(auth: AuthStorage, provider: string): boolean {
  if (auth.keys.source(provider)?.kind !== "oauth") return false;
  const stored = auth.credentials.list(provider).some((row) => row.credential.type === "api_key");
  return stored || hasEnvApiKey(provider);
}

function hasEnvApiKey(provider: string): boolean {
  const key = getEnvApiKey(provider);
  if (!key) return false;
  // Some variables hold a subscription's own token, which bills nothing extra.
  return !/OAUTH/i.test(getEnvApiKeyName(provider) ?? "") && !key.startsWith("sk-ant-oat");
}

export interface FastModeState {
  enabled: boolean;
  active: boolean;
  available: boolean;
  mayUseApiKey: boolean;
}

export function fastModeState(
  session: Pick<
    AgentSession,
    "model" | "modelRegistry" | "isFastModeEnabled" | "isFastModeActive" | "isFastModeSupported"
  >,
): FastModeState {
  const available = session.isFastModeSupported();
  return {
    enabled: session.isFastModeEnabled(),
    active: session.isFastModeActive(),
    available,
    mayUseApiKey:
      available &&
      session.model !== undefined &&
      mayUseApiKey(session.modelRegistry.authStorage, session.model.provider),
  };
}
