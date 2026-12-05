// BACKGROUND TASK PROMPTS — rounds the system starts itself, not anyone's message: knowledge distillation after an idle
// conversation, the nightly library upkeep, and the summary a harness writes of its own idle session.
// Herald's neutral default text.
import {OWNER,profile} from '../core/profile.mjs';

/** Summary format for idle compaction (the harness's own /compact). */
export const compactInstructions=`Summarise the session in ${profile.language}, keeping: 1) who asked for what and why; 2) key facts and conclusions (keep links, ids, chat names, times); 3) external operations done and where their results are; 4) open items, who is being waited on, next steps; 5) preferences and corrections the owner gave. Drop raw tool output and repetition.`;
const MAIN=(profile.scenes||[]).find(s=>s?.main)?.id||'';
/** After a conversation goes idle: file what is worth keeping into the knowledge library. */
export const distillPrompt=`【Knowledge pass】The system started this round after the conversation went idle; it is nobody's message. Send no messages and make no external changes.
Review this session (including /session/notes.md) and file what will be useful later into the knowledge base:
- people and roles, project facts, goals, timelines and decisions with their reasons, agreements and preferences, procedures and fixes, where important documents and chats are, reusable methods and results.
- Search first with knowledge: update an existing page (merge, date the change, correct what was overturned) or create one. One topic per page; always pass path (people/<name>.md, projects/<name>.md, howto/…, decisions/…, refs/…) and a one-sentence summary.
- Do not file small talk, one-off answers, credentials, or what a page already says. Scope: company knowledge goes to that company (scope=<company id>${MAIN?`; the main company is ${MAIN}`:''}); only ${OWNER}'s personal matters go to private. The server refuses scopes this task may not write; pick an allowed one.
- Nothing worth keeping: write nothing.
- Be brief: look everything up in one step, then write in one or two steps; at most 3 steps in all.
Reply NO_REPLY when done.`;
/** Nightly, per library scope that changed: merge duplicates, fix places, drop what is out of date. */
export const librarianPrompt=scope=>`【Library upkeep: ${scope}】The system started this maintenance round; it is nobody's message. Send no messages and make no external changes.
Go through /library/${scope}/ (INDEX.md lists the pages; read them with bash) and fix them directly:
1. Duplicates: merge pages on the same topic into the most complete one (remember with body), delete the others (remember delete=true).
2. Places: pages belong in people/, projects/, orgs/, howto/, decisions/ or refs/, named after their topic; move misplaced ones (remember move).
3. Outdated or contradictory content: correct it; remove temporary states that no longer hold; when unsure, keep it with its date.
Do not add unrelated pages or delete information that is still useful. Reply NO_REPLY when done.`;
