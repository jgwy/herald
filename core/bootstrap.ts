// The base distribution needs no operator-installed services to start.
import {initEventSubscribers} from './events/subscribers.ts';

export function initDistribution(){
 initEventSubscribers();
}
