/**
 * DIALOG CARDS: what OMP's own dialogs look like once they reach the app.
 *
 * OMP writes for a terminal: one title that holds everything. These run OMP's
 * real callers against the installed package, so a rewording or a reordering
 * upstream shows up here and not as a card with the risk text missing.
 */
import { describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import type {
  ExtensionUIContext,
  ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
  TextToolCallConsent,
  textToolCallsAllowed,
} from "@oh-my-pi/pi-coding-agent/session/text-tool-call-consent";
import { type SelectRequest, selectRequest } from "../src/worker/dialogs";

type Model = Parameters<TextToolCallConsent["ask"]>[1];
const model = {
  provider: "mockprov",
  id: "mock-alpha",
  name: "mock-alpha",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:1/v1",
} as Model;

/** Let OMP ask for consent, and answer with `reply`. */
async function askConsent(
  reply: (request: SelectRequest, options?: ExtensionUIDialogOptions) => string | undefined,
) {
  const settings = Settings.isolated();
  const requests: SelectRequest[] = [];
  const select: ExtensionUIContext["select"] = async (title, options, dialogOptions) => {
    const request = selectRequest(title, options, dialogOptions);
    requests.push(request);
    return reply(request, dialogOptions);
  };
  const consent = new TextToolCallConsent({ settings, ui: () => ({ select }), notice: () => {} });
  const allowed = await consent.ask(
    {
      kind: "calls",
      calls: [{ tool: "bash", written: '{"command":"rm -rf build"}', lacksIntent: false }],
    },
    model,
  );
  return { request: requests[0]!, asked: requests.length, allowed, settings };
}

describe("text tool call consent", () => {
  test("the card has the question, the attempt with its risk, and what each choice does", async () => {
    const { request, asked, allowed } = await askConsent(() => undefined);
    expect(asked).toBe(1);
    expect(allowed).toBe(false);
    expect(request.title).toBe("Dangerously enable in-band text tool calls?");
    expect(request.message).toContain("rm -rf build");
    expect(request.message).toContain("Anything the model reads");
    expect(request.message).not.toContain(request.title);

    const [keepOff, enable] = request.options;
    expect(request.options).toHaveLength(2);
    expect(keepOff).toMatchObject({ label: "Keep off (recommended)" });
    expect(keepOff?.description).toBeTruthy();
    expect(keepOff?.danger).toBeUndefined();
    expect(enable?.danger).toBe(true);
    expect(enable?.description).toContain("every session");
  });

  test("an option's id is what OMP takes as the answer", async () => {
    const { allowed, settings } = await askConsent((request) => request.options[1]?.id);
    expect(allowed).toBe(true);
    expect(textToolCallsAllowed(settings, model)).toBe(true);
  });

  test("running out of time is not consent, whatever was highlighted", async () => {
    const { allowed } = await askConsent((request, options) => {
      expect(options?.timeout).toBeGreaterThan(0);
      options?.onTimeout?.();
      return request.options[1]?.id;
    });
    expect(allowed).toBe(false);
  });
});

describe("select cards", () => {
  test("a one-line title stays whole", () => {
    expect(selectRequest("Pick one", ["a", "b"])).toEqual({
      kind: "select",
      title: "Pick one",
      options: [
        { id: "a", label: "a" },
        { id: "b", label: "b" },
      ],
      multi: false,
    });
  });

  // The `ask` tool's fallback: context first, question last, checked rows
  // re-shown after every toggle.
  test("a checklist marks its rows and keeps the ids OMP matches on", () => {
    const request = selectRequest(
      "Release plan\n\nWhich targets?",
      ["macOS", "Linux", "Done selecting"],
      {
        helpText: "up/down navigate",
        selectionMarker: "checkbox",
        checkedIndices: [1],
        markableCount: 2,
      },
    );
    expect(request.title).toBe("Which targets?");
    expect(request.message).toBe("Release plan");
    expect(request.options).toEqual([
      { id: "macOS", label: "☐ macOS" },
      { id: "Linux", label: "☑ Linux" },
      { id: "Done selecting", label: "Done selecting" },
    ]);
  });
});
