// Inbound message pipeline barrel.
export {shouldBypassTrivialAck, burstCollect, flushInbound, ambientCollect, type BurstItem} from './admission.ts';
export {receive} from './routing.ts';
