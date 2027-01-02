import assert from 'node:assert/strict';
import test from 'node:test';
import {createChatDrafts, messagePayload} from '../web/lib/chat-drafts.ts';

test('arming a new context sends nothing, can be reversed and survives a failed delivery', () => {
 const store = createChatDrafts();
 const payload = () => messagePayload(store.read('main'), 'private');
 store.update('main', {newSession: true, text: '   '});
 assert.equal(payload(), null);
 store.update('main', {text: '草稿'});
 store.update('main', {newSession: false});
 assert.equal(payload().newSession, false);
 assert.equal(payload().text, '草稿');
 store.update('main', {newSession: true, sending: true});
 assert.equal(payload(), null);
 store.finishSend('main', '发送失败');
 assert.equal(payload().newSession, true);
 assert.equal(payload().text, '草稿');
 store.update('main', {sending: true});
 store.finishSend('main');
 assert.equal(payload(), null);
 assert.equal(store.read('main').newSession, false);
});

test('a late response from one thread leaves the other draft, mode and attachments intact', () => {
 const store = createChatDrafts();
 const image = {name: 'image.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA=='};
 store.update('a', {text: '甲', sending: true});
 store.update('b', {reading: true, mode: 'qa'});
 assert.equal(messagePayload(store.read('b'), 'team'), null);
 store.update('b', {reading: false, images: [image]});
 store.finishSend('a');
 assert.deepEqual(messagePayload(store.read('b'), 'team'), {
  text: '', spaceId: 'team', images: [image], mode: 'qa', newSession: false,
 });
 const freshLogin = createChatDrafts();
 assert.equal(messagePayload(freshLogin.read('b'), 'team'), null);
 store.remove('b');
 assert.equal(messagePayload(store.read('b'), 'team'), null);
});
