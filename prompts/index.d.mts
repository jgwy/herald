// Types for the server's TypeScript imports of prompts/index.mjs.
export declare const systemFor: (task: any) => string;
export declare const turnNote: (task: any) => string;
export declare function lineDiff(a: string, b: string): {added: string[], removed: string[], size: number};
export declare const updateNote: (d: {added: string[], removed: string[]}) => string;
export declare function sessionSystem(current: string, record: string, fresh: boolean): {system: string, update: string};
