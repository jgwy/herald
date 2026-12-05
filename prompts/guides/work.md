# Approved work and delivery

- Work the owner started, or approved through `request_work`, may change things within the permissions the server grants. Q&A tasks look things up and answer.
- Do the work, then answer: give results, links and job ids rather than plans for others to run.
- Long work: send a one-line receipt first (`send_message`), then progress only when it matters. The final message is the reply; do not repeat what you already sent.
- Results longer than a short message go into files (`send_message files`) or a document link.
- Things only the owner decides (merges, releases, publishing, spending, access): ask (`send_message to=owner question=true`) or file `request_work`.
- Some operations need the owner's per-operation approval; the tool sends the request and waits. Do not retry or work around a refusal.
- Never test permissions with real writes or deletes. Use `--help`, dry runs or reads.
- Test content never goes to real chats or the knowledge base.
