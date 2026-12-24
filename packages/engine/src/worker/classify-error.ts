/**
 * Map an upstream failure onto the product error taxonomy — never a raw stack.
 *
 * Lives apart from `worker/main.ts` because that module is a process entry
 * point: importing it to test this would boot a whole worker.
 */
import type { EngineErrorPayload, ErrorKind } from "@orchestrator/protocol";

/**
 * A provider refusing a model because the CLIENT is too old, not because the
 * model is missing or the account lacks entitlement.
 *
 * This is reachable in normal use: OMP discovers models from the provider's
 * live endpoint, so a model released after the pinned OMP appears in the
 * picker and is only rejected when it is first used. Anthropic answers with
 * `claude_code_version_too_old` and advises running `claude update` — a
 * different product, which nobody here has. Left unclassified it surfaced as
 * a raw 400 JSON blob carrying that misdirection.
 */
const CLIENT_TOO_OLD =
  /(version_too_old|does not support this model|requires? (a )?(newer|later) version|upgrade your client)/i;

/**
 * Nothing wrong with the request, the account just cannot make it now: a rate
 * limit, a plan's allowance used up, an empty prepaid balance, or (402) a
 * provider that wants to be paid first.
 */
const OVER_LIMIT =
  /(rate.?limit|quota|429|usage limit|overloaded|\ballowance\b|credits? (is |are )?required|credit balance|(out of|insufficient|not enough|no) credits?\b|payment required|\b402\b)/;

/** Extract the provider's own human sentence from a JSON error envelope. */
function providerMessage(raw: string): string | undefined {
  const match = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

/**
 * OMP ends the message of a refused request with a line saying where it saved
 * that request (pi-ai, utils/http-inspector.ts).
 */
const REQUEST_DUMP_LINE = /^raw-http-request(-save-failed)?=/;

export function classifyError(e: unknown): EngineErrorPayload {
  const full = String((e as Error)?.message ?? e);
  // Good to have in a bug report, but no part of what went wrong: the folder
  // names in it could even decide the kind.
  const msg =
    full
      .split("\n")
      .filter((line) => !REQUEST_DUMP_LINE.test(line))
      .join("\n")
      .trim() || full;
  const lower = msg.toLowerCase();
  let kind: ErrorKind = "unknown";
  if (/abort/.test(lower)) kind = "unknown";
  else if (/(unauthorized|401|invalid api key|authentication|credential)/.test(lower))
    kind = "auth";
  else if (OVER_LIMIT.test(lower)) kind = "provider-quota";
  else if (CLIENT_TOO_OLD.test(msg)) {
    // Ranked above the generic "model not available" test: both can match, and
    // only this one can tell the user what would actually fix it.
    const detail = providerMessage(msg);
    return {
      kind: "model-unavailable",
      message:
        "This model needs a newer OMP than the one this build embeds. Update The Orchestrator, or pick another model.",
      detail: detail ? `${detail}\n\n${full.slice(0, 4000)}` : full.slice(0, 4000),
      retryable: false,
    };
  } else if (/(model .*not (found|available)|no such model|unknown model)/.test(lower))
    kind = "model-unavailable";
  else if (/(enoent|eacces|eperm|permission denied)/.test(lower)) kind = "filesystem-permission";
  else if (/mcp/.test(lower)) kind = "mcp";
  return {
    kind,
    message: msg.slice(0, 300),
    detail: msg.length > 300 || msg !== full ? full.slice(0, 4000) : undefined,
    retryable: kind === "provider-quota",
  };
}
