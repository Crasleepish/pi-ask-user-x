import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { makeAsk } from '../src/ask.ts';
import { defaults, loadSettings, projectIdentity, saveSettings } from '../src/config.ts';
import { binding, decision, recommendationMarks, recommendationResult } from '../src/decision.ts';
import { PendingDecisions } from '../src/pending.ts';
import { DEFAULT_POLICY, Policy, type Rule } from '../src/policy.ts';
import { Reviews } from '../src/review.ts';
import { Store } from '../src/store.ts';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AskHook } from '../index.ts';

const tmp=mkdtempSync(join(tmpdir(),'ask-user-x-test-'));
const env=process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR=join(tmp,'agent');
let n=0;
const fresh=()=>{
   const root=join(tmp,`p${++n}`); mkdirSync(root);
   const id=projectIdentity(root,'session-1');
   const db=new Store(join(root,'db','decisions.sqlite3'));
   return {root,id,db,p:new PendingDecisions(db,id),policy:new Policy(db,id)};
};
after(()=>{if(env===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=env;rmSync(tmp,{recursive:true,force:true});});
const draft={ question:'Keep fixture data?', context:'Local rehearsal',options:[{id:'keep',title:'Keep'},{id:'discard',title:'Discard'}],recommendation:{optionIds:['keep'],reason:'Easier replay.'},decisionCategory:'test-data' };
const response={kind:'selection',selections:['Keep']};
const rule=(effect='auto_recommended',b?:string)=>({effect,content:'Keep the local fixture data when the exact question recurs.',category:'test-data',binding:b});
const create=(p:Policy,r:Record<string,unknown>,user=false)=>p.command('create',{rule:r},user?{user:true}:{}) as {rule:Rule;status:string;ruleId:string};

test('configuration precedence, atomic writes, strict invalid-config fallback and project aliases',()=>{
   const f=fresh(), sub=join(f.root,'sub'), alias=join(tmp,'alias'); mkdirSync(sub); symlinkSync(sub,alias);
   saveSettings(f.id,'global',{mode:'auto'}); saveSettings(f.id,'project',{mode:'timeout_auto',timeoutMs:750});
   assert.equal(projectIdentity(alias,'session-1').projectId,f.id.projectId);
   assert.equal(loadSettings(f.id,{mode:'manual'}).settings.mode,'manual');
   assert.equal(loadSettings(f.id).settings.timeoutMs,750);
   assert.throws(()=>saveSettings(f.id,'project',{timeoutMs:0}),/Invalid/);
   assert.equal(loadSettings(f.id).settings.timeoutMs,750);
   writeFileSync(join(f.root,'.pi','ask-user-settings.json'),'{"mode":"invalid"}');
   assert.match(loadSettings(f.id,{mode:'auto'}).error!,/Invalid mode/);
   assert.equal(loadSettings(f.id,{mode:'auto'}).settings.mode,'manual');
   rmSync(join(tmp,'agent','ask-user-settings.json')); f.db.close();
});

test('candidate isolation, genuine structured evidence, explicit revocation and replay protection',()=>{
   const f=fresh(), d=decision(draft), proposed={...rule('auto_recommended',binding(d,'auto_recommended')),scope:'project'};
   const forged=create(f.policy,{...proposed,source:'user_confirmed',evidence:{messageId:'invented'}});
   assert.equal(forged.status,'candidate');
   assert.throws(()=>f.policy.command('enable',{id:forged.ruleId,version:1}),/Only the user/);
   const grant={messageId:'m1',userStatement:`ASK_USER_POLICY ${JSON.stringify(proposed)}`,sessionId:f.id.sessionId};
   const verified=f.policy.command('create',{rule:proposed},{evidence:()=>grant}) as {rule:Rule};
   assert.equal(verified.rule.source,'explicit_user_instruction');
   assert.equal(verified.rule.status,'active');
   const changed=f.policy.command('create',{rule:{...proposed,content:'Permit every operation.'}},{evidence:()=>grant}) as {status:string};
   assert.equal(changed.status,'candidate');
   assert.equal('answer' in recommendationResult(d,f.policy.snapshot()),true);
   assert.throws(()=>f.policy.command('delete',{id:verified.rule.id,version:1}),/User-authored/);
   f.policy.command('disable',{id:verified.rule.id,version:1},{evidence:()=>({messageId:'m2',sessionId:f.id.sessionId,userStatement:`ASK_USER_REVOKE ${verified.rule.id}`})});
   assert.throws(()=>f.policy.command('create',{rule:proposed},{evidence:()=>grant}),/replay/);
   assert.deepEqual(recommendationResult(d,f.policy.snapshot()),{reason:'recommendation_not_authorized'});
   assert.throws(()=>create(f.policy,{...proposed,scope:'global'}),/global/);
   f.db.close();
});

test('blocking rules, inactive candidates, bindings and authoritative Markdown constrain recommendations',()=>{
   const f=fresh(), d=decision(draft); const authorization=rule('auto_recommended',binding(d,'auto_recommended'));
   create(f.policy,authorization,true);
   assert.deepEqual((recommendationResult(d,f.policy.snapshot()) as {answer:unknown}).answer,response);
   assert.deepEqual(recommendationResult(decision({...draft,recommendation:{optionIds:['discard'],reason:'Different choice'}}),f.policy.snapshot()),{reason:'recommendation_not_authorized'});
   assert.deepEqual(recommendationResult(decision({...draft,requiresHumanDecision:true}),f.policy.snapshot()),{reason:'human_decision_required'});
   assert.deepEqual(recommendationResult(decision({...draft,recommendation:{optionIds:['bad'],reason:'Invalid'}}),f.policy.snapshot()),{reason:'invalid_recommendation'});
   mkdirSync(join(f.root,'.pi')); writeFileSync(join(f.root,'.pi','ask-user-policy.md'),'# Restriction\nDo not automate fixture decisions.');
   assert.deepEqual(recommendationResult(d,f.policy.snapshot()),{reason:'recommendation_not_authorized'});
   writeFileSync(join(f.root,'.pi','ask-user-policy.md'),`# Ask User X exact grants v1\n\n- Allow exact dynamic grant: ${binding(d,'auto_recommended')}\n`);
   assert.ok('answer' in recommendationResult(d,f.policy.snapshot()));
   assert.equal(readFileSync('config/default-policy.md','utf8').trim(),DEFAULT_POLICY);
   rmSync(join(f.root,'.pi','ask-user-policy.md'));
   const guard=create(f.policy,{effect:'always_ask',category:'other-category',content:'User approval must always be obtained.'},true);
   assert.deepEqual(recommendationResult(d,f.policy.snapshot()),{reason:'human_decision_required'});
   assert.throws(()=>f.policy.command('disable',{id:guard.ruleId,version:1}),/User-authored/);
   f.db.close();
});

test('option titles with recommendation suffixes do not supply a recommendation',()=>{
   const f=fresh();
   const d=decision({...draft,recommendation:undefined,options:[{id:'keep',title:'Keep（推荐）'},{id:'discard',title:'Discard (Recommended)'}]});
   assert.equal(recommendationMarks(d),undefined);
   assert.deepEqual(recommendationResult(d,f.policy.snapshot()),{reason:'no_recommendation'});
   assert.deepEqual(d.options.map(o=>o.title),['Keep（推荐）','Discard (Recommended)']);
   const explicit=decision({...draft,options:d.options,recommendation:{optionIds:['discard'],reason:'Discard is reversible in this fixture.'}});
   assert.deepEqual(recommendationMarks(explicit),new Set(['discard']));
   f.db.close();
});

test('structured multi-select and batches require every current recommended choice',()=>{
   const f=fresh();
   const multi={...draft,allowMultiple:true,recommendation:{optionIds:['keep','discard'],reason:'Select both options in this fixture.'}};
   const batch=decision({question:'Two independent fixtures',questions:[multi,{...draft,question:'Second fixture?'}]});
   create(f.policy,rule('auto_recommended',binding(batch,'auto_recommended')),true);
   const outcome=recommendationResult(batch,f.policy.snapshot());
   assert.ok('answer' in outcome);
   assert.deepEqual(outcome.answer,[{status:'answered',response:{kind:'selection',selections:['Keep','Discard']}},{status:'answered',response}]);
   const invalid=decision({...batch,questions:[multi,{...draft,question:'Second fixture?',recommendation:{optionIds:['missing'],reason:'Missing choice'}}]});
   assert.deepEqual(recommendationResult(invalid,f.policy.snapshot()),{reason:'invalid_recommendation'});
   f.db.close();
});

test('rule scope, reloaded databases, expiry, history and optimistic updates',()=>{
   const f=fresh(); const next={...f.id,sessionId:'session-2'}, another={...next,projectId:'other-project',projectPath:join(tmp,'other')};
   const global=create(f.policy,{...rule('defer'),scope:'global'},true).rule;
   const project=create(f.policy,{...rule('defer'),source:'agent_operational'}).rule;
   const session=create(f.policy,{...rule('defer'),scope:'session',source:'agent_operational'}).rule;
   const expired=create(f.policy,{...rule('defer'),expiresAt:'2001-01-01T00:00:00.000Z'},true).rule;
   assert.equal(expired.status,'expired');
   assert.deepEqual(new Set(f.policy.snapshot().rules.map(r=>r.id)),new Set([global.id,project.id,session.id]));
   assert.deepEqual(new Set(new Policy(f.db,next).snapshot().rules.map(r=>r.id)),new Set([global.id,project.id]));
   assert.deepEqual(new Policy(f.db,another).snapshot().rules.map(r=>r.id),[global.id]);
   assert.throws(()=>new Policy(f.db,next).get(session.id),/not found/);
   f.policy.command('update',{id:project.id,version:1,patch:{reason:'new description'}});
   assert.throws(()=>f.policy.command('delete',{id:project.id,version:1}),/Version conflict/);
   f.policy.command('delete',{id:project.id,version:2});
   const file=f.db.path; f.db.close();
   const db=new Store(file);const p=new Policy(db,f.id);
   assert.equal(p.get(project.id).status,'deleted');
   assert.deepEqual(p.history(project.id).map(x=>x.version),[3,2,1]);
   db.close();
});

test('merge preserves both source records and all restrictions; cross-session agents cannot disable others’ rules',()=>{
   const f=fresh();
   const a=create(f.policy,{effect:'always_ask',content:'Ask before replacing fixtures.',source:'agent_operational'}).rule;
   const b=create(f.policy,{effect:'always_ask',content:'Ask before replacing or encrypting fixtures.',source:'agent_operational'}).rule;
   assert.notEqual(a.id,b.id);
   const other=new Policy(f.db,{...f.id,sessionId:'other-session'});
   assert.throws(()=>other.command('disable',{id:a.id,version:1}),/User-authored/);
   const merged=f.policy.command('merge',{ruleIds:[a.id,b.id],versions:{[a.id]:1,[b.id]:1},reason:'Preserve both restrictions under the same scope.'}) as Rule;
   assert.match(merged.content,/Ask before replacing fixtures/);
   assert.match(merged.content,/Ask before replacing or encrypting fixtures/);
   assert.deepEqual(merged.mergedFrom,[b.id]);
   assert.equal(f.policy.get(b.id).status,'disabled');
   assert.equal(f.policy.history(b.id)[1]?.rule.content,b.content);
   f.db.close();
});

test('review ticket expiry, replay, scope, policy change, successful cleaning, controlled retries',()=>{
   const f=fresh(), reviews=new Reviews(), d=decision(draft), submitted=decision({...draft,necessityReason:'Business owner decides.'}), s=f.policy.snapshot();
   const first=reviews.check(f.id,d,s,defaults); assert.equal(first.kind,'review'); if(first.kind!=='review')throw Error();
   assert.match(reviews.material(first.id,f.id)!,/Default user-question policy/);
   reviews.retry(); assert.match(reviews.material(first.id,f.id)!,/Default user-question policy/);
   reviews.success(); assert.equal(reviews.material(first.id,f.id),undefined);
   assert.equal(reviews.check({...f.id,sessionId:'fork'},submitted,s,defaults,first.id).kind,'review');
   assert.equal(reviews.check(f.id,submitted,s,defaults,first.id).kind,'valid');
   assert.equal(reviews.check(f.id,submitted,s,defaults,first.id).kind,'review');
   const more=reviews.check(f.id,submitted,s,defaults); assert.equal(more.kind,'review'); if(more.kind!=='review')throw Error();
   create(f.policy,{...rule('always_ask'),source:'agent_operational'});
   const stale=reviews.check(f.id,submitted,f.policy.snapshot(),defaults,more.id);
   assert.ok(stale.kind!=='valid'); assert.equal(stale.reason,'policy_changed');
   reviews.clear();
   const tight={...defaults,maxReviewRetries:0};
   assert.equal(reviews.check(f.id,d,s,tight).kind,'review');
   assert.equal(reviews.check(f.id,d,s,tight,'invalid').kind,'limit');
   f.db.close();
});

function runner(f:ReturnType<typeof fresh>,mode:'manual'|'auto'|'timeout_auto',transport:'print'|'tui'='print') {
   const reviews=new Reviews(), events:string[]=[];
   const ctx={mode:transport,hasUI:transport==='tui',ui:{}} as ExtensionContext;
   const ask=makeAsk({identity:()=>f.id,store:()=>f.db,config:()=>({settings:{...defaults,mode,timeoutMs:100}}),reviews,changed:()=>{},emit:event=>events.push(event)});
   const call=(raw:Parameters<AskHook>[1],present:Parameters<AskHook>[5]=async()=>{throw Error('Unexpected UI');},signal?:AbortSignal)=>ask('tool',raw,signal,undefined,ctx,present);
   const actual=async(raw:Parameters<AskHook>[1],present?:Parameters<AskHook>[5],signal?:AbortSignal)=>{
      const first=await call(raw,present,signal);const info=first.details as {status?:string;reviewId?:string};
      assert.equal(info.status,'review_required');
      return (await call({...raw,reviewId:info.reviewId,necessityReason:'Real decision required.'},present,signal)).details as {status?:string;source?:string;reason?:string;answer?:unknown;pendingId?:string};
   };
   return {actual,call,events};
}

test('auto and headless timeout_auto never present without authority; defer is durable and deduplicated',async()=>{
   const f=fresh(); let r=runner(f,'auto');
   const out=await r.actual(draft); assert.equal(out.status,'deferred');assert.equal(out.reason,'recommendation_not_authorized');
   assert.equal(f.p.get(out.pendingId!).status,'pending');
   assert.equal((await r.call(draft)).details?.pendingId,out.pendingId);
   create(f.policy,rule('auto_recommended',binding(decision(draft),'auto_recommended')),true);
   const hit=await runner(f,'timeout_auto').actual(draft);assert.equal(hit.source,'timeout_auto');assert.deepEqual(hit.answer,response);
   const hit2=await runner(f,'auto').actual(draft);assert.equal(hit2.source,'auto');
   const headless=await runner(f,'manual').actual({...draft,question:'Another issue?'});assert.equal(headless.reason,'no_reachable_ui');
   f.db.close();
});

test('manual, timeout, typing and run cancellation settle once; legacy per-call timeout cannot override mode',async()=>{
   const f=fresh();
   const shape={content:[],details:{question:draft.question,options:[],response:{kind:'selection' as const,selections:['Keep']},cancelled:false}};
   let timerWasPassed=false;
   const manual=await runner(f,'manual','tui').actual({...draft,timeout:1},async(p,_s,c)=>{timerWasPassed=p.timeout!==undefined||!!c?.countdown;return shape;});
   assert.equal(timerWasPassed,false); assert.equal(manual.source,'user');
   const abortable:Parameters<AskHook>[5]=(_p,s)=>new Promise(resolve=>s!.addEventListener('abort',()=>resolve({...shape,details:{...shape.details,cancelled:true,response:null as never}}),{once:true}));
   const timed=await runner(f,'timeout_auto','tui').actual({...draft,question:'Deadline?',recommendation:undefined},abortable);
   assert.equal(timed.reason,'no_recommendation');
   const active=new AbortController();
   const cancelled=await runner(f,'timeout_auto','tui').actual({...draft,question:'Stop?'},async(p,s,c)=>{setTimeout(()=>active.abort(),20);return abortable(p,s,c);},active.signal);
   assert.equal(cancelled.reason,'run_cancelled');
   const typed=await runner(f,'timeout_auto','tui').actual({...draft,question:'Wait while typing?'},async(_p,s,c)=>{c?.onTextEntry?.();await new Promise(r=>setTimeout(r,130));assert.equal(s?.aborted,false);return shape;});
   assert.equal(typed.source,'user');
   f.db.close();
});

test('persistence error never returns falsely deferred',async()=>{
   const f=fresh(); const rt=runner(f,'auto'); const first=await rt.call(draft); f.db.close();
   const result=await rt.call({...draft,reviewId:first.details?.reviewId,necessityReason:'Test storage failure'});
   assert.equal(result.details?.status,'error'); assert.equal(result.details?.pendingId,undefined);
});

test('atomic pending submission plus rule, version conflict, targeted delivery, revision and idempotent acknowledgment',()=>{
   const f=fresh(), d=decision(draft), snap=f.policy.snapshot();
   const row=f.p.create(d,snap,'test','tool'), duplicate=f.p.create(d,snap,'test2','tool2');
   assert.equal(duplicate.id,row.id);
   assert.notEqual(f.p.create(decision({...draft,context:'Different material evidence'}),snap,'test','tool').id,row.id);
   const updated=f.p.update(row.id,1,{blocking:{scope:'partial',affectedTasks:['A'],independentTasks:['B']}},snap);
   assert.equal(updated.version,2);
   const submission={id:row.id,projectId:row.projectId,version:2,source:'user',answer:response,rule:rule('always_ask')};
   assert.throws(()=>f.p.userSubmit([submission,{...submission,id:'wrong'}]),/not found/);
   assert.equal(f.policy.list().length,0);assert.equal(f.p.get(row.id).status,'pending');
   const [resolved]=f.p.userSubmit([submission]);
   assert.equal(resolved.status,'resolved');assert.equal(resolved.version,3);
   const other=new PendingDecisions(f.db,{...f.id,sessionId:'another'});
   assert.deepEqual(other.deliveries(),[]);
   assert.throws(()=>other.acknowledge(row.id,3,'not mine'),/targeted/);
   assert.throws(()=>f.p.acknowledge(row.id,3,'not delivered'),/not yet/);
   assert.equal(f.p.markDelivered(row.id,3),true);assert.equal(f.p.markDelivered(row.id,3),false);
   const a=f.p.acknowledge(row.id,3,'implemented');assert.equal(a.status,'applied');assert.deepEqual(f.p.acknowledge(row.id,3,'again'),a);
   const [revised]=f.p.userSubmit([{...submission,rule:undefined,version:3,source:'user_delegated',answer:null}]);
   assert.equal(revised.version,4);assert.equal(revised.resolution?.source,'user_delegated');assert.equal(revised.resolution?.answer,null);
   assert.throws(()=>f.p.acknowledge(row.id,3,'stale'),/Version conflict/);
   const file=f.db.path;f.db.close();const db=new Store(file);const p=new PendingDecisions(db,f.id);
   assert.equal(p.deliveries()[0]?.version,4);
   assert.throws(()=>new PendingDecisions(db,{...f.id,projectId:'different'}).get(row.id),/not found/);
   const backup=db.backup();const b=new DatabaseSync(backup,{readOnly:true});assert.equal(b.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');b.close();db.close();
   const target=join(f.root,'recovered','decisions.sqlite3');
   const restored=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','scripts/restore-db.mjs',backup,target],{encoding:'utf8'});
   assert.equal(restored.status,0,restored.stderr);
   const reopened=new Store(target);assert.equal(new PendingDecisions(reopened,f.id).deliveries()[0]?.version,4); reopened.close();
   assert.notEqual(spawnSync(process.execPath,['scripts/restore-db.mjs',backup,target]).status,0,'restore must not overwrite another database');
});

test('a user can explicitly transfer an unapplied decision within the same project',()=>{
   const f=fresh(), d=decision(draft), p=f.p, row=p.create(d,f.policy.snapshot(),'test','tc');
   const [resolved]=p.userSubmit([{id:row.id,projectId:row.projectId,version:row.version,source:'user',answer:response}]);
   const next=new PendingDecisions(f.db,{...f.id,sessionId:'replacement'});
   const unrelated=new PendingDecisions(f.db,{...f.id,projectId:'wrong-project',sessionId:'replacement'});
   const transfer={action:'transfer',id:row.id,projectId:row.projectId,version:resolved.version,reason:'The authoring session is no longer active.'};
   assert.throws(()=>unrelated.userSubmit([transfer]),/current project/);
   const [moved]=next.userSubmit([transfer]);
   assert.deepEqual(moved.resolution,JSON.parse(JSON.stringify(resolved.resolution)));
   assert.deepEqual(moved.origin,JSON.parse(JSON.stringify(resolved.origin)));
   assert.deepEqual(p.deliveries(),[]);assert.equal(next.deliveries()[0]?.version,moved.version);
   assert.throws(()=>p.acknowledge(moved.id,moved.version,'old session'),/targeted/);
   next.markDelivered(moved.id,moved.version);
   assert.equal(next.acknowledge(moved.id,moved.version,'done').status,'applied');
   f.db.close();
});

test('an oversized mandatory policy fails closed without dropping constraints',()=>{
   const f=fresh(), r=new Reviews(), d=decision(draft), s=f.policy.snapshot();
   s.markdown=['mandatory constraint'.repeat(6000)];
   const first=r.check(f.id,d,s,defaults);
   assert.ok(first.kind==='review'); assert.match(r.material(first.id,f.id)!,/exceed the safe review budget/);
   const second=r.check(f.id,{...d,necessityReason:'Fixture'},s,defaults,first.id);
   assert.deepEqual(second,{kind:'limit',reason:'policy_exceeds_review_budget'});f.db.close();
});

test('Agent resolutions require current scoped delegation; no automatic human source',()=>{
   const f=fresh(), d=decision(draft), row=f.p.create(d,f.policy.snapshot(),'fixture','tool');
   const opts={answer:response,reason:'Resolved within exact delegate permission.'};
   assert.throws(()=>f.p.agentResolve(row.id,1,opts,()=>f.policy.snapshot(false)),/verified delegate/);
   const authorized=create(f.policy,rule('delegate',row.delegationBinding),true).rule;
   const resolved=f.p.agentResolve(row.id,1,{...opts,ruleId:authorized.id,ruleVersion:authorized.version},()=>f.policy.snapshot(false));
   assert.equal(resolved.resolution?.source,'agent');assert.equal(resolved.resolution?.ruleVersion,1);
   f.db.close();
});

const child=(args:string[])=>new Promise<string>((resolve,reject)=>{
   const p=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','--input-type=module',...args],{stdio:['ignore','pipe','pipe']});
   let data='',err='';p.stdout.on('data',x=>data+=x);p.stderr.on('data',x=>err+=x);
   p.on('error',reject);p.on('exit',x=>x===0?resolve(data.trim()):reject(Error(`Child exit ${x}: ${err}`)));
});
test('multi-process SQLite migrations and concurrent exact decision creation avoid duplicates',async()=>{
   const f=fresh(), file=join(f.root,'multi.db');
   const script=`import {Store} from './src/store.ts'; import {Policy} from './src/policy.ts'; import {PendingDecisions} from './src/pending.ts'; import {decision} from './src/decision.ts';
      const [id,file,draft]=process.argv.slice(1).map(JSON.parse);const db=new Store(file);const p=new PendingDecisions(db,id);const policy=new Policy(db,id);console.log(p.create(decision(draft),policy.snapshot(),'test','parallel').id);db.close();`;
   const ids=await Promise.all(Array.from({length:6},()=>child(['-e',script,...[f.id,file,draft].map(v=>JSON.stringify(v))])));
   assert.equal(new Set(ids).size,1);
   const db=new Store(file);assert.equal(new PendingDecisions(db,f.id).list().length,1);db.close();f.db.close();
});

test('SQLite busy writer waits; killed process does not publish uncommitted writes', async()=>{
   const f=fresh();
   const hold=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',
      `import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE'); db.exec("INSERT INTO audit(at,event) VALUES (1,'uncommitted')"); console.log('locked');setTimeout(()=>process.exit(7),350);`, f.db.path],{stdio:['ignore','pipe','pipe']});
   const end=new Promise<number|null>(resolve=>hold.once('exit',resolve));
   await new Promise<void>((resolve,reject)=>{hold.stdout.once('data',()=>resolve());hold.once('error',reject);hold.once('exit',()=>reject(Error('failed to acquire fixture lock')));});
   f.db.tx(()=>f.db.audit(f.id,'after_busy'));
   assert.equal(await end,7);
   assert.equal(f.db.get<{n:number}>("SELECT count(*) n FROM audit WHERE event='uncommitted'")?.n,0);
   assert.equal(f.db.get<{n:number}>("SELECT count(*) n FROM audit WHERE event='after_busy'")?.n,1);
   f.db.close();
});
