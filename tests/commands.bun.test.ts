import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerAskUserCommands, type CommandServices, type DecisionDraft, type PendingView, type RuleDraft, type RuleView } from "../src/commands.ts";

type Selection = string | undefined | ((options: string[]) => string | undefined);
type Edit = string | undefined | ((prefill: string | undefined) => string | undefined);

function fixture(script: { select?: Selection[]; editor?: Edit[]; input?: (string | undefined)[]; confirm?: boolean[]; hasUI?: boolean } = {},
   overrides: Partial<CommandServices> = {}) {
   const notices: string[] = [];
   const edits: Array<{ title: string; prefill?: string }> = [];
   const confirmations: string[] = [];
   const settings: unknown[] = [];
   const mutations: Array<{ action: string; body: Record<string, unknown> }> = [];
   const submissions: DecisionDraft[][] = [];
   const ui = {
      async select(title: string, options: string[]) {
         const next = script.select?.shift();
         if (typeof next === "function") return next(options);
         if (next !== undefined && !options.includes(next)) throw new Error(`Script choice '${next}' not found in '${title}': ${options.join("; ")}`);
         return next;
      },
      async editor(title: string, prefill?: string) {
         edits.push({ title, prefill });
         const next = script.editor?.shift();
         return typeof next === "function" ? next(prefill) : next;
      },
      async input() { return script.input?.shift(); },
      async confirm(title: string, text: string) {
         confirmations.push(`${title}\n${text}`);
         return script.confirm?.shift() ?? false;
      },
      notify(message: string) { notices.push(message); },
   };
   const ctx = { hasUI: script.hasUI ?? true, ui } as unknown as ExtensionCommandContext;
   let handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
   registerAskUserCommands({
      registerCommand(name, command) {
         expect(name).toBe("ask-user");
         handler = command.handler;
      },
   }, {
      status: () => ({ mode: "manual", timeoutMs: 120000, pending: 2 }),
      set: (_context, scope, patch) => { settings.push({ scope, patch }); },
      reload: () => {},
      base: () => ({ global: "~/.pi/agent/ask-user-policy.md", project: ".pi/ask-user-policy.md" }),
      pending: () => [],
      history: () => [],
      rules: () => [],
      ruleHistory: () => [],
      saveRule: (_context, action, body) => { mutations.push({ action, body }); },
      submit: (_context, drafts) => { submissions.push(drafts); },
      deliver: () => 2,
      backup: () => "/local/backup.db",
      ...overrides,
   });
   return { run: (args: string) => handler!(args, ctx), notices, edits, confirmations, settings, mutations, submissions };
}

function pick(text: string): (choices: string[]) => string {
   return (choices) => {
      const selected = choices.find((choice) => choice.startsWith(text));
      if (selected === undefined) throw new Error(`No choice starting with '${text}': ${choices.join("; ")}`);
      return selected;
   };
}

const continuePreview = (content: string | undefined) => content ?? "";
const item: PendingView = {
   id: "pending-1", projectId: "proj-1", projectPath: "/project-1", version: 4, status: "pending",
   question: "Which checks should run?", createdAt: "2026-01-01", options: [{ id: "test-a", title: "A" }, { id: "test-b", title: "B" }],
   recommendation: { optionIds: ["test-a"], reason: "reduces cost" }, requiresHumanDecision: false,
   blocking: { scope: "partial", affectedTasks: ["Release"], independentTasks: ["Documentation"] },
   evidence: { pointer: "plan.md" }, origin: { sessionId: "session-2", goalId: "goal-3" },
   allowMultiple: true, allowFreeform: true,
};
const rule: RuleView = {
   id: "rule-1", version: 3, scope: "project", projectId: "proj-1", effect: "delegate", status: "candidate",
   source: "agent_inferred", content: "Run approved checks within the project budget.", category: "testing",
   evidence: { messageId: "private-evidence" }, updatedAt: "2026-01-01", expiresAt: null,
};

const multiAnswer = [pick("pending-1"), "Choose options", pick("[ ] A"), pick("[ ] B"), "Continue with 2 selected", "Only this decision"];
const importText = (rules: unknown[]) => JSON.stringify({ format: "pi-ask-user-policy-v1", rules });

