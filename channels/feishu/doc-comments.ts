import {t as tr} from '../../core/sdk.ts';
import {hash, type ChannelContext} from '../../core/sdk.ts';

/** Provide a lazy, event-scoped reader. batchQuery includes anchored comments which fileComment.get omits. */
export function documentComments(ctx: ChannelContext, client: any, appId: string, self: () => string) {
 const seen = new Set<string>();
 return async (d: any) => {
  const meta = d.notice_meta || {};
  const user = meta.from_user_id || d.user_id;
  const fileToken = meta.file_token || d.file_token, fileType = meta.file_type || d.file_type;
  const commentId = d.comment_id, replyId = d.reply_id, senderId = user?.open_id;
  if (![fileToken, fileType, commentId, senderId].every(x => typeof x === 'string' && x)) return;
  if (senderId === self() || d.app_id && d.app_id !== appId) return;
  const key = hash(JSON.stringify([appId, fileToken, commentId, replyId || '']));
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > 2048) seen.delete(seen.values().next().value!);
  const read = async () => {
   const r = await client.drive.fileComment.batchQuery({
    path: {file_token: fileToken}, params: {file_type: fileType, user_id_type: 'open_id'}, data: {comment_ids: [commentId]},
   });
   const item = r?.data?.items?.find((x: any) => x.comment_id === commentId);
   const replies = item?.reply_list?.replies;
   const match = (x: any) => x.reply_id === replyId;
   let reply = replyId ? replies?.find(match) : replies?.[0];
   let token = item?.page_token;
   const pages = new Set<string>();
   while (replyId && !reply && token && !pages.has(token)) {
    pages.add(token);
    const next = await client.drive.fileCommentReply.list({
     path: {file_token: fileToken, comment_id: commentId},
     params: {file_type: fileType, page_token: token, page_size: 100, user_id_type: 'open_id'},
    });
    if (next.code !== 0) break;
    reply = next.data?.items?.find(match);
    token = next.data?.has_more && next.data.page_token;
   }
   if (r?.code !== 0 || !reply || reply.user_id && reply.user_id !== senderId) throw new Error(tr('Could not read the document comment.','无法读取这条文档评论'));
   const text = reply.content.elements.map((e: any) => e.text_run?.text || e.docs_link?.url || (e.person ? '@' + e.person.user_id : '')).join('');
   return {text, quote: item.quote};
  };
  let result: ReturnType<typeof read> | undefined;
  await ctx.dispatchChannelEvent({
   type: 'document.comment', eventId: d.event_id || d.uuid || key, senderId, tenantId: d.tenant_key, unionId: user.union_id,
   data: {fileToken, fileType, commentId, replyId, mentioned: !!(d.is_mentioned ?? meta.is_mentioned ?? d.is_mention)},
   read: async () => ({...await (result ??= read())}),
  });
 };
}
