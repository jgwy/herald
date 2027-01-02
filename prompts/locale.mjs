// Worker-safe. Locale fields only select fixed strings. The deployment owns the fallback language.
import {profile} from '../core/profile.mjs';

const supported = value => value === 'en' || value === 'zh-CN' || value === 'zh-HK' || value === 'zh-TW';
export const promptLocale = locale => supported(locale) ? locale
 : supported(profile.defaultLocale) ? profile.defaultLocale : 'en';

export function replyInstruction(task) {
 if (task.mode === 'distill') return '';
 const ui = promptLocale(task.locale);
 const en = ui === 'en';
 const choice = supported(task.replyLocale) ? task.replyLocale : profile.replyLocale;
 if (supported(choice)) {
  if (choice === 'zh-HK') {
   return en
    ? '【Reply language】The user chose Traditional Chinese (Hong Kong, zh-HK). Write replies and progress updates in standard Hong Kong written Traditional Chinese using Hong Kong terminology (e.g. 軟件、網絡、用戶、項目、數據、伺服器、檔案、設定), even when the incoming message is in another language.'
    : '【回覆語言】用戶已指定使用繁體中文（香港）。答覆及進度訊息均須使用香港標準繁體中文書面語與港式用語（如軟件、網絡、用戶、項目、數據、伺服器、檔案、設定），即使收到的訊息使用其他語言。';
  }
  if (choice === 'zh-TW') {
   return en
    ? '【Reply language】The user chose Traditional Chinese (Taiwan, zh-TW). Write replies and progress updates in standard Taiwan Traditional Chinese using Taiwan terminology (e.g. 軟體、網路、使用者、專案、資料、伺服器、檔案、設定), even when the incoming message is in another language.'
    : '【回覆語言】使用者已指定使用正體中文（台灣）。回覆與進度訊息均須使用台灣正體中文與台灣慣用語（如軟體、網路、使用者、專案、資料、伺服器、檔案、設定），即使收到的訊息使用其他語言。';
  }
  const english = choice === 'en';
  if (en) {
   return `【Reply language】The user chose ${english ? 'English' : 'Simplified Chinese'}. Use it for replies and progress updates, even when the incoming message is in another language.`;
  }
  if (ui === 'zh-HK') {
   return `【回覆語言】用戶已指定使用${english ? '英語' : '簡體中文'}。答覆及進度訊息均使用該語言，即使收到的訊息使用其他語言。`;
  }
  if (ui === 'zh-TW') {
   return `【回覆語言】使用者已指定使用${english ? '英文' : '簡體中文'}。回覆與進度訊息均使用該語言，即使收到的訊息使用其他語言。`;
  }
  return `【回复语言】用户已指定使用${english ? '英语' : '简体中文'}。答复和进度消息均使用该语言，即使收到的消息使用其他语言。`;
 }
 const language = profile.language;
 if (en) {
  return `【Reply language】Match the sender’s own language in the current request. Ignore the language of quoted material, code and interface labels. When unclear, use ${language}.`;
 }
 if (ui === 'zh-HK') {
  return `【回覆語言】根據對方本條請求所用的語言答覆，忽略引用、程式碼和介面的語言。無法判斷時使用${language}。`;
 }
 if (ui === 'zh-TW') {
  return `【回覆語言】根據對方本則請求所用的語言回覆，忽略引用、程式碼和介面的語言。無法判斷時使用${language}。`;
 }
 return `【回复语言】根据对方本条请求所用的语言答复，忽略引用、代码和界面的语言。无法判断时使用${language}。`;
}
