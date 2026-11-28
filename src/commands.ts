import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const MODES = ["manual", "timeout_auto", "auto"] as const;
const SCOPES = ["session", "project", "global"] as const;
const EFFECTS = ["delegate", "auto_recommended", "always_ask", "defer"] as const;
const PENDING_STATUSES = ["pending", "resolved", "delivered", "applied", "dismissed"] as const;
const RULE_STATUSES = ["active", "candidate", "disabled", "expired", "deleted"] as const;
const RULE_SOURCES = ["explicit_user_instruction", "user_confirmed", "user_imported", "agent_inferred", "agent_operational"] as const;

export type AskUserMode = (typeof MODES)[number];
export type RuleScope = (typeof SCOPES)[number];
export type RuleEffect = (typeof EFFECTS)[number];

export interface PendingView {
   id: string;
   projectId: string;
   projectPath: string;
   version: number;
   status: string;
   title?: string | null;
   question: string;
   context?: string | null;
   options: { id: string; title: string; description?: string | null; label?: string | null }[];
   recommendation?: { optionIds: string[]; reason?: string | null } | null;
   requiresHumanDecision: boolean;
   createdAt: string;
   necessityReason?: string | null;
   evidence?: unknown;
   category?: string | null;
   blocking?: { scope: string; affectedTasks?: string[]; independentTasks?: string[] } | null;
   origin?: { sessionId?: string | null; agentId?: string | null; goalId?: string | null; toolCallId?: string | null } | null;
   allowMultiple: boolean;
   allowFreeform: boolean;
   resolution?: unknown;
   targetSessionId?: string;
   transferReason?: string;
   canTransfer?: boolean;
   decisionBinding?: string;
   delegationBinding?: string;
   questions?: Omit<PendingView, 'id'|'projectId'|'projectPath'|'status'|'createdAt'|'version'|'requiresHumanDecision'>[];
}

export interface RuleView {
   id: string;
   version: number;
   scope: RuleScope;
   effect: RuleEffect;
   status: string;
   source: string;
   content: string;
   category: string;
   evidence?: unknown;
   expiresAt?: string | null;
   updatedAt: string;
   createdAt?: string | null;
   effectiveAt?: string | null;
   reason?: string | null;
   projectId?: string | null;
   sessionId?: string | null;
   binding?: string;
   bindingDecision?: unknown;
}

export interface RuleDraft {
   scope: RuleScope;
   effect: RuleEffect;
   category: string;
   content: string;
   reason: string;
   expiresAt?: string | null;
   binding?: string | null;
}

export interface DecisionDraft {
   id: string;
   projectId: string;
   version: number;
   action: "resolve" | "dismiss" | "reopen" | "transfer";
   answer: { optionIds?: string[]; text?: string } | null;
   batch?: ({optionIds?: string[]; text?: string} | null)[];
   source: "user" | "user_delegated";
   reason?: string;
   rule?: RuleDraft;
}

type PendingFilters = { status?: string; search?: string; offset?: number };
type RuleFilters = { scope?: string; category?: string; source?: string; status?: string; offset?: number };

export interface CommandServices {
   status(ctx: ExtensionCommandContext): unknown;
   set(ctx: ExtensionCommandContext, scope: RuleScope, patch: { mode?: AskUserMode; timeoutMs?: number }): void;
   reload(ctx: ExtensionCommandContext): void;
   base(ctx: ExtensionCommandContext): unknown;
   /** Return a bounded page in stable order. An omitted status includes all statuses. */
   pending(ctx: ExtensionCommandContext, all: boolean, filter: PendingFilters): PendingView[];
   history(ctx: ExtensionCommandContext, offset: number): unknown;
   /** Return a bounded page in stable order. An omitted status includes all statuses. */
   rules(ctx: ExtensionCommandContext, filters: RuleFilters): RuleView[];
   ruleHistory(ctx: ExtensionCommandContext, id: string): unknown;
   /** Look up the plugin-recorded question and choices, not agent-authored rule text. */
   binding?(ctx: ExtensionCommandContext, id: string): unknown;
   /** Mutations throw on failure. Existing rules use the displayed versions. */
   saveRule(ctx: ExtensionCommandContext, action: string, body: Record<string, unknown>): unknown;
   /** Compare all displayed versions and save the batch atomically, including linked rules; throw on failure. */
   submit(ctx: ExtensionCommandContext, drafts: DecisionDraft[]): void;
   deliver(ctx: ExtensionCommandContext): number;
   backup(ctx: ExtensionCommandContext): string;
}

