// Group-chat collaboration: what Herald hears in chats and what it says back.
// - Inbound: registerChat / record (store a chat message and decide whether it is addressed to Herald, for the owner,
//   or overheard), chatContext (recent history for the model), sessionBase / sessionKeyFor (which session a chat maps to).
// - Outbound: enqueue (every message Herald sends; runs the outbound leak check), outboundProblems, stripMarker,
//   alreadySent (suppress a final answer that repeats what send_message already said), ownerDestination.
// - Owner side: ownerCommand (/状态, /成员办事, /新会话, /批准 …), decide (approve or reject a task), trivialKind
//   (greetings and acks that get a reaction instead of a run), tokenStats / usageReport, inbox, collabState.
export * from './chats.ts';
export * from './outbound.ts';
export * from './sent-checks.ts';
export * from './owner-commands.ts';
export * from './chat-state.ts';
