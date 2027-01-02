// Execution policy only. Changing models must never change an applicant's permissions.
import type {Role} from '../harness-registry.ts';
import {sourceOf} from '../access/authority.ts';

export function builtinRole(task: any, origin: any): Role {
 if (task.mode === 'distill') return 'light';
 if (sourceOf(origin) === 'overheard') return origin.escalated ? 'work' : 'listen';
 if (origin.background) return 'light';
 if (origin.cli && !origin.test && origin.cliUser !== 'owner') return 'cli';
 return 'work';
}
