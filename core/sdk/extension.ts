// SDK domain: extension definition and extension contract types.
import type {HeraldExtension} from '../extensions.ts';
export type {
 HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext,
 OwnerAction, CliUserOp, FriendOp, UploadTarget, PluginMigration, AuthProvider, ChatCommand, CoreEvent,
 TaskRoleMeta, PluginSchedule,
 AuthProviderContext, ExternalIdentity, AuthorizationResource, InboundContext, InboundResult,
 ConnectorDef, ExtensionMcpServer, ExtensionContext, ExtensionManifest, TaskEvent, TaskStatus,
} from '../extensions.ts';
/** Keep the inferred APIs of named tools and services, while catching misspelled hook names. */
export function defineExtension<T extends HeraldExtension>(extension: T & Record<Exclude<keyof T, keyof HeraldExtension>, never>): T {
 return extension;
}
