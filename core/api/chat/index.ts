// Web Chat API barrel: dual main entry alongside owner DM plus scoped side threads.
import type {FastifyInstance} from 'fastify';
import {registerStreamRoutes} from './stream.ts';
import {registerThreadRoutes} from './threads.ts';
import {registerMessageRoutes} from './messages.ts';
import {registerUploadRoutes} from './uploads.ts';

export {stripSilentMarkers} from './threads.ts';

export function chatRoutes(app: FastifyInstance) {
 registerStreamRoutes(app);
 registerThreadRoutes(app);
 registerMessageRoutes(app);
 registerUploadRoutes(app);
}
