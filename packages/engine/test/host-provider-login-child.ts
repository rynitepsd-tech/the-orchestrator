/**
 * Child process of host-provider-login.test.ts: signs in to and out of Google
 * AI Ultra through RuntimeManager and OMP's real flow, with Google played by a
 * replaced `fetch`. In its own process because OMP writes a note about a
 * declined permission next to the user's other state, which a test may only do
 * in a throwaway home folder.
 *
 * argv[2] is the scope "Google" grants; argv[3] the status of the sign-out.
 */
import type { AuthLifecycleEvent } from "../src/auth-login";
import { RuntimeManager } from "../src/runtime-manager";

const [, , scope = "", signOutStatus = "200"] = process.argv;
/** A key no pattern would recognise, which the provider quotes when refusing it. */
const REFUSED_KEY = "q7Zr2mX9vLk4TbN8wYc1";
const network = globalThis.fetch;
let nonce = "";
let audience = "";

globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input?.url ?? input);
  if (url === "https://oauth2.googleapis.com/token") {
    const claims = {
      iss: "https://accounts.google.com",
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce,
      sub: "1234567890",
      email: "someone@example.com",
    };
    return Response.json({
      access_token: "test-access",
      refresh_token: "test-refresh",
      expires_in: 3600,
      scope,
      id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`,
    });
  }
  if (url === "https://oauth2.googleapis.com/revoke") {
    return Response.json({ error: "invalid_token" }, { status: Number(signOutStatus) });
  }
  // The browser coming back to OMP's own local callback page.
  if (url.startsWith("http://127.0.0.1:")) return network(input, init);
  if (new Headers(init?.headers).get("authorization")?.includes(REFUSED_KEY)) {
    return Response.json({ error: { message: `Unknown key ${REFUSED_KEY}` } }, { status: 401 });
  }
  return new Response("", { status: 404 });
}) as never;

const manager = new RuntimeManager({ emit: () => {}, testMode: true });
await manager.init();

const events: AuthLifecycleEvent[] = [];
const login = await manager.login("google-ai-ultra", (event) => {
  events.push(event);
  if (event.status !== "browser") return;
  const asked = new URL(event.url!).searchParams;
  nonce = asked.get("nonce")!;
  audience = asked.get("client_id")!;
  const back = new URL(asked.get("redirect_uri")!);
  back.searchParams.set("code", "test-code");
  back.searchParams.set("state", asked.get("state")!);
  void fetch(back.href);
});
const find = async () => (await manager.providers()).find((p) => p.name === "google-ai-ultra");
const connected = await find();
const logout = await manager.logout("google-ai-ultra");
const after = await find();
// Yolo-Auto closed on 2026-12-18, so OMP has it paused.
const paused = await manager.assertProvidersUsable(["yolo-auto/any"], "Starting this session").then(
  () => "",
  (e: Error) => e.message,
);

const keyEvents: AuthLifecycleEvent[] = [];
const refused = await manager
  .login("aiand", (event) => {
    keyEvents.push(event);
    if (event.promptId)
      queueMicrotask(() => manager.answerLoginPrompt(event.promptId!, REFUSED_KEY, false));
  })
  .then(
    () => "",
    (e: Error) => `${e.stack}\n${JSON.stringify(keyEvents)}`,
  );

console.log(
  `RESULT ${JSON.stringify({ login, connected, logout, after, paused, refused, statuses: events.map((e) => e.status) })}`,
);
await manager.shutdown();
process.exit(0);
