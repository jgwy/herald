// Sealing (AES-256-GCM), hashing, and timezone-aware timestamp helpers.
import {randomBytes, createCipheriv, createDecipheriv, createHash} from 'node:crypto';
import {TZ, tzOffset} from '../profile.mjs';
import {master} from './connection.ts';

/** AES-256-GCM with the master key; output is base64(iv | ciphertext | tag). */
export function seal(value: any) {
 const iv = randomBytes(12);
 const cipher = createCipheriv('aes-256-gcm', master, iv);
 return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function unseal(value: string) {
 const bytes = Buffer.from(value, 'base64');
 const decipher = createDecipheriv('aes-256-gcm', master, bytes.subarray(0, 12));
 decipher.setAuthTag(bytes.subarray(-16));
 return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
}

export function hash(s: string) {
 return createHash('sha256').update(s).digest('hex');
}

export const now = () => new Date().toISOString();

export const monthKey = () =>
 new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit'}).format(new Date());

/** Midnight on the first of this month in the configured time zone, as a UTC ISO string. */
export const monthStart = () => {
 const utc = Date.parse(monthKey() + '-01T00:00:00Z');
 return new Date(utc - tzOffset(new Date(utc)) * 60e3).toISOString();
};
