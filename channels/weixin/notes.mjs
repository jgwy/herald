// What WeChat adds to a message's prompt (after the source line).
import {t} from '../../core/sdk.ts';
export const notes=()=>[t('WeChat DMs support plain text only. Use short paragraphs or lists without mentions. Send files and images with the files parameter of send_message. Share links to Feishu documents for longer content. Reply only after the other person has sent a message.','【微信规则】这是微信私聊（经腾讯的智能体接口）：只能发纯文本（会去掉图片语法，Markdown 不一定渲染，用短段落和「- 」列表），不能 @人；文件和图片用 send_message 的 files 发，长内容放飞书文档发链接。只有对方先发过消息才能回复他。')];
