import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { integer, obj, text } from './config.ts';
import { goalWaitGuide } from './goal.ts';
import { decision } from './decision.ts';
import { deliveryTarget, pendingSummary, type PendingDecisions } from './pending.ts';
import type { Policy, UserEvidence } from './policy.ts';

const optionalString=()=>Type.Optional(Type.String());
const optRecord=()=>Type.Optional(Type.Object({}, {additionalProperties:true}));
const enums = <const T extends readonly string[]>(...values:T) => Type.Unsafe<T[number]>({ type:'string',enum:values });
const optionalOffset=()=>Type.Optional(Type.Integer({minimum:0,maximum:1_000_000}));
const optionalVersion=()=>Type.Optional(Type.Integer({minimum:1}));
const bounds = { offset:optionalOffset(),limit:Type.Optional(Type.Integer({minimum:1,maximum:100})) };
const optAnswer = Type.Optional(Type.Unsafe<unknown>({ description:'Upstream AskResponse or index-aligned batch answers.' }));
export const policySchema=Type.Object({
   action:enums('create','list','get','update','disable','enable','merge','delete','history','base'),
   id:optionalString(),version:optionalVersion(),rule:optRecord(),patch:optRecord(),reason:optionalString(),evidence:optRecord(),
   ruleIds:Type.Optional(Type.Array(Type.String())),versions:optRecord(),scope:Type.Optional(enums('project','session','global')),
   category:optionalString(),effect:optionalString(),status:optionalString(),source:optionalString(),summary:Type.Optional(Type.Boolean()),...bounds,
});
export const pendingSchema=Type.Object({
   action:enums('create','list','get','update','resolve','dismiss','acknowledge'),id:optionalString(),version:optionalVersion(),
   decision:optRecord(),patch:optRecord(),blocking:Type.Optional(Type.Unsafe<unknown>({description:'Blocking scope filter (string) or {scope, affectedTasks, independentTasks} for create.'})),
   evidence:optionalString(),reason:optionalString(),goalId:optionalString(),sessionId:optionalString(),status:optionalString(),search:optionalString(),
   ruleId:optionalString(),ruleVersion:optionalVersion(),answer:optAnswer,summary:optionalString(),...bounds,
});
export const jsonToolResult=(details:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(details)}],details});
interface Services {
   policy(ctx:ExtensionContext):Policy;
   pending(ctx:ExtensionContext):PendingDecisions;
   evidence(ctx:ExtensionContext):UserEvidence;
   changed(ctx:ExtensionContext):void;
   emit(name:string,data:Record<string,unknown>):void;
}
export function registerTools(pi:ExtensionAPI,s:Services) {
   pi.registerTool({name:'ask_user_policy',label:'Ask User Policy',exposure:'model-only',
      description:'Maintain scoped durable question rules. create {rule:{scope,category,content,effect,binding?,expiresAt?,evidence?:{messageId}}}; list/get/base/history; update {id,version,patch}; disable/enable/delete {id,version}; merge {ruleIds,versions,reason}. Explicitly verified instructions can grant permission; otherwise grants are candidates.',
      promptGuidelines:['Persist explicit long-term user preferences, authorizations, and ask requirements as work proceeds. Do not treat one answer as permission for future work or expand the scope. Keep candidates separate from effective authority.'],
      parameters:policySchema,
      async execute(_id,p,signal,_,ctx) {
         signal?.throwIfAborted();
         const policy=s.policy(ctx), action=text(p.action,'policy action',40);
         if(action==='base') return jsonToolResult(policy.snapshot().markdown);
         const result=policy.command(action,p,{evidence:s.evidence(ctx)});
         if(!['list','get','history'].includes(action)) s.emit('policy-changed',{action,id:p.id??(result as {ruleId?:string})?.ruleId});
         return jsonToolResult(result);
      },
   });
   pi.registerTool({name:'pending_decision',label:'Pending Decision',exposure:'model-only',
      description:'Persist or manage a deferred decision. create {decision:{question,options?,decisionKey?,requiresHumanDecision?},blocking?,goalId?,evidence?}; list/get; update {id,version,patch}; resolve only under a verified exact delegate rule {id,version,ruleId,ruleVersion,answer,reason}; dismiss obsolete items; acknowledge {id,version,summary} after applying.',
      promptGuidelines:['Continue all work that does not depend on a deferred decision. Apply delivered decisions only to their stated scope and acknowledge the exact version after checking previous work; never invent a user response.', 'When creating a decision with a reliable recommendation, set recommendation: {optionIds, reason} on the question and match options[].id. Do not append recommendation labels to option titles.', goalWaitGuide],
      parameters:pendingSchema,
      async execute(toolCallId,p,signal,_,ctx) {
         signal?.throwIfAborted();
         const pending=s.pending(ctx), policy=s.policy(ctx);
         if(p.action==='list') return jsonToolResult(pending.list(p).map(pendingSummary));
         if(p.action==='create') {
            const d=decision(p.decision),snapshot=policy.snapshot();
            const row=pending.create(d,snapshot,p.reason?text(p.reason,'deferred reason'):'agent_deferred',toolCallId,p);
            s.changed(ctx);
            s.emit('deferred',{id:row.id,version:row.version});
            return jsonToolResult({status:'deferred',pendingId:row.id,version:row.version,answer:null,decisionBinding:row.decisionBinding,delegationBinding:row.delegationBinding,instruction:'Pause only dependent work; continue independent work and do not assume an answer.'});
         }
         const id=text(p.id,'decision ID',100);
         if(p.action==='get') {
            const row=pending.get(id);
            // A successful result explicitly retrieves the decision. A retry or context delivery still has
            // the durable copy if the provider did not consume this tool result.
            if(deliveryTarget(row)===pending.who.sessionId&&row.status==='resolved'&&pending.markDelivered(row.id,row.version)) s.emit('decision-delivered',{id,version:row.version});
            return jsonToolResult(pending.get(id));
         }
         const v=integer(p.version,1,Number.MAX_SAFE_INTEGER,'version');
         let out;
         switch(p.action) {
            case 'update': out=pending.update(id,v,obj(p.patch),policy.snapshot()); break;
            case 'resolve': out=pending.agentResolve(id,v,p,()=>policy.snapshot(false)); break;
            case 'dismiss': out=pending.dismiss(id,v,text(p.reason,'dismissal reason')); break;
            case 'acknowledge': out=pending.acknowledge(id,v,text(p.summary,'application summary')); break;
            default: throw Error('Unsupported pending action.');
         }
         s.changed(ctx);
         s.emit(p.action==='acknowledge'?'decision-applied':p.action==='resolve'?'pending-resolved':'pending-changed',{id,version:out.version});
         return jsonToolResult(out);
      },
   });
}
