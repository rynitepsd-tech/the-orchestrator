import { expect, test } from "bun:test";
import { handleRequest } from "../src/handlers";
import { RequestLanes } from "../src/request-lanes";

/** A manager whose session's provider is signed out. */
function signedOut() {
  const sent: string[] = [];
  const manager = {
    lanes: new RequestLanes(),
    workspaceFree: async () => {},
    assertSessionProvidersUsable: async () => {
      throw new Error("Its sign-in has expired.");
    },
    route: async (_id: string, _type: string, payload: { text: string }) => {
      sent.push(payload.text);
      return { accepted: true, mode: "started" };
    },
  };
  const prompt = (text: string, attachments?: unknown[]) =>
    handleRequest(
      { manager } as never,
      { type: "session.prompt", payload: { sessionId: "s", text, attachments } } as never,
    );
  return { sent, prompt };
}

test("a signed-out provider stops messages, not the commands that need no model", async () => {
  const { sent, prompt } = signedOut();
  for (const text of ["hello", "/compact", "/model-notes are here", "/usr/bin is missing"])
    await expect(prompt(text)).rejects.toThrow("expired");
  await expect(prompt("/model", [{ kind: "file", path: "/a" }])).rejects.toThrow("expired");
  for (const text of ["/model anthropic/x", "/usage"]) await prompt(text);
  expect(sent).toEqual(["/model anthropic/x", "/usage"]);
});

test("a message waits for the model switch before it, however long its check takes", async () => {
  const sent: string[] = [];
  const manager = {
    lanes: new RequestLanes(),
    workspaceFree: async () => {},
    assertProvidersUsable: () => Bun.sleep(50),
    assertSessionProvidersUsable: async () => {},
    route: async (_id: string, type: string) => {
      sent.push(type);
    },
  };
  const ask = (type: string, payload: object) =>
    handleRequest({ manager } as never, { type, payload: { sessionId: "s", ...payload } } as never);
  const switched = ask("session.setModel", { model: "a/b" });
  const message = ask("session.prompt", { text: "go" });
  // Another question in between is not held up.
  await ask("approval.respond", {});
  await Promise.all([switched, message]);
  expect(sent).toEqual(["approval.respond", "session.setModel", "session.prompt"]);
});