describe("/ask-user commands", () => {
   test("dispatches scoped configuration, status, base locations and manual delivery", async () => {
      const f = fixture();
      await f.run("mode manual");
      await f.run("mode auto project");
      await f.run("timeout 120 global");
      await f.run("timeout 0 global");
      await f.run("status");
      await f.run("policy base");
      await f.run("deliver");
      expect(f.settings).toEqual([
         { scope: "session", patch: { mode: "manual" } },
         { scope: "project", patch: { mode: "auto" } },
         { scope: "global", patch: { timeoutMs: 120000 } },
      ]);
      expect(f.edits.map(({ prefill }) => prefill?.includes("120000") || prefill?.includes("ask-user-policy.md"))).toEqual([true, true]);
      expect(f.notices).toContain("Timeout must be a positive number of whole seconds.");
      expect(f.notices.at(-1)).toContain("marked delivered only after model receipt");
   });

   test("does not dispatch a mutation when the command context has no UI", async () => {
      const f = fixture({ hasUI: false });
      await f.run("mode auto global");
      expect(f.settings).toEqual([]);
      expect(f.notices[0]).toContain("requires an interactive UI");
   });

   test("searches across projects, filters resolved decisions and reads full details", async () => {
      const calls: unknown[] = [];
      const f = fixture({ select: ["Search", "Filter by status", "resolved", pick("pending-1"), "View full details", "Next page"], input: ["checks"] }, {
         pending: (_ctx, all, filter) => {
            calls.push({ all, ...filter });
            return filter.status === "resolved" && !filter.offset ? [{ ...item, status: "resolved", resolution: { answer: "A" } }] : [];
         },
      });
      await f.run("pending all");
      expect(calls).toContainEqual({ all: true, offset: 0, status: "pending" });
      expect(calls).toContainEqual({ all: true, offset: 1, status: "resolved", search: "checks" });
      expect(JSON.parse(f.edits[0].prefill!)).toMatchObject({ evidence: { pointer: "plan.md" }, blocking: item.blocking, origin: item.origin, resolution: { answer: "A" } });
   });

   test("stages multi-select and explicit delegation without submission, then confirms one batch", async () => {
      const delegated = { ...item, id: "pending-2", version: 7, question: "Who should decide?" };
      const f = fixture({
         select: [...multiAnswer, "Keep as batch draft", pick("pending-2"), "Authorize Agent to decide", "Only this decision", "Keep as batch draft",
            pick("Review or submit drafts"), "Review and submit all drafts", pick("Review or submit drafts"), "Review and submit all drafts"],
         input: ["Both cover the release.", ""], editor: [continuePreview, continuePreview], confirm: [false, true],
      }, { pending: () => [item, delegated] });
      await f.run("pending");
      expect(f.submissions).toEqual([[
         { id: item.id, projectId: item.projectId, version: 4, action: "resolve", source: "user", answer: { optionIds: ["test-a", "test-b"] }, reason: "Both cover the release." },
         { id: delegated.id, projectId: delegated.projectId, version: 7, action: "resolve", source: "user_delegated", answer: null },
      ]]);
      expect(f.edits[0].prefill).toContain("no option selected");
      expect(f.confirmations).toHaveLength(2);
      expect(f.notices.at(-1)).toContain("2 resolution(s) queued");
   });

   test("does not submit when the decision summary is escaped", async () => {
      const f = fixture({ select: [...multiAnswer, "Review and submit now"], input: [""] }, { pending: () => [item] });
      await f.run("pending");
      expect(f.edits[0].title).toContain("not yet submitted");
      expect(f.confirmations).toEqual([]);
      expect(f.submissions).toEqual([]);
   });

   test("refreshes after stale versions and sends a linked project rule with the selected project's ID", async () => {
      const linked: RuleDraft = { scope: "project", effect: "always_ask", category: "testing", content: "Ask before changing the risk budget.", reason: "Long-term preference", expiresAt: null };
      const received: DecisionDraft[][] = [];
      let loads = 0;
      const f = fixture({
         select: [pick("pending-1"), "Enter a custom decision", "project", pick("always_ask"), "Review and submit now"],
         editor: ["Run benchmarks first.", JSON.stringify(linked), continuePreview], input: [""], confirm: [true],
      }, {
         pending: () => { loads++; return loads > 1 ? [{ ...item, version: 5 }] : [item]; },
         submit: (_ctx, drafts) => { received.push(drafts); throw new Error("Version conflict: current version is 5."); },
      });
      await f.run("pending all");
      expect(received).toEqual([[{
         id: item.id, projectId: item.projectId, version: 4, action: "resolve", answer: { text: "Run benchmarks first." }, source: "user", rule: linked,
      }]]);
      expect(f.edits.at(-1)?.prefill).toContain(item.projectPath);
      expect(f.notices.at(-1)).toContain("Nothing submitted. Refresh");
      expect(loads).toBe(2);
   });

   test("reviews selected candidate authorizations before activating exact revisions", async () => {
      const unselected = { ...rule, id: "rule-2", scope: "global" as const };
      const f = fixture({
         select: ["Confirm selected candidates", pick("[ ] rule-1"), "Review 1 selected rule(s)"], editor: [continuePreview], confirm: [true],
      }, { rules: (_ctx, filters) => filters.status === "candidate" ? [rule, unselected] : [] });
      await f.run("policy candidates");
      expect(f.edits[0].prefill).toContain(rule.content);
      expect(f.edits[0].prefill).toContain(rule.projectId!);
      expect(f.edits[0].prefill).not.toContain(unselected.id);
      expect(f.mutations).toEqual([{ action: "confirm", body: { rules: [{ id: rule.id, version: rule.version }], reason: "User confirmed candidate rule(s)." } }]);
   });

   test("passes rule status, scope, source and category filters and opens one rule history", async () => {
      const calls: unknown[] = [];
      const f = fixture({
         select: ["Filter policies", "status", "candidate", "Filter policies", "scope", "project", "Filter policies", "source", "agent_inferred",
            "Filter policies", "category", pick("rule-1")], input: ["testing"],
      }, {
         rules: (_ctx, filters) => { calls.push(filters); return [rule]; },
         ruleHistory: (_ctx, id) => [{ id, version: 1, reason: "First revision" }],
      });
      await f.run("policy history");
      expect(calls.at(-1)).toEqual({ status: "candidate", scope: "project", source: "agent_inferred", category: "testing", offset: 0 });
      expect(f.edits[0].prefill).toContain("First revision");
   });

   test("creates and edits dynamic rules only after reviewing the draft", async () => {
      const fields = {
         scope: "project", effect: "always_ask", category: "testing", content: "Ask before changing the allotted budget.",
         reason: "New budget cap", expiresAt: null,
      };
      const text = JSON.stringify(fields);
      const f = fixture({
         select: ["Create dynamic rule", pick("rule-1"), "Edit rule"],
         editor: [text, continuePreview, text, continuePreview], confirm: [true, true],
      }, { rules: () => [rule] });
      await f.run("policy all");
      expect(f.mutations).toEqual([
         { action: "create", body: { rule: fields } },
         { action: "update", body: { id: rule.id, version: rule.version, rule: fields } },
      ]);
      expect(f.edits.at(-1)?.prefill).toContain(rule.content);
   });

   test("merges only selected rules at matching scope bindings, preserving their revisions", async () => {
      const primary = { ...rule, status: "active" };
      const other = { ...primary, id: "rule-2", version: 12 };
      const unrelated = { ...primary, id: "unrelated", projectId: "proj-2" };
      const f = fixture({
         select: [pick("rule-1"), "Merge duplicate rules", (options) => {
            expect(options.join(" ")).not.toContain(unrelated.id);
            return pick("[ ] rule-2")(options);
         }, "Review 2 selected rule(s)"], input: ["Same setting and constraint"], editor: [continuePreview], confirm: [true],
      }, { rules: () => [primary, other, unrelated] });
      await f.run("policy list");
      expect(f.mutations).toEqual([{ action: "merge", body: {
         rules: [{ id: primary.id, version: primary.version }, { id: other.id, version: other.version }], reason: "Same setting and constraint",
      } }]);
   });

   test("exports scope and provenance but not evidence or local identifiers", async () => {
      const f = fixture({ confirm: [true] }, { rules: (_ctx, filters) => filters.offset === 0 ? [rule] : [] });
      await f.run("policy export");
      expect(JSON.parse(f.edits[0].prefill!)).toEqual({ format: "pi-ask-user-policy-v1", rules: [{
         scope: rule.scope, effect: rule.effect, status: rule.status, source: rule.source, category: rule.category, content: rule.content, expiresAt: null,
      }] });
      expect(f.edits[0].prefill).not.toContain("private-evidence");
   });

   test("imports only explicitly confirmed candidates; pasted fields cannot bypass scope binding or provenance", async () => {
      const payload = importText([{ ...rule, scope: "global", status: "active", projectId: "other-project", sessionId: "other-session" }]);
      const f = fixture({ editor: [payload, continuePreview, payload, continuePreview], confirm: [false, true] });
      await f.run("policy import");
      expect(f.mutations).toEqual([]);
      await f.run("policy import");
      expect(f.confirmations[1]).toContain("No rule is activated");
      expect(f.mutations).toEqual([{ action: "import", body: { rules: [{
         scope: "global", effect: rule.effect, category: rule.category, content: rule.content, expiresAt: null,
         source: "user_imported", originalSource: "agent_inferred", originalStatus: "active", status: "candidate", reason: "User imported this rule as a candidate.",
      }] } }]);
   });
});