const HELP = `
/ask-user                            Management menu
/ask-user status                     Current mode, timeout and pending count
/ask-user mode <manual|timeout_auto|auto> [session|project|global]
/ask-user timeout <seconds> [session|project|global]
/ask-user pending [all]              Review decisions in this project or across projects
/ask-user history                    Decision history
/ask-user reload                     Reload ask-user configuration
/ask-user deliver                    Retry delivery to the related Agent in this session
/ask-user policy [list|all|candidates|history|export|import|base]
/ask-user backup                     Back up the local store
/ask-user help                       Show these commands

Mode and timeout changes default to the current session when entered as arguments.
`.trim();

function isChoice<T extends string>(choices: readonly T[], value: unknown): value is T {
   return typeof value === "string" && choices.some((choice) => choice === value);
}

function safeText(text: string): string {
   // Preserve ordinary multiline content, but never send stored terminal controls to Pi's TUI.
   return text.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, "");
}

function summary(text: string): string {
   const line = safeText(text).replace(/\s+/g, " ").trim();
   return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

function json(value: unknown): string {
   return (JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item, 2) ?? "(none)")
      .replace(/[\x7F-\x9F]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function record(value: unknown): Record<string, unknown> {
   if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
   return value as Record<string, unknown>;
}

function requiredText(value: unknown, field: string): string {
   if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
   return value.trim();
}

function errorMessage(error: unknown): string {
   return safeText(error instanceof Error ? error.message : String(error));
}

async function view(ctx: ExtensionCommandContext, title: string, text: string): Promise<void> {
   await ctx.ui.editor(`${title} (view only; edits are ignored)`, safeText(text));
}

async function review(ctx: ExtensionCommandContext, title: string, text: string, prompt: string): Promise<boolean> {
   const preview = await ctx.ui.editor(`${title} (Enter to continue, Esc to cancel; edits are ignored)`, safeText(text));
   return preview !== undefined && await ctx.ui.confirm(title, prompt);
}

function pageActions(previous: number[], count: number): string[] {
   return [...(previous.length ? ["Previous page"] : []), ...(count ? ["Next page"] : [])];
}

function movePage(choice: string, previous: number[], offset: number, count: number): number {
   if (choice === "Previous page") return previous.pop() ?? 0;
   previous.push(offset);
   return offset + count;
}

function pendingRow(item: PendingView): string {
   return safeText(`${item.id} · ${item.status} · ${item.projectPath} · ${item.createdAt} · blocking: ${item.blocking?.scope ?? "unknown"} · recommendation: ${item.recommendation ? "yes" : "no"} · human required: ${item.requiresHumanDecision ? "yes" : "no"} · ${summary(item.title || item.question)}`);
}

function pendingDetails(item: PendingView): string {
   return json({
      id: item.id, version: item.version, status: item.status, project: item.projectPath, createdAt: item.createdAt,
      title: item.title, question: item.question, context: item.context, necessityReason: item.necessityReason,
      evidence: item.evidence, options: item.options, questions: item.questions, recommendation: item.recommendation,
      decisionBinding: item.decisionBinding, delegationBinding: item.delegationBinding,
      requiresHumanDecision: item.requiresHumanDecision, blocking: item.blocking, origin: item.origin,
      targetSessionId:item.targetSessionId, transferReason:item.transferReason, resolution: item.resolution,
   });
}

function ruleDraft(body: Record<string, unknown>): RuleDraft {
   if (!isChoice(SCOPES, body.scope)) throw new Error(`scope must be ${SCOPES.join(", ")}.`);
   if (!isChoice(EFFECTS, body.effect)) throw new Error(`effect must be ${EFFECTS.join(", ")}.`);
   const expiry = body.expiresAt;
   if (expiry != null && (typeof expiry !== "string" || !Number.isFinite(Date.parse(expiry)))) {
      throw new Error("expiresAt must be a valid date/time or null.");
   }
   return {
      scope: body.scope, effect: body.effect, category: requiredText(body.category, "category"),
      content: requiredText(body.content, "content"), reason: requiredText(body.reason, "reason"),
      expiresAt: expiry == null ? null : new Date(expiry).toISOString(),
      ...(body.binding !== undefined ? { binding: body.binding == null || body.binding === '' ? null : requiredText(body.binding,'binding') } : {}),
   };
}

async function editRule(ctx: ExtensionCommandContext, title: string, fields: RuleDraft, linked = false): Promise<RuleDraft | undefined> {
   const text = await ctx.ui.editor(title, json(fields));
   if (text === undefined) return undefined;
   try {
      const rule = ruleDraft(record(JSON.parse(text)));
      if (linked && (fields.scope !== rule.scope || fields.effect !== rule.effect || fields.binding !== rule.binding)) {
         throw new Error("A linked rule must keep the displayed scope, effect, and exact question binding.");
      }
      return rule;
   } catch (error) {
      ctx.ui.notify(`Invalid rule: ${errorMessage(error)}`, "warning");
      return undefined;
   }
}

async function collectOptions(ctx: ExtensionCommandContext, item: PendingView): Promise<DecisionDraft["answer"]> {
   const labels = item.options.map((option) => `${summary(option.title)} [${safeText(option.id)}]`);
   if (!item.allowMultiple) {
      const selected = await ctx.ui.select("Choose an option", labels);
      const index = selected === undefined ? -1 : labels.indexOf(selected);
      return index < 0 ? null : { optionIds: [item.options[index].id] };
   }
   const ids = new Set<string>();
   for (;;) {
      const toggles = labels.map((label, index) => `${ids.has(item.options[index].id) ? "[x]" : "[ ]"} ${label}`);
      const done = `Continue with ${ids.size} selected`;
      const action = await ctx.ui.select("Toggle options (Esc cancels the selection)", [...toggles, ...(ids.size ? [done] : [])]);
      if (action === undefined) return null;
      if (action === done) return { optionIds: item.options.map(({ id }) => id).filter((id) => ids.has(id)) };
      const index = toggles.indexOf(action);
      if (index < 0) return null;
      const { id } = item.options[index];
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
   }
}

async function collectDecision(ctx: ExtensionCommandContext, item: PendingView, action: string): Promise<DecisionDraft | undefined> {
   const dismiss = action === "Close as no longer relevant", reopen = action === 'Reopen decision', transfer = action === 'Transfer to this session';
   const delegate = action === "Authorize Agent to decide";
   let answer: DecisionDraft["answer"] = null;
   let batch: DecisionDraft['batch'];
   if (action === 'Answer batch' && item.questions) {
      batch = [];
      for (const q of item.questions) {
         const reply=await ctx.ui.select(safeText(q.question),[...(q.options.length?['Choose options']:[]),...(q.allowFreeform?['Enter a custom decision']:[]),'Skip this question']);
         if (!reply) return;
         if (reply==='Skip this question') { batch.push(null); continue; }
         if (reply==='Choose options') { const selected=await collectOptions(ctx,{...item,...q}); if(!selected) return; batch.push(selected); }
         else { const text=(await ctx.ui.editor('Custom decision'))?.trim(); if(!text) return; batch.push({text}); }
      }
      if(!batch.some(Boolean)) return;
   } else if (action === "Choose options") {
      answer = await collectOptions(ctx, item);
      if (!answer) return;
   } else if (action === "Enter a custom decision") {
      const text = (await ctx.ui.editor("Custom decision"))?.trim();
      if (!text) return;
      answer = { text };
   } else if (!dismiss && !delegate && !reopen && !transfer) {
      return;
   }

   const reason = (await ctx.ui.input(dismiss ? "Why is this decision no longer needed? (required)" : reopen ? 'Why reopen the decision? (required)' : transfer ? 'Why transfer the saved answer to this session? (required)' : "User note (optional; Enter for none)"))?.trim();
   if (reason === undefined || ((dismiss || reopen || transfer) && !reason)) return;
   const draft: DecisionDraft = {
      id: item.id, projectId: item.projectId, version: item.version, action: dismiss ? "dismiss" : reopen ? 'reopen' : transfer ? 'transfer' : "resolve",
      answer, ...(batch ? {batch}:{}), source: delegate ? "user_delegated" : "user", ...(reason ? { reason } : {}),
   };
   if (dismiss || reopen || transfer) return draft;

   const scope = await ctx.ui.select(`Apply to future decisions? (project: ${safeText(item.projectPath)})`, ["Only this decision", "project", "global"]);
   if (scope === "Only this decision") return draft;
   if (scope !== "project" && scope !== "global") return;
   const labels: Record<RuleEffect, string> = {
      delegate: "delegate — allow the Agent to decide without asking",
      auto_recommended: "auto_recommended — allow use of a valid recommendation when the mode permits",
      always_ask: "always_ask — require my decision",
      defer: "defer — put similar decisions in the pending list",
   };
   const choice = await ctx.ui.select(`Future rule effect (${scope})`, EFFECTS.map((effect) => labels[effect]));
   const effect = EFFECTS.find((key) => labels[key] === choice);
   if (!effect) return;
   const rule = await editRule(ctx, `Write the exact future authorization or constraint (${scope}, ${effect})`, {
      scope, effect, category: item.category || "*", content: "", reason: "", expiresAt: null,
      ...((effect==='auto_recommended' && item.decisionBinding) ? {binding:item.decisionBinding} : (effect==='delegate' && item.delegationBinding) ? {binding:item.delegationBinding} : {}),
   }, true);
   return rule ? { ...draft, rule } : undefined;
}

type PendingDraft = { item: PendingView; draft: DecisionDraft };

function draftKey(item: Pick<PendingView, "projectId" | "id">): string {
   return JSON.stringify([item.projectId, item.id]);
}

function decisionSummary({ item, draft }: PendingDraft): unknown {
   const answer = draft.answer?.optionIds?.map((id) => ({ id, title: item.options.find((option) => option.id === id)?.title }))
      ?? draft.answer?.text ?? (draft.action === 'transfer' ? { transferTo:'This session', unchangedResolution:item.resolution } : draft.action==='reopen' ? 'Reopen without changing the saved history.' : draft.source === "user_delegated" ? "Agent authorized to decide; no option selected." : "Close without a decision.");
   return {
      id: draft.id, version: draft.version, project: item.projectPath, question: item.question, action: draft.action,
      source: draft.source, answer: draft.batch ? draft.batch.map((a,i)=>({question:item.questions?.[i]?.question,decision:a?.optionIds?.map(id=>item.questions?.[i]?.options.find(o=>o.id===id)?.title??id)??a?.text??'Skipped'})) : answer,
      reason: draft.reason, futureRule: draft.rule ?? "None (this decision only)",
      ...(draft.rule?.binding ? {boundDecision: {context:item.context, options:item.options, recommendation:item.recommendation, questions:item.questions, requiresHumanDecision:item.requiresHumanDecision}} : {}),
   };
}

async function submitDecisions(ctx: ExtensionCommandContext, services: CommandServices, selection: PendingDraft[]): Promise<boolean> {
   const title = `Review ${selection.length === 1 ? "1 decision" : `${selection.length} decisions`} (not yet submitted)`;
   if (!await review(ctx, title, json(selection.map(decisionSummary)), `Submit the ${selection.length} reviewed decision(s) now?`)) return false;
   try {
      services.submit(ctx, selection.map(({ draft }) => draft));
   } catch (error) {
      ctx.ui.notify(`Nothing submitted. Refresh and replace or remove any stale drafts: ${errorMessage(error)}`, "warning");
      return false;
   }
   const resolutions = selection.filter(({ draft }) => draft.action === "resolve" || draft.action==='transfer').length;
   ctx.ui.notify(`Submitted ${selection.length} decision(s).${resolutions ? ` ${resolutions} resolution(s) queued for delivery.` : ""}`);
   return true;
}

async function pendingMenu(ctx: ExtensionCommandContext, services: CommandServices, all: boolean): Promise<void> {
   const filters: PendingFilters = { status: "pending" };
   const previous: number[] = [];
   let offset = 0;
   const drafts = new Map<string, PendingDraft>();
   for (;;) {
      const items = services.pending(ctx, all, { ...filters, offset });
      const rows = items.map(pendingRow);
      const reviewDrafts = `Review or submit drafts (${drafts.size} not submitted)`;
      const title = `Pending decisions · ${all ? "all projects" : "this project"} · ${filters.status ?? "all statuses"}${filters.search ? ` · search: ${summary(filters.search)}` : ""} · ${items.length ? `from ${offset + 1}` : "no matches"}`;
      const choice = await ctx.ui.select(title, [
         "Search", "Filter by status", ...(drafts.size ? [reviewDrafts] : []), ...rows, ...pageActions(previous, items.length),
      ]);
      if (choice === undefined) {
         if (!drafts.size || await ctx.ui.confirm("Discard unsubmitted drafts?", `${drafts.size} draft(s) will not be saved.`)) return;
      } else if (choice === "Search") {
         const search = await ctx.ui.input("Search pending decisions (blank clears the search)", filters.search);
         if (search !== undefined) {
            filters.search = search.trim() || undefined;
            offset = previous.length = 0;
         }
      } else if (choice === "Filter by status") {
         const status = await ctx.ui.select("Pending status", ["All statuses", ...PENDING_STATUSES]);
         if (status !== undefined) {
            filters.status = status === "All statuses" ? undefined : status;
            offset = previous.length = 0;
         }
      } else if (choice === "Previous page" || choice === "Next page") {
         offset = movePage(choice, previous, offset, items.length);
      } else if (choice === reviewDrafts) {
         const entries = [...drafts.entries()];
         const remove = entries.map(([, { item }]) => `Remove draft · ${item.id} · ${item.projectPath} · ${summary(item.title || item.question)}`);
         const next = await ctx.ui.select("Unsubmitted drafts", ["Review and submit all drafts", ...remove]);
         if (next === "Review and submit all drafts") {
            if (await submitDecisions(ctx, services, entries.map(([, draft]) => draft))) drafts.clear();
         } else if (next !== undefined && remove.includes(next)) {
            drafts.delete(entries[remove.indexOf(next)][0]);
         }
      } else {
         const item = items[rows.indexOf(choice)];
         if (!item) continue;
         const key = draftKey(item);
         const actions = ["View full details"];
         if (item.status !== 'dismissed') {
            if (item.options.length) actions.push("Choose options");
            if (item.allowFreeform) actions.push("Enter a custom decision");
            if (item.questions?.length) actions.push('Answer batch');
            actions.push("Authorize Agent to decide");
         }
         if (item.status === 'pending') actions.push('Close as no longer relevant','Skip for now');
         else actions.push('Reopen decision');
         if (item.canTransfer) actions.push('Transfer to this session');
         const draft = drafts.get(key);
         const draftStatus = draft ? ` · ${draft.draft.version === item.version ? "unsubmitted draft" : "stale draft; refill or remove"}` : "";
         const action = await ctx.ui.select(safeText(`${item.question}\n${item.id} · ${item.status} · version ${item.version}${draftStatus}`), actions);
         if (action === "View full details") {
            await view(ctx, "Pending decision details", pendingDetails(item));
         } else if (action && action !== "Skip for now") {
            const decision = await collectDecision(ctx, item, action);
            if (!decision) continue;
            const selected = await ctx.ui.select("This decision is not yet submitted", ["Keep as batch draft", "Review and submit now", "Discard changes"]);
            const entry = { item, draft: decision };
            if (selected === "Keep as batch draft") drafts.set(key, entry);
            if (selected === "Review and submit now" && await submitDecisions(ctx, services, [entry])) drafts.delete(key);
         }
      }
   }
}

function ruleRow(rule: RuleView): string {
   return safeText(`${rule.id} · ${rule.scope}/${rule.effect} · ${rule.source} · ${rule.status} · updated: ${rule.updatedAt} · expires: ${rule.expiresAt ?? "never"} · ${summary(rule.content)}`);
}

function ruleVersion({ id, version }: RuleView): { id: string; version: number } {
   return { id, version };
}

async function pickRules(ctx: ExtensionCommandContext, services: CommandServices, filters: RuleFilters, title: string,
   accepts: (rule: RuleView) => boolean, seed?: RuleView): Promise<RuleView[]> {
   const picked = new Map<string, RuleView>(seed ? [[seed.id, seed]] : []);
   const previous: number[] = [];
   let offset = 0;
   for (;;) {
      const page = services.rules(ctx, { ...filters, offset });
      const available = page.filter((rule) => rule.id !== seed?.id && accepts(rule));
      if (!page.length && !previous.length) {
         ctx.ui.notify("No matching rules.");
         return [];
      }
      const rows = available.map((rule) => `${picked.has(rule.id) ? "[x]" : "[ ]"} ${ruleRow(rule)}`);
      const done = `Review ${picked.size} selected rule(s)`;
      const choice = await ctx.ui.select(`${title}${seed ? ` · keep ${safeText(seed.id)}` : ""}`, [
         ...rows, ...(picked.size > (seed ? 1 : 0) ? [done] : []), ...pageActions(previous, page.length),
      ]);
      if (choice === undefined) return [];
      if (choice === done) return [...picked.values()];
      if (choice === "Previous page" || choice === "Next page") offset = movePage(choice, previous, offset, page.length);
      else {
         const selected = available[rows.indexOf(choice)];
         if (!selected) continue;
         if (picked.has(selected.id)) picked.delete(selected.id);
         else picked.set(selected.id, selected);
      }
   }
}

async function confirmCandidates(ctx: ExtensionCommandContext, services: CommandServices, rules: RuleView[]): Promise<void> {
   if (services.binding && rules.some(r=>r.binding&&(r.effect==='delegate'||r.effect==='auto_recommended')&&!r.bindingDecision)) {
      ctx.ui.notify('Cannot confirm an exact grant without its reviewed question and choices. Review that question again, or remove the binding to save the rule as guidance only.','warning');
      return;
   }
   if (!rules.length || !await review(ctx, "Review candidate authorizations and scopes", json(rules), `Activate ${rules.length} candidate rule(s) at the scopes shown?`)) return;
   services.saveRule(ctx, "confirm", { rules: rules.map(ruleVersion), reason: "User confirmed candidate rule(s)." });
   ctx.ui.notify(`Confirmed ${rules.length} candidate rule(s).`);
}

async function changeRule(ctx: ExtensionCommandContext, services: CommandServices, rule?: RuleView): Promise<void> {
   const fields: RuleDraft = {
      scope: rule?.scope ?? "project", effect: rule?.effect ?? "always_ask", category: rule?.category ?? "general",
      content: rule?.content ?? "", reason: "", expiresAt: rule?.expiresAt ?? null, binding:rule?.binding??null,
   };
   const title = `${rule ? "Edit" : "Create"} dynamic rule JSON (scope: ${SCOPES.join("/")}; effect: ${EFFECTS.join("/")})`;
   const next = await editRule(ctx, title, fields);
   if (!next) return;
   const bindingDecision = next.binding ? services.binding?.(ctx, next.binding) : undefined;
   if (services.binding && next.binding && (next.effect==='delegate'||next.effect==='auto_recommended') && !bindingDecision) {
      ctx.ui.notify('This exact grant has no reviewed or pending decision available for verification. Review the decision first.','warning');
      return;
   }
   const preview = rule ? { id: rule.id, version: rule.version, previous: rule, proposed: next, bindingDecision } : {...next,bindingDecision};
   if (!await review(ctx, "Review dynamic rule", json(preview), `${rule ? "Update" : "Create"} this ${next.scope} rule?`)) return;
   services.saveRule(ctx, rule ? "update" : "create", { ...(rule ? ruleVersion(rule) : {}), rule: next });
   ctx.ui.notify(rule ? "Rule updated." : "Rule created.");
}

async function ruleMenu(ctx: ExtensionCommandContext, services: CommandServices, rule: RuleView): Promise<void> {
   const changes: Record<string, string> = { Disable: "disable", Restore: "enable", "Delete (keep history)": "delete", "Reject candidate": "reject" };
   const actions = ["View full rule and evidence", "View rule history"];
   if (rule.status !== "deleted") actions.push("Edit rule", "Delete (keep history)");
   if (rule.status === "active") actions.push("Disable", "Merge duplicate rules");
   if (rule.status === "disabled") actions.push("Restore");
   if (rule.status === "candidate") actions.push("Confirm candidate", "Reject candidate");
   const choice = await ctx.ui.select(safeText(`${rule.id} · ${rule.scope}/${rule.effect} · ${rule.status} · version ${rule.version}\n${summary(rule.content)}`), actions);
   if (choice === "View full rule and evidence") {
      await view(ctx, "Dynamic rule details", json(rule));
   } else if (choice === "View rule history") {
      await view(ctx, `History of ${safeText(rule.id)}`, json(services.ruleHistory(ctx, rule.id)));
   } else if (choice === "Edit rule") {
      await changeRule(ctx, services, rule);
   } else if (choice === "Confirm candidate") {
      await confirmCandidates(ctx, services, [rule]);
   } else if (choice === "Merge duplicate rules") {
      const rules = await pickRules(ctx, services, { scope: rule.scope, category: rule.category, status: rule.status },
         "Select semantically equivalent rules; the first rule is kept",
         (other) => other.effect === rule.effect && other.projectId === rule.projectId && other.sessionId === rule.sessionId, rule);
      if (rules.length < 2) return;
      const reason = (await ctx.ui.input("Explain why these rules are equivalent (required)"))?.trim();
      if (!reason || !await review(ctx, "Review merge (first rule stays effective)", json(rules), "Merge these rules without expanding authorization or dropping restrictions?")) return;
      services.saveRule(ctx, "merge", { rules: rules.map(ruleVersion), reason });
      ctx.ui.notify("Rules merged.");
   } else if (choice && changes[choice]) {
      const reason = (await ctx.ui.input(`${choice}: reason (required)`))?.trim();
      if (choice==='Restore' && services.binding && rule.binding && (rule.effect==='delegate'||rule.effect==='auto_recommended') && !rule.bindingDecision) {
         ctx.ui.notify('Review the exact bound question and choices before restoring this grant.','warning');
         return;
      }
      if (!reason || !await review(ctx, `${choice} dynamic rule`, json({ rule, reason }), `${choice}: ${safeText(rule.id)} (${rule.scope})?`)) return;
      services.saveRule(ctx, changes[choice], { ...ruleVersion(rule), reason });
      ctx.ui.notify("Rule status updated.");
   }
}

const POLICY_FORMAT = "pi-ask-user-policy-v1";

async function exportPolicy(ctx: ExtensionCommandContext, services: CommandServices): Promise<void> {
   const rules = [];
   for (let offset = 0;;) {
      const page = services.rules(ctx, { offset });
      if (!page.length) break;
      rules.push(...page.map(({ scope, effect, status, source, category, content, expiresAt, binding }) => ({ scope, effect, status, source, category, content, expiresAt: expiresAt ?? null, binding })));
      offset += page.length;
   }
   if (!await ctx.ui.confirm("Open policy export?", "Copies rule text and scope/source/status metadata into a local editor. Evidence, identifiers, and history are omitted. Check the text for sensitive information before sharing.")) return;
   await view(ctx, "Copy dynamic rule export", json({ format: POLICY_FORMAT, rules }));
}

async function importPolicy(ctx: ExtensionCommandContext, services: CommandServices): Promise<void> {
   const text = await ctx.ui.editor("Paste a dynamic rule export (JSON)");
   if (text === undefined) return;
   const data = record(JSON.parse(text));
   if (data.format !== POLICY_FORMAT || !Array.isArray(data.rules) || !data.rules.length) throw new Error("Expected a nonempty pi-ask-user-policy-v1 export.");
   const rules = data.rules.map((entry: unknown) => {
      const body = record(entry);
      if (!isChoice(RULE_SOURCES, body.source) || !isChoice(RULE_STATUSES, body.status)) throw new Error("Invalid source or status in policy export.");
      return {
         ...ruleDraft({ ...body, reason: "User imported this rule as a candidate." }),
         originalSource: body.source, originalStatus: body.status, status: "candidate", source: "user_imported",
      };
   });
   if (!await review(ctx, "Review imported rules and scopes", json(rules),
      `Import ${rules.length} rule(s) as inactive candidates? Project and session rules bind to this project and session. Global rules stay global candidates. No rule is activated.`)) return;
   services.saveRule(ctx, "import", { rules });
   ctx.ui.notify(`Imported ${rules.length} candidate rule(s); none activated.`);
}

async function policyMenu(ctx: ExtensionCommandContext, services: CommandServices, mode = ""): Promise<void> {
   const filters: RuleFilters = { status: mode === "all" || mode === "history" ? undefined : mode === "candidates" ? "candidate" : "active" };
   const previous: number[] = [];
   let offset = 0;
   for (;;) {
      const rules = services.rules(ctx, { ...filters, offset });
      const rows = rules.map(ruleRow);
      const actions = mode === "history" ? [] : [
         "Create dynamic rule", "Confirm selected candidates", "Base Markdown locations", "Export dynamic rules", "Import dynamic rules",
      ];
      const title = `${mode === "history" ? "Choose a rule to view its history" : "Dynamic policies"} · ${filters.status ?? "all statuses"}${filters.scope ? ` · ${filters.scope}` : ""}${filters.source ? ` · ${filters.source}` : ""}${filters.category ? ` · ${summary(filters.category)}` : ""} · ${rules.length ? `from ${offset + 1}` : "no matches"}`;
      const choice = await ctx.ui.select(title, ["Filter policies", ...actions, ...rows, ...pageActions(previous, rules.length)]);
      if (choice === undefined) return;
      try {
         if (choice === "Create dynamic rule") await changeRule(ctx, services);
         else if (choice === "Confirm selected candidates") {
            await confirmCandidates(ctx, services, await pickRules(ctx, services, { status: "candidate" }, "Toggle candidate rules to review", () => true));
         } else if (choice === "Base Markdown locations") await view(ctx, "Base Markdown policy (separate from dynamic rules)", json(services.base(ctx)));
         else if (choice === "Export dynamic rules") await exportPolicy(ctx, services);
         else if (choice === "Import dynamic rules") await importPolicy(ctx, services);
         else if (choice === "Filter policies") {
            const field = await ctx.ui.select("Filter policies by", ["status", "scope", "source", "category"]);
            if (!isChoice(["status", "scope", "source", "category"], field)) continue;
            const choices = { status: RULE_STATUSES, scope: SCOPES, source: RULE_SOURCES };
            const value = field === "category" ? await ctx.ui.input("Policy category (blank clears the filter)", filters.category)
               : await ctx.ui.select(`Policy ${field}`, ["Any", ...choices[field]]);
            if (value !== undefined) {
               filters[field] = field !== "category" && value === "Any" ? undefined : value.trim() || undefined;
               offset = previous.length = 0;
            }
         } else if (choice === "Previous page" || choice === "Next page") {
            offset = movePage(choice, previous, offset, rules.length);
         } else {
            const rule = rules[rows.indexOf(choice)];
            if (!rule) continue;
            if (mode === "history") await view(ctx, `History of ${safeText(rule.id)}`, json(services.ruleHistory(ctx, rule.id)));
            else await ruleMenu(ctx, services, rule);
         }
      } catch (error) {
         ctx.ui.notify(`${errorMessage(error)} Refreshing policy list.`, "warning");
      }
   }
}

async function historyMenu(ctx: ExtensionCommandContext, services: CommandServices): Promise<void> {
   const previous: number[] = [];
   let offset = 0;
   for (;;) {
      const page = services.history(ctx, offset);
      await view(ctx, `Decision history${offset ? ` (from ${offset + 1})` : ""}`, json(page));
      const count = Array.isArray(page) ? page.length : 0;
      const actions = pageActions(previous, count);
      if (!actions.length) return;
      const choice = await ctx.ui.select("Decision history pages", ["Done", ...actions]);
      if (choice !== "Previous page" && choice !== "Next page") return;
      offset = movePage(choice, previous, offset, count);
   }
}

const MANAGEMENT = {
   Status: "status", "Change mode": "mode", "Set timeout": "timeout", "Pending decisions (this project)": "pending",
   "Pending decisions (all projects)": "pending all", "Decision history": "history", "Manage policies": "policy",
   "Retry decision delivery": "deliver", "Reload configuration": "reload", "Back up local store": "backup", Help: "help",
} as const;

async function configure(ctx: ExtensionCommandContext, services: CommandServices, field: "mode" | "timeout", value?: string, scope?: string): Promise<void> {
   let patch: { mode?: AskUserMode; timeoutMs?: number };
   if (field === "mode") {
      const mode = value ?? await ctx.ui.select("Ask-user mode", [...MODES]);
      if (mode === undefined) return;
      if (!isChoice(MODES, mode)) throw new Error(`Choose a mode: ${MODES.join(", ")}.`);
      patch = { mode };
   } else {
      const input = value ?? await ctx.ui.input("Timeout in whole seconds", "120");
      if (input === undefined) return;
      const seconds = Number(input);
      if (!/^\d+$/.test(input.trim()) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000)) throw new Error("Timeout must be a positive number of whole seconds.");
      patch = { timeoutMs: seconds * 1000 };
   }
   const selectedScope = scope ?? (value ? "session" : await ctx.ui.select(`Apply ${field} to which scope?`, [...SCOPES]));
   if (selectedScope === undefined) return;
   if (!isChoice(SCOPES, selectedScope)) throw new Error(`Choose a scope: ${SCOPES.join(", ")}.`);
   services.set(ctx, selectedScope, patch);
   ctx.ui.notify(`Set ${selectedScope} ${field} to ${patch.mode ?? `${patch.timeoutMs! / 1000}s`}.`);
}

async function run(ctx: ExtensionCommandContext, services: CommandServices, args: string): Promise<void> {
   if (!args.trim()) {
      for (;;) {
         const choice = await ctx.ui.select("Ask-user management", Object.keys(MANAGEMENT));
         if (!choice || !Object.hasOwn(MANAGEMENT, choice)) return;
         try {
            await run(ctx, services, MANAGEMENT[choice as keyof typeof MANAGEMENT]);
         } catch (error) {
            ctx.ui.notify(errorMessage(error), "error");
         }
      }
   }
   const tokens = args.trim().split(/\s+/);
   const [command, value, scope] = tokens;
   if (command === "mode" || command === "timeout") {
      if (tokens.length <= 3) return configure(ctx, services, command, value, scope);
   } else if (command === "pending" && tokens.length <= 2 && (value === undefined || value === "all")) {
      return pendingMenu(ctx, services, value === "all");
   } else if (command === "policy" && tokens.length <= 2) {
      if (value === "base") return view(ctx, "Base Markdown policy (separate from dynamic rules)", json(services.base(ctx)));
      if (value === "export") return exportPolicy(ctx, services);
      if (value === "import") return importPolicy(ctx, services);
      if (value === undefined || ["list", "all", "candidates", "history"].includes(value)) return policyMenu(ctx, services, value);
   } else if (tokens.length === 1) {
      switch (command) {
         case "status": return view(ctx, "Ask-user status", json(services.status(ctx)));
         case "history": return historyMenu(ctx, services);
         case "help": return view(ctx, "Ask-user help", HELP);
         case "reload": {
            services.reload(ctx);
            ctx.ui.notify("Ask-user configuration reloaded.");
            return;
         }
         case "deliver": {
            const count = services.deliver(ctx);
            ctx.ui.notify(count ? `Queued ${count} saved decision(s) for this session. They are marked delivered only after model receipt.` : "No decisions ready to deliver to this session.");
            return;
         }
         case "backup": {
            if (await ctx.ui.confirm("Back up the local ask-user store?", "The backup may contain sensitive policy and decision data.")) {
               ctx.ui.notify(`Backup created: ${safeText(services.backup(ctx))}`);
            }
            return;
         }
      }
   }
   ctx.ui.notify("Unknown /ask-user arguments. See /ask-user help.", "warning");
}

export function registerAskUserCommands(pi: Pick<ExtensionAPI, "registerCommand">, services: CommandServices): void {
   pi.registerCommand("ask-user", {
      description: "Manage ask-user mode, policies and pending decisions",
      async handler(args, ctx) {
         if (!ctx.hasUI || (ctx.mode==='rpc' && process.env.PI_ASK_USER_X_RPC_UI!=='1')) {
            ctx.ui.notify("The /ask-user command requires an interactive UI (RPC clients must opt in).", "warning");
            return;
         }
         try {
            await run(ctx, services, args);
         } catch (error) {
            ctx.ui.notify(errorMessage(error), "error");
         }
      },
   });
}
