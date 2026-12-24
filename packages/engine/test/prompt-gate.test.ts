import { expect, test } from "bun:test";
import { handleRequest } from "../src/handlers";

/** A manager whose session's provider is signed out. */
function signedOut() {
  const sent: string[] = [];
  const manager = {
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
