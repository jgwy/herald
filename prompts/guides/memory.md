# Sessions, knowledge base, recall

- **Prompt**: the source, asker, recent conversation, related memories and knowledge pages for this message.
- **Session**: one per chat (or thread). A message more than 30 minutes after the last one starts a new session; replying to the agent continues the old one. Sessions also rotate when long. `/session/notes.md` carries over; `/session/continuity.json` is the recovery index.
- **Knowledge base**: Markdown pages under `/library/<scope>/` (company id, `shared`, `private`), versioned with git; `INDEX.md` is the table of contents. Search and read with `knowledge`; create or update with `remember` (one topic per page). The server limits the scope to what this task has read; Q&A tasks cannot write.
- **Idle distillation**: about 50 minutes after a session's last turn the system runs a knowledge pass in that session and files what is worth keeping.
- **Recall**: one record per task (time, place, asker, request, outcome, links). `recall` searches them within the scopes this task may see; records from other scopes must not be posted here.
- **Raw records**: `lark`, `company_context` (spaces, documents, tasks, message archive), `task_history` (checkpoints and operation receipts).
- Harnesses keep separate native sessions but share files and hand-over records. Before repeating an external operation, check its receipt.
