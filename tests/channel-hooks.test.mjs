// Drive the real connector and the SDK event dispatcher using an in-memory transport. No network or model.
import assert from 'node:assert/strict';
import {after, before, mock, test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import * as lark from '@larksuiteoapi/node-sdk';

const root = mkdtempSync(join(tmpdir(), 'herald-channels-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, mode:'team', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, now, saveCredential, restartConnectors, enqueue, record, defineExtension, supportsCard, parseCardValues, redrawSent, closeCards} = await import('../core/sdk.ts');
const {deliverOutbox} = await import('../core/conversation/connectors.ts');
const {addChannel} = await import('../core/channel.ts');
const {extensions} = await import('../core/extension-loader.ts');
const {default: feishu} = await import('../channels/feishu/channel.ts');
const {cardFor} = await import('../channels/feishu/cards.ts');
const {reactions} = await import('../channels/feishu/reactions.ts');
const space = 'team';
const config = {appId: 'bot', appSecret: 'unused', enabled: true, ownerId: 'owner'};
const origin = {platform: 'feishu', configSpace: space, appId: 'bot', isPrivate: true, chatId: 'chat', senderId: 'reader', senderType: 'user'};
let dispatcher;
const connect = async () => assert.equal(await restartConnectors(space, 'feishu'), true);
const invoke = (event_type, event) => dispatcher.invoke({schema: '2.0', header: {event_type, app_id: 'bot', tenant_key: 'team-id'}, event}, {needCheck: false});
const tap = (id, action, sender = 'reader', chat = 'chat') => invoke('card.action.trigger', {
 operator: {open_id: sender, union_id: 'union'}, context: {open_message_id: id, open_chat_id: chat}, action,
});
function send(messageId, rich, to = origin, opts = {}) {
 const id = enqueue(to, rich.title, {kind: 'notice', rich, ...opts});
 db.prepare("UPDATE outbox SET status='sent', platform_message_id=? WHERE id=?").run(messageId, id);
 const card = cardFor(db.prepare('SELECT * FROM outbox WHERE id=?').get(id), to);
 return {id, elements: card.body.elements};
}
let reads = 0;
const events = [], forms = [], messages = [], patches = [];
let offline = false;
const sent = [];
let failPatch = false, rejectCard = false, retryCard = false;
let waitForPatch;
before(async () => {
 addChannel(feishu);
 mock.method(lark.Client.prototype, 'request', async function (req) {
  assert.match(req.url, /bot\/v3\/info$/);
  this.im.message.create = async ({data}) => {
   sent.push(data);
   if (retryCard) return {code: 99991400};
   if (rejectCard && data.msg_type === 'interactive') return {code: 1234};
   return {code: 0, data: {message_id: 'sent-'+sent.length, chat_id:data.receive_id}};
  };
  this.im.message.get = async () => ({code:0,data:{items:[]}});
  this.im.message.reply = async ({data}) => this.im.message.create({data:{...data,receive_id:'chat'}});
  this.im.message.patch = async req => { patches.push(req); if (waitForPatch) await waitForPatch; return {code: failPatch ? 1234 : 0}; };
  this.drive.fileComment.batchQuery = async args => {
   assert.deepEqual(args.data.comment_ids, ['c']);
   reads++;
   return {code: 0, data: {items: [{comment_id: 'c', quote: 'selected', reply_list: {replies: [
    {reply_id: 'other'}, {reply_id: 'r', user_id: 'reader', content: {elements: [{text_run: {text: 'reply'}}]}},
   ]}}]}};
  };
  return {bot: {open_id: 'self'}};
 });
 mock.method(lark.WSClient.prototype, 'start', async opts => { dispatcher = opts.eventDispatcher; });
 mock.method(lark.WSClient.prototype, 'close', () => {});
 extensions.push(defineExtension({
  name: 'survey', channels: {feishu: {
   onEvent(ev) { events.push(ev); },
   onSubmit(ev) { if (offline) throw Object.assign(new Error('retry'),{statusCode: offline === true ? 503 : offline}); forms.push(ev); },
  }},
  inbound: {before(m) { messages.push(m); if (m.senderId === 'reader') return {drop: true}; }},
 }));
 extensions.push(defineExtension({name: 'other', channels: {feishu: {onSubmit() { forms.push('wrong extension'); }}}}));
 saveCredential(space, 'feishu', config);
 await connect();
});
after(async () => {
 saveCredential(space, 'feishu', {...config, enabled: false});
 await restartConnectors(space, 'feishu');
 mock.restoreAll();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('document notifications are scoped to the live app and lazily resolve the selected text once', async () => {
 const data = {notice_meta: {file_type: 'docx', file_token: 'doc', from_user_id: {open_id: 'reader', union_id: 'union'}},
  is_mentioned: true, comment_id: 'c', reply_id: 'r', token: 'not-for-plugins'};
 const comment = x => invoke('drive.notice.comment_add_v1', x);
 await comment({...data, app_id: 'other'});
 await comment(data);
 await comment(data);
 assert.equal(events.length, 1);
 assert.equal(reads, 0);
 const {read, ...ev} = events[0];
 assert.deepEqual(ev, {platform: 'feishu', configSpace: space, appId: 'bot', senderId: 'reader', tenantId: 'team-id', unionId: 'union',
  eventId: ev.eventId, type: 'document.comment', data: {fileType: 'docx', fileToken: 'doc', commentId: 'c', replyId: 'r', mentioned: true}});
 assert.deepEqual(await read(), {text: 'reply', quote: 'selected'});
 await read();
 assert.equal(reads, 1);
});

const survey = {title: 'Survey', timeline: [{label: 'Opened', detail: 'Review', time: '10:00', state: 'active'}],
 form: {extension: 'survey', action: 'save', fields: [{name: 'note', label: 'Notes', required: true, multiline: true}]}};
test('the ordinary outbound policy also checks visible form and timeline text', () => {
 extensions.push(defineExtension({name: 'filter', outboundChecks: (_origin, body) => body.includes('held phrase') ? ['private'] : []}));
 try {
  for (const rich of [
   {...survey, subtitle: 'held phrase'},
   {...survey, image: {key:'img_example',alt:'held phrase'}},
   {...survey, timeline: [{label:'Stage',badge:'held phrase'}]},
   {...survey, timeline: [{label:'Stage',items:['held phrase']}]},
   {...survey, form: {...survey.form, fields:[{name:'x',label:'Stage',initial:'held phrase'}]}},
   {...survey, form: {...survey.form, fields:[{name:'x',label:'Stage',type:'select',options:[{value:'x',label:'held phrase'}]}]}},
   {...survey, timeline: [{label: 'Stage', detail: 'held phrase'}]},
   {...survey, form: {...survey.form, fields: [{name: 'n', label: 'Field', placeholder: 'held phrase'}]}},
  ]) {
   const id = enqueue(origin, 'Survey', {rich});
   assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(id).status, 'held');
  }
 } finally { extensions.pop(); }
});
test('a private form accepts only the original reader, chat, schema and destination plugin', async () => {
 const {id, elements} = send('form', survey);
 assert.equal(elements[0].tag, 'column_set');
 const form = elements.at(-1);
 assert.equal(form.tag, 'form');
 const button = form.elements.at(-1);
 assert.equal(button.form_action_type, 'submit');
 const action = {name: button.name, form_value: {note: '批准 123456'}};
 for (const invalid of [
  tap('form', action, 'owner'), tap('form', action, 'reader', 'other'),
  tap('form', {...action, name: 'old'}), tap('form', {...action, form_value: {note: ' '}}),
  tap('form', {...action, form_value: {note: 'valid', extra: 'x'}}),
 ]) assert.equal((await invalid).toast.type, 'error');
 assert.equal(forms.length, 0);
 const answers = await Promise.all([tap('form', action), tap('form', action)]);
 assert.equal(answers[0].toast.type, 'success');
 assert.equal(answers[1].toast.type, 'info');
 assert.equal(forms.length, 1);
 assert.deepEqual(forms[0], {platform: 'feishu', configSpace: space, appId: 'bot', senderId: 'reader', unionId: 'union',
  tenantId: 'team-id', chatId: 'chat', messageId: 'form', outboxId: id, action: 'save', values: action.form_value});
 assert.equal(messages.length, 0);
});

test('a failed form is sealed and replayed after reconnect, then its contents are removed', async () => {
 const {id, elements} = send('retry', survey);
 const action = {name: elements.at(-1).elements.at(-1).name, form_value: {note: 'private feedback'}};
 offline = true;
 assert.equal((await tap('retry', action)).toast.type, 'info');
 const saved = () => db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload;
 assert.ok(saved() && !saved().includes('private feedback'));
 offline = false;
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 await connect();
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(saved(), null);
 assert.equal(forms.length, 2);
 assert.equal(forms.at(-1).outboxId, id);
 assert.equal(patches.length, 1);
 await connect();
 assert.equal(forms.length, 2);
});

test('permanent form errors clear the submission and transient errors stop after backoff',async()=>{
 const pending = id => db.prepare('SELECT payload,retry_at FROM feishu_card_taps WHERE outbox=?').get(id);
 const submit = async (messageId,status) => {
  const {id,elements}=send(messageId,survey);
  offline=status;
  const action={name:elements.at(-1).elements.at(-1).name,form_value:{note:'fixture'}};
  const result=await tap(messageId,action);
  assert.equal(result.toast.type,status===403?'error':'info');
  return id;
 };
 try {
  assert.equal(pending(await submit('denied',403)).payload,null);
  const id=await submit('busy',429);
  for(let i=1;i<8 && pending(id).payload;i++){
   assert.ok(pending(id).retry_at >= Date.now()+30000*2**(i-1)-2000);
   db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
   await connect();
   await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(pending(id).payload,null);
 } finally {offline=false;}
});

test('reply buttons deliver server-side text once through inbound and preserve reader identity', async () => {
 const {id} = send('reply', {title: 'Choose', buttons: [{label: 'One', reply: 'first'}]});
 const action = {value: {outbox: id, reply: 0, text: 'forged'}};
 assert.equal((await tap('reply', action)).toast.type, 'success');
 assert.equal((await tap('reply', action)).toast.type, 'info');
 assert.equal(messages.length, 1);
 assert.equal(messages[0].text, 'first');
 assert.equal(messages[0].senderId, 'reader');
});

test('a restart after recording a private reply resumes only an unfinished message', async () => {
 const {id} = send('interrupted', {title: 'Choose', buttons: [{label: 'One', reply: 'resume'}]});
 const messageId = 'cardtap-' + id;
 record(space, config.appId, {
  messageId, chatId: 'chat', senderId: 'reader', senderName: '', senderType: 'user', text: 'resume',
  mentions: ['self'], replyTo: 'interrupted', isPrivate: true, created: now(), source: 'event',
 }, 'self', 'owner');
 const action = {value: {outbox: id, reply: 0}};
 assert.equal((await tap('interrupted', action)).toast.type, 'success');
 assert.equal(messages.at(-1).text, 'resume');
 assert.equal(db.prepare('SELECT handled FROM chat_messages WHERE message_id=?').get(messageId).handled, 'ignored');
});

test('replay never promotes a previous recipient when the bot owner changes', async () => {
 const {id, elements} = send('changed', survey);
 offline = true;
 await tap('changed', {name: elements.at(-1).elements.at(-1).name, form_value: {note: 'test'}});
 offline = false;
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 saveCredential(space, 'feishu', {...config, ownerId: 'reader'});
 await connect();
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload, null);
 assert.equal(forms.length, 2);
 saveCredential(space, 'feishu', config);
 await connect();
});

test('approval callbacks retain owner checks and existing task decisions', async () => {
 const ref = 'deadbeef-1234';
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,'Review','','awaiting_approval','work','{}',?,?)")
  .run(ref, 'private', now(), now());
 const {id, elements} = send('decision', survey, {...origin, senderId: 'owner'}, {kind: 'approval', ref});
 assert.ok(!elements.some(e => e.tag === 'form'));
 const action = {value: {outbox: id, choice: 'yes'}};
 assert.equal((await tap('decision', action)).toast.type, 'error');
 assert.equal((await tap('decision', action, 'owner')).toast.type, 'success');
 assert.equal((await tap('decision', action, 'owner')).toast.type, 'info');
 const task = db.prepare('SELECT status,origin FROM tasks WHERE id=?').get(ref);
 assert.equal(task.status, 'queued');
 assert.equal(JSON.parse(task.origin).ownerApproved, true);
 assert.equal(messages.at(-1).text, '批准 deadbeef');
});

test('reaction removal uses the bot-specific receipt, including a fallback emoji after reconnect', async () => {
 const deleted = [];
 const client = () => ({im: {messageReaction: {
  async create({data}) { return data.reaction_type.emoji_type === 'OnIt' ? {code: 0, data: {reaction_id: 'receipt'}} : {code: 1}; },
  async delete({path}) { deleted.push(path); return {code: 0}; },
 }}});
 assert.equal(await reactions(client).react(config, 'm', 'Fallback'), true);
 assert.equal(await reactions(client).unreact({appId: 'other'}, 'm', 'Fallback'), false);
 assert.equal(await reactions(client).unreact(config, 'm', 'Fallback'), true);
 assert.equal(await reactions(client).unreact(config, 'm', 'Fallback'), false);
 assert.deepEqual(deleted, [{message_id: 'm', reaction_id: 'receipt'}]);
});

const options = [{label:'North',value:'n'}, {label:'South',value:'s'}];
const detail = {
 title:'Plan', subtitle:'This week', image:{key:'img_fixture',alt:'Map',caption:'Route'},
 timeline:[{label:'Route',badge:'Draft',items:['Lakes','Hills']}],
 form:{extension:'survey',action:'plan', fields:[
  {type:'select',name:'zone',label:'Zone',required:true,options,initial:'s'},
  {type:'multiSelect',name:'visits',label:'Visits',required:true,options,initial:['s','n']},
  {type:'checkbox',name:'confirm',label:'Confirm',required:true,initial:false},
  {type:'checkbox',name:'rain',label:'Rain'},
  {name:'note',label:'Notes',initial:'Route 1'},
 ]},
};
const row = id => db.prepare('SELECT * FROM outbox WHERE id=?').get(id);

test('delivery → native components → typed responses with one validated submission',async()=>{
 assert.ok(supportsCard('feishu','image','timeline','text','select','multiSelect','checkbox'));
 assert.equal(supportsCard('missing','image'),false);
 const id=enqueue(origin,'Plan: reply with a route.',{kind:'notice',rich:detail});
 const messageId=await feishu.deliver(config,origin,row(id),[],[]);
 db.prepare("UPDATE outbox SET status='sent',platform_message_id=? WHERE id=?").run(messageId,id);
 const packet=sent.at(-1);
 assert.equal(packet.msg_type,'interactive');
 const {header,body}=JSON.parse(packet.content);
 assert.equal(header.subtitle.content,'This week');
 assert.equal(body.elements[0].img_key,'img_fixture');
 assert.match(packet.content,/Lakes/);
 assert.match(packet.content,/Draft/);
 const fields=body.elements.at(-1).elements;
 assert.equal(fields.find(f=>f.tag==='select_static').initial_option,'s');
 assert.deepEqual(fields.find(f=>f.tag==='multi_select_static').selected_values,['s','n']);
 assert.equal(fields.find(f=>f.tag==='checker').checked,false);
 assert.equal(fields.find(f=>f.tag==='input').default_value,'Route 1');
 const valid={zone:'n',visits:['s','n'],confirm:true,note:'Hello'};
 const submit=form_value=>tap(messageId,{name:fields.at(-1).name,form_value});
 const before=forms.length;
 for(const malformed of [{zone:'x'},{zone:['s']},{visits:'s'},{visits:[]},{visits:['n','n']},{visits:['x']},
  {confirm:'true'},{confirm:false},{rain:null},{hidden:true},{note:{}}]){
  assert.equal((await submit({...valid,...malformed})).toast.type,'error');
 }
 assert.equal(forms.length,before);
 assert.equal((await submit(valid)).toast.type,'success');
 assert.equal((await submit(valid)).toast.type,'info');
 assert.equal(forms.length,before+1);
 assert.deepEqual(forms.at(-1).values,{zone:'n',note:'Hello'});
 assert.deepEqual(forms.at(-1).selections,{visits:['s','n']});
 assert.deepEqual(forms.at(-1).checks,{confirm:true,rain:false});
 assert.throws(()=>forms.at(-1).selections.visits.push('x'));
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload,null);
});

test('broker → private buttons → outbox delivery isolates tasks and ignores arbitrary closure text',async t=>{
 const {messagesRoutes}=await import('../core/broker/routes/messages.ts');
 const {hash}=await import('../core/sdk.ts');
 const app=Fastify();
 t.after(()=>app.close());
 messagesRoutes(app);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,'Team',now());
 const post = async (taskId,token,title,extraCard={}) => {
  const response = await app.inject({method:'POST',url:'/send',headers:{authorization:'Bearer '+token},
   payload:{text:'Pick a time',card:{title,supersedeKey:'meeting',closed:'invalid',buttons:[{label:'Later'}],...extraCard}}});
  assert.equal(response.statusCode,200,response.body);
  const {id}=response.json();
  assert.equal(row(id).task_id,taskId);
  await deliverOutbox();
  assert.equal(row(id).status,'sent');
  return id;
 };
 const submit = (taskId,platform='feishu') => {
  const token=randomBytes(32).toString('hex');
  const dest={...origin,platform,senderId:'owner',isOwner:true};
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
    VALUES(?,?,'Plan','Choose a time','running','work',?,?,?)`).run(taskId,space,JSON.stringify(dest),now(),now());
  db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),taskId,space,Date.now()+60000);
  return (title,extraCard)=>post(taskId,token,title,extraCard);
 };
 const sendA=submit('meeting-a');
 const a=await sendA('First',{buttonLayout:'column'});
 const b=await submit('meeting-b')('Other',{buttonLayout:'grid'});
 const next=await sendA('Latest');
 assert.equal(row(a).superseded_by,next);
 assert.equal(row(b).superseded_by,null);
 assert.equal(JSON.parse(row(a).rich).buttonLayout,'column');
 assert.equal(JSON.parse(row(b).rich).buttonLayout,undefined);
 assert.equal(JSON.parse(row(next).rich).closed,undefined);
 assert.deepEqual(JSON.parse(row(next).rich).buttons,[{label:'Later',reply:'Later'}]);
 // Channels declaring buttons without buttonLayout keep their card when send_message passes buttonLayout.
 addChannel({id:'buttons-only',cards:['text','buttons'],deliver:async(_c,_o,_row,_f,_r,confirm)=>{confirm?.();return 'bo-1';}});
 saveCredential(space,'buttons-only',config);
 try {
  const bo=await submit('meeting-bo','buttons-only')('Basic',{buttonLayout:'column',buttons:[{label:'One'},{label:'Two'}]});
  assert.ok(row(bo).rich,'card must not drop on channel lacking buttonLayout');
  assert.equal(JSON.parse(row(bo).rich).buttonLayout,undefined);
 } finally {
  db.prepare("DELETE FROM credentials WHERE space_id=? AND kind='buttons-only'").run(space);
 }
});

test('only a delivered interactive card replaces controls, scoped to its issuer, bot and private recipient',async()=>{
 assert.ok(supportsCard('feishu','supersede'));
 const rich = {title:'Plan',supersedeKey:'plan',buttons:[{label:'Read',reply:'Read'}]};
 const queue = (to=origin,opts={})=>enqueue(to,'Review the plan',{kind:'notice',cardIssuer:'review',rich,...opts});
 const first = queue();
 const other = queue(origin,{cardIssuer:'other'});
 const scheduled = queue(origin,{notBefore:'2099-01-01T00:00:00Z'});
 await deliverOutbox();
 assert.equal(row(first).status,'sent');
 assert.equal(await redrawSent(first,{...rich,buttons:[{label:'Read',reply:'Different'}]},'Plan'),false);
 assert.equal(JSON.parse(row(first).rich).buttons[0].reply,'Read');
 const click = id=>tap(row(id).platform_message_id,{value:{outbox:id,reply:0}});
 const held = queue(origin,{hold:['policy']});
 assert.equal(row(held).status,'held');
 const fallback = queue();
 rejectCard = true;
 try { await deliverOutbox(); } finally { rejectCard = false; }
 assert.equal(row(fallback).status,'sent');
 assert.equal(row(fallback).rich,null);
 assert.equal((await click(fallback)).toast.type,'error');
 const delayed = queue();
 retryCard = true;
 try { await deliverOutbox(); } finally { retryCard = false; }
 assert.equal(row(delayed).status,'pending');
 assert.equal(row(first).superseded_by,null);
 const ownerDm = queue({platform:'feishu',configSpace:space,appId:config.appId,isPrivate:true,ownerDM:true,openId:config.ownerId});
 const ownerChat = queue({...origin,senderId:config.ownerId,chatId:'owner-chat'});
 await deliverOutbox();
 assert.equal(row(ownerDm).superseded_by,ownerChat);
 assert.equal(row(first).superseded_by,null);
 const unrelated = Array.from({length:14},(_,i)=>queue({...origin,chatId:'elsewhere-'+i}));
 await deliverOutbox();
 await deliverOutbox();
 const newer = queue(origin,{notBefore:'2099-01-01T00:00:00Z'});
 db.prepare('UPDATE outbox SET not_before=? WHERE id=?').run(now(),newer);
 const before = messages.length;
 const patchCount = patches.length;
 failPatch = true;
 try {
  await deliverOutbox();
  await new Promise(resolve=>setImmediate(resolve));
 } finally { failPatch = false; }
 assert.equal(patches.length,patchCount+1);
 assert.equal(row(first).superseded_by,newer);
 assert.equal(JSON.parse(row(first).rich).buttons,undefined);
 assert.equal(await redrawSent(first,rich,'Plan'),false);
 for (const id of [other,newer,...unrelated]) assert.equal(row(id).superseded_by,null);
 for (const [locale,label] of [['en','Use the latest card.'],['zh-CN','请使用最新卡片。']]) {
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('language:'+space,JSON.stringify(locale));
  const stale = await click(first);
  assert.equal(stale.toast.content,label);
  assert.equal(stale.card.data.header.template,'grey');
 }
 db.prepare('DELETE FROM settings WHERE key=?').run('language:'+space);
 assert.equal(messages.length,before);
 assert.equal((await click(newer)).toast.type,'success');
 assert.equal(messages.length,before+1);
 // Recalling a replacement cannot revive an earlier timer or retry.
 db.prepare("UPDATE outbox SET status='recalled' WHERE id=?").run(newer);
 db.prepare('UPDATE outbox SET not_before=NULL,retry_at=NULL WHERE id IN (?,?)').run(scheduled,delayed);
 await deliverOutbox();
 for (const id of [delayed,scheduled]) {
  assert.equal(row(id).status,'silent');
  assert.equal(row(id).superseded_by,newer);
 }
 const late = queue(origin,{notBefore:now()});
 const early = queue(origin,{notBefore:'2020-01-01T00:00:00.000Z'});
 await deliverOutbox();
 assert.equal(row(late).superseded_by,early);
 assert.equal(row(late).status,'silent');
 assert.equal(row(early).status,'sent');
});

test('replacement wins a pending redraw, and stale forms cannot submit or replay after reconnect',async()=>{
 const rich = {...survey,supersedeKey:'feedback'};
 const queue = (card=rich)=>enqueue(origin,'Feedback',{kind:'message',rich:card});
 const first = queue();
 const other = queue({...rich,form:{...rich.form,extension:'other'}});
 await deliverOutbox();
 const messageId = row(first).platform_message_id;
 const submit = cardFor(row(first),origin).body.elements.at(-1).elements.at(-1).name;
 const action = {name:submit,form_value:{note:'private'}};
 const before = forms.length;
 offline = true;
 try { assert.equal((await tap(messageId,action)).toast.type,'info'); } finally { offline = false; }
 const gate = Promise.withResolvers();
 waitForPatch = gate.promise;
 const edit = redrawSent(first,{...rich,title:'Earlier'},'Earlier');
 const replacement = queue();
 try {
  await deliverOutbox();
  assert.equal(row(first).superseded_by,replacement);
  assert.equal(row(other).superseded_by,null);
  assert.equal((await tap(messageId,action)).toast.type,'info');
 } finally {
  waitForPatch = null;
  gate.resolve();
 }
 assert.equal(await edit,false);
 assert.equal(JSON.parse(row(first).rich).form,undefined);
 assert.equal(JSON.parse(patches.at(-1).data.content).header.template,'grey');
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(first);
 await connect();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(first).payload,null);
 assert.equal(forms.length,before);
 const latest = cardFor(row(replacement),origin).body.elements.at(-1).elements.at(-1).name;
 assert.equal((await tap(row(replacement).platform_message_id,{...action,name:latest})).toast.type,'success');
 assert.equal(forms.length,before+1);
});

test('explicit closure uses exact private delivery receipts and invalidates cached actions before editing',async()=>{
 assert.ok(supportsCard('feishu','close'));
 const rich={title:'Choose',buttons:[{label:'Yes',reply:'Yes'}]};
 const sendTo=(to=origin,opts={})=>enqueue(to,'Choose',{kind:'notice',rich,cardIssuer:'survey',...opts});
 const first=sendTo(), second=sendTo(), unrelated=sendTo(origin,{cardIssuer:'other'});
 const foreign=sendTo({...origin,chatId:'foreign'});
 const held=sendTo(origin,{hold:['policy']});
 const later=sendTo(origin,{notBefore:'2099-01-01T00:00:00Z'});
 await deliverOutbox();
 const fallback=sendTo();
 rejectCard=true;
 try{await deliverOutbox();}finally{rejectCard=false;}
 const target={origin,issuer:'survey',state:'expired',outboxIds:[second,first,first,held,later,foreign,unrelated,fallback]};
 await assert.rejects(closeCards({...target,state:'custom'}),{statusCode:400});
 assert.deepEqual((await closeCards({...target,spaceId:'elsewhere'})).closedIds,[]);
 const count=messages.length;
 const gate=Promise.withResolvers();
 waitForPatch=gate.promise;
 const pending=closeCards(target);
 try{
  for(const id of [first,second]) {
   assert.equal(row(id).card_closed,'expired');
   assert.equal(JSON.parse(row(id).rich).buttons,undefined);
   const stale=await tap(row(id).platform_message_id,{value:{outbox:id,reply:0}});
   assert.equal(stale.card.data.header.template,'grey');
   assert.match(stale.toast.content,/expired|过期/);
  }
  for(const id of [held,later,foreign,unrelated,fallback]) assert.equal(row(id).card_closed,null);
  assert.equal(messages.length,count);
 }finally{waitForPatch=null;gate.resolve();}
 assert.deepEqual(await pending,{closedIds:[first,second],patched:2,patchFailed:0});
 assert.deepEqual((await closeCards(target)).closedIds,[]);
 assert.equal(await redrawSent(first,rich,'Choose'),false);
});

test('failed redraw and queued form replay cannot revive closed cards or decide approvals',async()=>{
 const id=enqueue(origin,'Feedback',{kind:'message',rich:survey});
 const ref='protected-decision';
 const protectedId=enqueue(origin,'Approve',{kind:'approval',ref,rich:survey});
 await deliverOutbox();
 const mid=row(id).platform_message_id;
 const name=cardFor(row(id),origin).body.elements.at(-1).elements.at(-1).name;
 const input={name,form_value:{note:'test'}};
 const before=forms.length;
 offline=true;
 try{await tap(mid,input);}finally{offline=false;}
 assert.ok(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id)?.payload);
 failPatch=true;
 try{
  const result=await closeCards({origin,issuer:'survey',outboxIds:[id,protectedId],state:'cancelled'});
  assert.deepEqual(result,{closedIds:[id],patched:0,patchFailed:1});
 }finally{failPatch=false;}
 assert.equal(row(protectedId).card_closed,null);
 assert.equal(row(protectedId).ref,ref);
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 await connect();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(forms.length,before);
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload,null);
 assert.match((await tap(mid,input)).toast.content,/cancelled|取消/);
});

test('unsupported components, invalid defaults, oversized cards and explicit refusals use the supplied body',async()=>{
 addChannel({id:'basic',cards:['text','buttons']});
 const plain='A complete alternative';
 const basic={...origin,platform:'basic'};
 assert.equal(supportsCard('basic','text','checkbox'),false);
 const fallback=row(enqueue(basic,plain,{rich:{title:'Test',form:detail.form}}));
 assert.equal(fallback.body,plain);
 assert.equal(fallback.rich,null);
 const select=detail.form.fields[0];
 for(const fields of [[select,select],[{...select,name:'__proto__'}],[{...select,initial:'bad'}],
   [{...select,options:[options[0],options[0]]}],[{...select,type:'unknown'}]]){
  const form={...detail.form,fields};
  assert.equal(parseCardValues(form,{}),null);
  assert.equal(row(enqueue(origin,plain,{rich:{title:'Bad form',form}})).rich,null);
 }
 extensions.push(defineExtension({name:'rewrite',outbound:text=>text.replace('survey','other')}));
 try {
  assert.equal(row(enqueue(origin,plain,{rich:detail})).rich,null);
 } finally { extensions.pop(); }
 const buttons=[{label:'A',reply:'A'},{label:'B',reply:'B'}];
 const layout=row(enqueue(origin,plain,{rich:{title:'Actions',buttons,buttonLayout:'column'}}));
 assert.equal(cardFor(layout,origin).body.elements.length,2);
 assert.equal(cardFor(layout,origin).body.elements[0].tag,'button');
 assert.equal(cardFor(layout,origin).body.elements[0].width,'fill');
 // Single button stays compact (1 auto column_set) unless column is explicitly requested.
 const single=row(enqueue(origin,plain,{rich:{title:'One',links:[{label:'查看',url:'https://example.com'}]}}));
 assert.equal(cardFor(single,origin).body.elements.length,1);
 assert.equal(cardFor(single,origin).body.elements[0].tag,'column_set');
 // Auto layout: short 2-button approval and short 3-button row (width <= 6) stay horizontal; longer labels stack vertically.
 const shortPair=row(enqueue(origin,plain,{rich:{title:'Short',buttons:[{label:'批准',reply:'批准'},{label:'拒绝',reply:'拒绝'}]}}));
 assert.equal(cardFor(shortPair,origin).body.elements.length,1);
 assert.equal(cardFor(shortPair,origin).body.elements[0].tag,'column_set');
 const shortThree=row(enqueue(origin,plain,{rich:{title:'Short3',buttons:[{label:'已确认',reply:'已确认'},{label:'先暂缓',reply:'先暂缓'},{label:'稍后再',reply:'稍后再'}]}}));
 const shortThreeEls=cardFor(shortThree,origin).body.elements;
 assert.equal(shortThreeEls.length,1);
 assert.equal(shortThreeEls[0].tag,'column_set');
 const longThree=row(enqueue(origin,plain,{rich:{title:'Long3',buttons:[{label:'继续推进',reply:'1'},{label:'保留现状',reply:'2'},{label:'延迟处理',reply:'3'}]}}));
 const longThreeEls=cardFor(longThree,origin).body.elements;
 assert.equal(longThreeEls.length,3);
 assert.deepEqual(longThreeEls.map(e=>[e.tag,e.width]),[['button','fill'],['button','fill'],['button','fill']]);
 const longPair=row(enqueue(origin,plain,{rich:{title:'Long',buttons:[{label:'方案A：继续主线推进',reply:'方案A'},{label:'方案B：先灰度观察',reply:'方案B'}]}}));
 assert.equal(cardFor(longPair,origin).body.elements.length,2);
 assert.equal(cardFor(longPair,origin).body.elements[0].width,'fill');
 const forcedRow=row(enqueue(origin,plain,{rich:{title:'Forced',buttons:[{label:'方案A：继续主线推进',reply:'方案A'},{label:'方案B：先灰度观察',reply:'方案B'}],buttonLayout:'row'}}));
 assert.equal(cardFor(forcedRow,origin).body.elements.length,1);
 const many=row(enqueue(origin,plain,{rich:{...detail,lines:['x'.repeat(30000)]}}));
 assert.equal(cardFor(many,origin),null);
 assert.equal(cardFor(layout,{...origin,isPrivate:false}),null);
 const before=sent.length;
 rejectCard=true;
 try { await feishu.deliver(config,origin,layout,[],[]); } finally { rejectCard=false; }
 assert.deepEqual(sent.slice(before).map(r=>r.msg_type),['interactive','post']);
 assert.ok(sent.at(-1).content.includes(plain));
});

test('a rejected redraw cannot replace the saved schema, and successful updates invalidate old submissions',async()=>{
 const {id,elements}=send('redraw',survey);
 const original=row(id).rich;
 const previous=elements.at(-1).elements.at(-1).name;
 const before=patches.length;
 extensions.push(defineExtension({name:'filter',outboundChecks:(_origin,text)=>text.includes('held phrase')?['held']:[]}));
 try {
  assert.equal(await redrawSent(id,{...detail,subtitle:'held phrase'},'Plan'),false);
  assert.equal(patches.length,before);
 } finally { extensions.pop(); }
 failPatch=true;
 try { assert.equal(await redrawSent(id,detail,'Plan'),false); } finally { failPatch=false; }
 assert.equal(row(id).rich,original);
 assert.equal(await redrawSent(id,detail,'Plan'),true);
 assert.equal(JSON.parse(row(id).rich).subtitle,detail.subtitle);
 assert.equal((await tap('redraw',{name:previous,form_value:{note:'stale'}})).toast.type,'error');
});

test('replay and redraw stop when the channel subject has a new member identity',async()=>{
 const {actorForUserId,bindChannelMember,unbindChannelMember}=await import('../core/sdk.ts');
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,'Team',now());
 for(const user of ['first','second']){
  db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,'member',?,?)").run(user,user,now(),now());
  db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)").run(space,user,now());
 }
 const owner=actorForUserId('owner');
 bindChannelMember(owner,origin,'first');
 const before=forms.length;
 const {id,elements}=send('account',survey,{...origin,teamUserId:'first',teamAdmission:'delegated'});
 offline=true;
 const action={name:elements.at(-1).elements.at(-1).name,form_value:{note:'draft'}};
 assert.equal((await tap('account',action)).toast.type,'info');
 offline=false;
 unbindChannelMember(owner,origin,'first');
 bindChannelMember(owner,origin,'second');
 assert.equal(await redrawSent(id,survey,'updated'),false);
 assert.equal((await tap('account',action)).toast.type,'error');
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 await connect();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(forms.length,before);
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload,null);
});

test('remote image references use a link without downloading data or losing card text',()=>{
 for(const url of ['javascript:alert(1)','https://user:pass@example.org/','file:///tmp/file']){
  const id=enqueue({...origin,isPrivate:false},'Report',{kind:'message',rich:{title:'Report',groupCard:true,links:[{label:'Open',url}]}});
  assert.equal(db.prepare('SELECT rich FROM outbox WHERE id=?').get(id).rich,null);
 }
 const item={title:'Report',tag:'Weekly',subtitle:'Live',image:{url:'https://example.org/chart',alt:'Chart'}};
 const {elements}=send('linked-chart',item);
 assert.ok(JSON.stringify(elements).includes('https://example.org/chart'));
 assert.ok(!elements.some(element=>element.tag==='img'));
 for (const url of ['file:///tmp/chart','http://example.org/','https://user:pass@example.org/']) {
  const id=enqueue(origin,'Report',{rich:{...item,image:{url,alt:'Chart'}}});
  assert.equal(db.prepare('SELECT rich FROM outbox WHERE id=?').get(id).rich,null);
 }
});
