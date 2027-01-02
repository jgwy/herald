import { LOCALES, createTranslator, getLocale } from '../i18n.ts';
import messages from '../locales/models.ts';

export const tr = createTranslator(messages);
type Key = keyof typeof messages;
type Role = { id: string; label: string };

const efforts = new Map<string, Key>([
  ['low', 'effortLow'], ['medium', 'effortMedium'], ['high', 'effortHigh'], ['xhigh', 'effortXhigh'], ['max', 'effortMax'],
]);
const roles = new Map<string, Key>([
  ['work', 'roleWork'], ['listen', 'roleListen'], ['light', 'roleLight'], ['cli', 'roleCli'],
]);

export function effortLabel(id: string) {
  const key = efforts.get(id);
  return key ? tr(key) : id;
}

export function roleLabel(role: Role) {
  const key = roles.get(role.id);
  return key ? tr(key) : role.label;
}

export const joinList = (items: string[]) => items.join(getLocale() === 'en' ? ', ' : '、');

// Built-in harnesses supply their form and status text through the API. Match only known
// metadata, never user-entered names, connection values or descriptions of MCP servers.
const metadata = new Map<string, Key>();
for (const key of [
  'disabled', 'endpoint', 'apiKey', 'profileHarnessOffline', 'profileCredentialMissing', 'profileCredentialRejected',
  'profileCooldown', 'acpDescription', 'agyDescription', 'claudeDescription', 'codexDescription', 'piDescription',
  'openCodeDescription', 'geminiKey', 'geminiModel', 'inputRate', 'outputRate', 'readRate',
  'writeRate', 'usdCurrency', 'cnyCurrency', 'agyInstall', 'agySignIn', 'agentCommand',
  'agentArgs', 'acpEndpoint', 'acpKey', 'acpModel', 'acpEnv', 'acpMissingCommand',
  'backupApiKeys', 'backupPrimaryKeys', 'model', 'authMethod', 'contextWindow', 'outputLimit',
  'piEndpoint', 'piProtocol', 'piMode', 'openCodeEndpoint', 'openCodeTransport', 'codexEndpoint',
  'codexModel', 'claudeInstall', 'claudeSignIn', 'probeNoTools', 'probeFirstPage', 'probeCommand',
  'probeConnectTimeout', 'probeHandshakeTimeout', 'probeToolsTimeout', 'probeConnectError', 'probeHandshakeError', 'probeToolsError',
] as const) {
  for (const text of messages[key]) metadata.set(text, key);
}

export function modelText(text?: string | null): string {
  if (!text) return '';
  const key = metadata.get(text);
  if (key) return tr(key);
  for (const k of ['containerHarness', 'missingConnection', 'missingEndpoint', 'missingModel'] as const) {
    for (const source of [0, 1] as const) {
      const [prefix, suffix] = messages[k][source].split('{name}');
      if (text.startsWith(prefix) && text.endsWith(suffix)) {
        const name = suffix ? text.slice(prefix.length, -suffix.length) : text.slice(prefix.length);
        return tr(k, { name });
      }
    }
  }
  return text;
}

export function harnessLabel(text?: string) {
  if (!text) return '';
  return getLocale() === 'en' ? text.replace(/^([\w.-]+)（([\w.-]+)）$/, '$1 ($2)') : text;
}

export function summarizeChange(change: string, available: Role[]) {
  const [name, ...values] = change.split(' → ');
  if (LOCALES.some(l => tr('orderChange', undefined, l) === name)) return [tr('orderChange'), ...values].join(' → ');
  for (const role of available) {
    const label = roleLabel(role);
    for (const locale of LOCALES) {
      const effort = tr('effortChange', { role: role.label }, locale);
      if (name === effort) return [tr('effortChange', { role: label }), ...values.map(effortLabel)].join(' → ');
    }
    for (const marker of [` ${role.label}：→ `, ` ${role.label} → `]) {
      const i = change.indexOf(marker);
      if (i > 0) return `${harnessLabel(change.slice(0, i))} ${label} → ${change.slice(i + marker.length)}`;
    }
  }
  return change;
}
