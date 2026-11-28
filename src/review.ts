import { type Identity, type Settings } from './config.ts';
import { binding, signature, type Decision } from './decision.ts';
import { reviewText, type Snapshot } from './policy.ts';
import { uid } from './store.ts';

interface Ticket { id:string; owner:string; signature:string; revision:string; expires:number; policyText:string; seen:boolean; used:boolean; oversized:boolean }
const maxReviewChars=96_000;
const owner = (i:Identity) => `${i.projectId}:${i.sessionId}`;
export const reviewInstructions = 'This is a policy review, not a question submitted to the user. Follow applicable user restrictions. If already authorized, decide and continue without another call. Otherwise call ask_user again with this reviewId, the same decision scope, and necessityReason. Omit unreliable recommendations. Do not proceed with dependent actions until the decision is settled.';
export const deferredInstructions = 'The decision is saved. Do not assume a user answer or repeat the question. Record evidence, impact and dependencies with pending_decision when helpful. Continue all independent work. Do not claim completion while it affects acceptance. Only when all remaining work is blocked may you use a supported goal wait; otherwise report the specific outstanding decision.';
export class Reviews {
   private tickets = new Map<string,Ticket>();
   private counts = new Map<string,number>();
   private activeRequests = new Set<string>();
   private recent = new Map<string,{owner:string;decision:Decision}>();
   remember(who:Identity,d:Decision) {
      for(const effect of ['auto_recommended','delegate'] as const) {
         this.recent.set(binding(d,effect),{owner:owner(who),decision:d});
         if(this.recent.size>128) this.recent.delete(this.recent.keys().next().value!);
      }
   }
   binding(who:Identity,id:string) { const r=this.recent.get(id); return r?.owner===owner(who)?r.decision:undefined; }
   clear() { this.tickets.clear(); this.counts.clear(); this.activeRequests.clear(); this.recent.clear(); }
   check(who:Identity,d:Decision,s:Snapshot,settings:Settings,id?:string,forceReason?:string):{kind:'valid'}|{kind:'review';id:string;reason:string}|{kind:'limit';reason:string} {
      const sig=signature(d), key=`${owner(who)}:${sig}:${s.revision}`;
      const ticket=id ? this.tickets.get(id) : undefined;
      const now=Date.now();
      if(!forceReason && ticket && !ticket.used && ticket.owner===owner(who) && ticket.signature===sig && ticket.revision===s.revision && ticket.expires>now && d.necessityReason) {
         ticket.used=true;
         ticket.policyText='';
         this.counts.delete(key);
         return ticket.oversized ? {kind:'limit',reason:'policy_exceeds_review_budget'} : {kind:'valid'};
      }
      const reason = forceReason ?? (!id?'first_review':!ticket||ticket.owner!==owner(who)?'unknown_review':ticket.used?'already_used':ticket.expires<=now?'expired':ticket.revision!==s.revision?'policy_changed':ticket.signature!==sig?'decision_changed':'necessity_reason_required');
      if (ticket && ticket.owner===owner(who) && (ticket.signature===sig || ticket.expires<=now)) { ticket.used=true; ticket.policyText=''; }
      const attempts=this.counts.get(key)??0;
      if(attempts>settings.maxReviewRetries) return {kind:'limit',reason:`review_retry_limit:${reason}`};
      this.counts.set(key,attempts+1);
      if(this.counts.size>512) this.counts.delete(this.counts.keys().next().value!);
      for(const [key,t] of this.tickets) if(t.expires<=now) this.tickets.delete(key);
      if(this.tickets.size>=128) this.tickets.delete(this.tickets.keys().next().value!);
      const newId=uid('review');
      const full=reviewText(s,d.decisionCategory), oversized=full.length>maxReviewChars;
      const policyText=oversized ? 'Applicable constraints exceed the safe review budget. The plugin will not open a prompt or automate this decision on this ticket. Use ask_user_policy to inspect the relevant rules and the user may review the saved decision or consolidate policy.' : full;
      this.tickets.set(newId,{id:newId,owner:owner(who),signature:sig,revision:s.revision,expires:now+settings.reviewValiditySeconds*1000,policyText,seen:false,used:false,oversized});
      return {kind:'review',id:newId,reason};
   }
   material(id:string, who:Identity) {
      const t=this.tickets.get(id);
      if(!t||t.owner!==owner(who)||t.used||t.seen||t.expires<=Date.now()) return;
      this.activeRequests.add(id);
      return t.policyText;
   }
   success() {
      for(const id of this.activeRequests) {
         const t=this.tickets.get(id);
         if(t) { t.seen=true; t.policyText=''; }
      }
      this.activeRequests.clear();
   }
   retry() { this.activeRequests.clear(); }
}
