// Only a live connector supplies the connection scope. Extensions see the platform identity, never the bot configuration.
import type {ChannelContext} from '../channel.ts';
import {extensions} from '../extension-loader.ts';
import {extensionReady} from '../extension-start.ts';

export function channelHooks(platform: string, configSpace: string, appId: string): Pick<ChannelContext, 'dispatchChannelEvent' | 'submitCardForm'> {
 const source = {platform, configSpace, appId};
 return {
  async dispatchChannelEvent(ev) {
   const event = Object.freeze({...ev, ...source, data: Object.freeze({...ev.data})});
   await Promise.all(extensions.map(async e => {
    if (!extensionReady(e)) return;
    try { await e.channels?.[platform]?.onEvent?.(event); }
    catch { console.error('[channel event]', platform, e.name, '事件处理失败'); }
   }));
  },
  async submitCardForm(extension, submission) {
   const e = extensions.find(e => e.name === extension);
   const listener = e && extensionReady(e) && e.channels?.[platform]?.onSubmit;
   if (!listener) throw new Error('表单处理扩展尚未就绪');
   await listener(Object.freeze({...submission, ...source, values: Object.freeze({...submission.values})}));
  },
 };
}
