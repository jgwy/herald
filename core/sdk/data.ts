// SDK domain: data, storage, crypto, profile, knowledge writes, and task file helpers.
import {timingSafeEqual} from 'node:crypto';

/** Constant-time comparison of two strings or buffers (false when the lengths differ). For signatures and tokens. */
export function safeEqual(a: string | Buffer, b: string | Buffer) {
 const x = Buffer.from(a);
 const y = Buffer.from(b);
 return x.length === y.length && timingSafeEqual(x, y);
}

export {
 db, root, INSTANCE_TAG, instanceShmDir, listeners, seal, unseal, hash, getSetting, setSetting, getUserMeta, setUserMeta,
 credential, saveCredential, event, now, monthKey, monthStart, getSpace, listSpaces, collabSettings,
} from '../store.ts';
export {
 AGENT, ORG, TAGLINE, resolvedAgentName, OWNER, OWNER_FULL, TZ, TZ_LABEL, MODE, IS_TEAM, ADMINS, HERALD_PORT, HERALD_ETC_DIR,
 profile, profileEnv, localTime, localIso, tzOffset, formatMoney,
} from '../profile.mjs';
export {kbWrite} from '../knowledge/kb.ts';
export {
 workspaceOf, sessionHome, ensureDirIn, readFileIn, writeFileIn, attachmentsFor, openFileIn, taskRoots,
} from '../container/files.ts';
