// Schema validation helper for routes, extensions, and tools.
import {z} from 'zod';

export {z};

/** Parses `input` against `schema`, throwing a concise HTTP 400 error on validation failure. */
export function parseBody<T>(schema: z.ZodType<T>, input: unknown): T {
 const res = schema.safeParse(input);
 if (res.success) return res.data;
 const message = res.error.issues
  .map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
  .join('；');
 throw Object.assign(new Error(message || '请求参数无效'), {statusCode: 400});
}
