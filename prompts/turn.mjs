import {promptLocale, replyInstruction} from './locale.mjs';
import * as english from './turn.en.mjs';
import * as chinese from './turn.zh.mjs';

export const notesFor = locale => promptLocale(locale) === 'en' ? english : chinese;
export const {GROUND, messageNotes} = notesFor();

// Repeat the current language preference on resumed sessions, including guest requests.
export function turnNote(task) {
 return [notesFor(task.locale).coreTurn(task), task.extensionTurn, replyInstruction(task)].filter(Boolean).join('\n');
}
