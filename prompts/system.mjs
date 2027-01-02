import {promptLocale, replyInstruction} from './locale.mjs';
import {systemFor as english} from './system.en.mjs';
import {systemFor as chinese} from './system.zh.mjs';

export function systemFor(task) {
 const render = promptLocale(task.locale) === 'en' ? english : chinese;
 const rules = render(task);
 const initial = replyInstruction(task);
 if (!initial) return rules;
 // Resumed harnesses can keep the first system prompt for the life of the conversation.
 const override = promptLocale(task.locale) === 'en'
  ? 'On later turns follow the reply preference in the current turn note.'
  : '后续每轮以本轮提示中的回复语言偏好为准。';
 return rules + '\n\n' + initial + ' ' + override;
}
