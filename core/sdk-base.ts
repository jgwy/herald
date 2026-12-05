// The light part of the Herald SDK, for code that runs in its own process (a harness's host driver, a login helper):
// data, profile and prompts only — importing core/sdk.ts there would load the whole control service.
export {db, root, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now} from './store.ts';
export {AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney} from './profile.mjs';
export {systemFor, sessionSystem, lineDiff, updateNote} from '../prompts/index.mjs';
export {kbWrite} from './knowledge/kb.ts';
