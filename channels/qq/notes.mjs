// What QQ adds to a message's prompt (after the source line): its delivery rules and, in groups, what the group delivers.
import {AGENT, OWNER} from '../../core/sdk.ts';
/** QQ delivery rules (lender: the scene whose Feishu connection QQ borrows). */
const rules=(origin,lender)=>`【QQ 规则】被动回复只在对方消息后${origin.isPrivate?'60':'5'} 分钟内、最多 ${origin.isPrivate?'4':'5'} 条；之后的回复自动改成主动消息（每个群或私聊每天最多 1000 条；对方关了主动消息才会转到${OWNER}的飞书），QQ 没有表情回执：要查资料、看图片或文件、多步操作，或者 20 秒内答不完的，先用 send_message 回一句（如「稍等，我看一下这两张图，1 分钟内给结果」），再做完发结果；一句话能答的直接答。群友显示昵称（拿不到时是匿名编号），不能用 <at> @人，直接称呼昵称。附件直接发最多 5MB，更大的放飞书文档或给链接。飞书工具（lark）用的是 ${lender} 的连接，只在${OWNER}本人的请求或他批准的工作里可用：长内容建飞书文档交付，建好后用 ["drive","permission.public","patch","--params",'{"token":"<token>","type":"docx"}',"--data",'{"external_access":true,"link_share_entity":"anyone_readable"}',"--yes"] 设成互联网上拿到链接即可阅读，再把链接发到 QQ（QQ 用户不在飞书组织里，不公开就打不开）；已有的公司文档不公开，除非他明确要求。其他人的问题用知识库、WebSearch/WebFetch 和自身能力回答，不查 ${lender} 的资料。`;
/** What a QQ group delivers (full: every message, or only @-messages). */
const sees=full=>full?`【本群消息】这个群已开全量消息：没 @ ${AGENT} 的群聊也能收到，最近的记录在上面的聊天上下文里；以这条为准，之前说过「只能收到 @ 消息」的已经过时。群成员列表仍然拿不到，只认得说过话的人。`:`【本群消息】这个群目前只推 @${AGENT} 的消息（群主在群成员里点 ${AGENT} 资料页 → 设置 →「机器人可获取的群聊消息范围」改成「获取群内全部消息」后就能看到全部）。`;
export const notes=(origin,{lender,fullMessages})=>[rules(origin,lender),origin.isPrivate?'':sees(fullMessages)];
