import {defineExtension, defineService, readableSpaces, requireRole, teamTasks, webChat, type Actor} from '@herald/sdk';

function summary(actor: Actor) {
 return {spaces: readableSpaces(actor).length};
}

export default defineExtension({
 name: 'team-portal',
 services: {summary: defineService('1.0.0', {summary})},
 stateForActor: summary,
 routes(app) {
  app.get('/api/team-portal/summary', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
   return summary(actor);
  });
  // Resolve the actor from this request. Never cache a member's view across requests.
  app.get('/api/team-portal/workspace', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {threads, sharedSpaces} = webChat.listThreads(actor);
   return {
    sharedSpaces,
    conversations: threads.filter(t => t.shared).map(t => ({id:t.id, title:t.title, spaceId:t.spaceId})),
    active: teamTasks.list(actor, {filter:'active'}).tasks,
   };
  });
 },
});
