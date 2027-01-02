import type {CardForm, CardSubmission} from '../channel.ts';

const text = (v: unknown, limit = 1000): v is string => typeof v === 'string' && v.length <= limit;
const label = (v: unknown) => text(v) && !!v.trim();
const validChoices = (list: unknown, allowed: Set<string>): list is string[] =>
 Array.isArray(list) && list.length <= allowed.size && list.every(item => allowed.has(item)) && new Set(list).size === list.length;

/** Validate the stored schema as well as submitted data. Reject ambiguous mappings before delivery. */
export function validCardForm(form: CardForm) {
 if (!label(form?.extension) || !label(form.action) || !Array.isArray(form.fields)
  || !form.fields.length || form.fields.length > 32 || (form.submit !== undefined && !label(form.submit))) return false;
 const names = new Set<string>();
 for (const field of form.fields) {
  if (!label(field?.name) || !label(field.label) || names.has(field.name)
   || Object.hasOwn(Object.prototype,field.name) || (field.required !== undefined && typeof field.required !== 'boolean')) return false;
  names.add(field.name);
  if ('placeholder' in field && field.placeholder !== undefined && !text(field.placeholder)) return false;
  if (field.type === 'select' || field.type === 'multiSelect') {
   if (!Array.isArray(field.options) || !field.options.length || field.options.length > 100) return false;
   const allowed = new Set<string>();
   for (const option of field.options) {
    if (!label(option?.value) || !label(option.label) || allowed.has(option.value)) return false;
    allowed.add(option.value);
   }
   if (field.initial !== undefined && (field.type === 'select' ? !allowed.has(field.initial) : !validChoices(field.initial, allowed))) return false;
  } else if (field.type === 'checkbox') {
   if (field.initial !== undefined && typeof field.initial !== 'boolean') return false;
  } else if ((field.type !== undefined && field.type !== 'text') || (field.initial !== undefined && !text(field.initial))) return false;
 }
 return true;
}

/** Initial values are rendering hints only. Missing fields never acquire affirmative answers. */
export function parseCardValues(form: CardForm, input: unknown): Pick<CardSubmission,'values'|'checks'|'selections'> | null {
 if (!validCardForm(form) || !input || typeof input !== 'object' || Array.isArray(input)) return null;
 const fields = input as Record<string,unknown>;
 const values: Record<string,string> = {};
 const checks: Record<string,boolean> = {};
 const selections: Record<string,readonly string[]> = {};
 let seen = 0;
 for (const field of form.fields) {
  const name = field.name;
  const present = Object.hasOwn(fields,name);
  if (present) seen++;
  const raw = present ? fields[name] : undefined;
  if (field.type === 'checkbox') {
   if ((present && typeof raw !== 'boolean') || (field.required && raw !== true)) return null;
   checks[name] = raw === true;
  } else if (field.type === 'multiSelect') {
   const list = present ? raw : [];
   if (!validChoices(list,new Set(field.options.map(o => o.value))) || (field.required && !list.length)) return null;
   selections[name] = Object.freeze([...list]);
  } else {
   const value = present ? raw : '';
   if (!text(value) || (field.required && !value.trim())) return null;
   if (field.type === 'select' && value && !field.options.some(o => o.value === value)) return null;
   values[name] = value;
  }
 }
 if (Object.keys(fields).length !== seen) return null;
 return {values:Object.freeze(values), ...(Object.keys(checks).length ? {checks:Object.freeze(checks)} : {}),
  ...(Object.keys(selections).length ? {selections:Object.freeze(selections)} : {})};
}
