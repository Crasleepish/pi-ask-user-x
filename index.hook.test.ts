import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AskHook, AskParams } from "./index";
import { NATIVE_COMPONENT, type TernContext, type TernEvent, type TernNode } from "./tern";

type Tool = {
   description: string;
   execute: (id: string, params: AskParams, signal: AbortSignal | undefined, onUpdate: undefined, ctx: ExtensionContext) => ReturnType<AskHook>;
};

async function setup(execute: AskHook) {
   const { default: register } = await import("./index");
   let tool: Tool | undefined;
   const events: string[] = [];
   register({
      registerTool: (value: Tool) => { tool = value; },
      on() {},
      events: { emit: (name: string) => events.push(name) },
   } as unknown as ExtensionAPI, { execute });
   if (!tool) throw new Error("ask_user was not registered");
   return { tool, events };
}

type Prompt = {
   render(width: number): string[];
   handleInput(input: string): void;
   [NATIVE_COMPONENT](native: TernContext): TernNode;
};

function terminal() {
   let prompt: Prompt | undefined;
   let renders = 0;
   const context = {
      hasUI: true,
      ui: {
         custom: (make: Function) => new Promise((done) => {
            prompt = make(
               { terminal: { rows: 24 }, requestRender: () => { renders++; } },
               { fg: (_key: string, text: string) => text, bold: (text: string) => text },
               {
                  matches: (input: string, binding: string) => ({
                     "tui.select.up": ["\u001b[A", "up"],
                     "tui.select.down": ["\u001b[B", "down"],
                     "tui.select.confirm": ["\r", "enter"],
                     "tui.select.cancel": ["\u001b", "escape"],
                  }[binding] ?? []).includes(input),
                  getKeys: () => [],
               },
               done,
            ) as Prompt;
         }),
      },
   } as unknown as ExtensionContext;
   return {
      context,
      get renders() { return renders; },
      get prompt() {
         if (!prompt) throw new Error("No prompt component");
         return prompt;
      },
   };
}

const options = [{ id: "skip", title: "Skip" }, { id: "run", title: "Run" }];

test("ask hook presents replacement params and suppresses linked batch abort events", async () => {
   const linked = new AbortController();
   const run = new AbortController();
   const { tool, events } = await setup(async (id, params, signal, _onUpdate, _ctx, present) => {
      expect(id).toBe("call-id");
      expect(params.reviewId).toBe("review-id");
      expect(signal).toBe(run.signal);
      return present({ questions: [{ question: "First?", options }, { question: "Second?", options }] }, linked.signal);
   });
   const ui = terminal();
   const pending = tool.execute("call-id", { reviewId: "review-id" }, run.signal, undefined, ui.context);
   expect(ui.prompt.render(80).join("\n")).toContain("First?");
   linked.abort();
   expect((await pending).details).toMatchObject({ kind: "batch", cancelled: true });
   expect(events).toEqual(["herdr:blocked", "herdr:blocked"]);
});

test("controlled countdown repaints inline, ignores filter input, and can stop without closing", async () => {
   let remaining = "10s remaining";
   let textEntries = 0;
   let stops = 0;
   const { tool, events } = await setup(async (_id, params, _signal, _onUpdate, _ctx, present) => present(params, undefined, {
      countdown: () => remaining,
      onTextEntry: () => { textEntries++; },
      onStopCountdown: () => { stops++; remaining = ""; },
      recommendedOptionIds: new Set(["run"]),
   }));
   const ui = terminal();
   const pending = tool.execute("id", { question: "Choice?", options, displayMode: "inline" }, undefined, undefined, ui.context);
   expect(ui.prompt.render(80).join("\n")).toContain("10s remaining");
   expect(ui.prompt.render(80).join("\n")).toContain("[Recommended] Run");
   const originalRenders = ui.renders;
   remaining = "9s remaining";
   await new Promise((resolve) => setTimeout(resolve, 1_025));
   expect(ui.renders).toBeGreaterThan(originalRenders);
   expect(ui.prompt.render(80).join("\n")).toContain("9s remaining");
   ui.prompt.handleInput("r");
   ui.prompt.handleInput("\u0014");
   ui.prompt.handleInput("ctrl+t");
   expect(stops).toBe(1);
   expect(textEntries).toBe(0);
   expect(ui.prompt.render(80).join("\n")).not.toContain("remaining");
   ui.prompt.handleInput("\r");
   const result = await pending;
   expect(result.details).toMatchObject({ response: { kind: "selection", selections: ["Run"] } });
   expect(events).toEqual(["herdr:blocked", "herdr:blocked", "ask:answered"]);
});

test("native sheet supports untimed wait and independent recommendation detail", async () => {
   let textEntries = 0;
   let remaining = "12s remaining";
   const { tool, events } = await setup(async (_id, params, signal, _onUpdate, _ctx, present) => present(params, signal, {
      countdown: () => remaining,
      onTextEntry: () => { textEntries++; },
      onStopCountdown: () => { remaining = ""; },
      recommendedOptionIds: new Set(["run"]),
   }));
   const ui = terminal();
   const pending = tool.execute("id", { question: "Choice?", options, allowFreeform: true }, undefined, undefined, ui.context);
   let send: (event: TernEvent) => void = () => { throw new Error("No native handler"); };
   const native: TernContext = { onEvent: (handler) => { send = handler; }, field() {}, requestRender() {} };
   const choice = JSON.stringify(ui.prompt[NATIVE_COMPONENT](native));
   expect(choice).toContain('"label":[{"t":"Run"}],"detail":[{"t":"Recommended"}]');
   expect(choice).toContain("12s remaining");
   expect(choice).toContain('"click":"stopCountdown"');
   send({ ev: "action", act: "stopCountdown" });
   expect(JSON.stringify(ui.prompt[NATIVE_COMPONENT](native))).not.toContain("remaining");
   send({ ev: "select", id: "dialog.options", item: "dialog.options.freeform" });
   expect(textEntries).toBe(1);
   ui.prompt[NATIVE_COMPONENT](native);
   send({ ev: "action", act: "cancel" });
   ui.prompt[NATIVE_COMPONENT](native);
   send({ ev: "action", act: "cancel" });
   expect((await pending).details).toMatchObject({ cancelled: true });
   expect(events).toContain("ask:cancelled");
});

test("normalization preserves stable option IDs and per-question recommendations", async () => {
   const { normalizeBatchQuestions, coerceOption } = await import("./index");
   expect(coerceOption({ id: "run", label: " Run " })).toEqual({ id: "run", title: "Run" });
   const recommendation = { optionIds: ["run"], reason: "Matches the requested approach" };
   const [first, second] = normalizeBatchQuestions({ questions: [
      { question: "First?", options, recommendation },
      { question: "Second?" },
   ] });
   expect(first?.recommendation).toEqual(recommendation);
   expect(second?.recommendation).toBeUndefined();
});
