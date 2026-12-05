// A small regex highlighter for the languages the docs use: sh/bash, json, js/ts/tsx, diff, sql, caddy, markdown.
// Each language is an ordered list of [sticky regex, class]; the first rule that matches at the cursor wins, anything
// else is copied through escaped. Classes: c comment, s string, k keyword, n number, f function/command, p property,
// t type, v variable, o option/flag, x tag, a attribute, m meta, i inserted, d deleted, b builtin/literal.

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const words = (list) => new RegExp(`\\b(?:${list.split(' ').join('|')})\\b`, 'y');

const JS_KW = 'import export from default as const let var function return if else for while do switch case break continue new delete typeof instanceof in of class extends super this async await yield try catch finally throw void interface type enum implements declare readonly public private protected static abstract namespace keyof satisfies';

const RULES = {
  sh: [
    [/#(?!!)[^\n]*/y, 'c', (s, i) => i === 0 || /\s/.test(s[i - 1])],
    [/'[^']*'/y, 's'],
    [/"(?:\\.|[^"\\])*"/y, 's'],
    [/\$\{[^}\n]*\}|\$\(|\$[A-Za-z_][\w]*|\$[@#?$!*0-9]/y, 'v'],
    [/(?<=^|\n|[|;&(]\s*|^\s+|\n\s+|\$ |sudo |&& |\|\| )(?:[A-Za-z_][\w.-]*=)/y, 'v'],
    [/(?<=^|\n|[|;&(]\s*|^\s+|\n\s+|\$ |sudo |&& |\|\| |\bxargs |\btime )[A-Za-z_./~][\w./+:-]*/y, 'f'],
    [/(?<=\s)--?[A-Za-z][\w-]*/y, 'o'],
    [/\b(?:if|then|else|elif|fi|for|in|do|done|while|case|esac|function|export|local|return|set|unset)\b/y, 'k'],
    [/\b\d+\b/y, 'n'],
  ],
  json: [
    [/\/\/[^\n]*|\/\*[\s\S]*?\*\//y, 'c'],
    [/"(?:\\.|[^"\\])*"(?=\s*:)/y, 'p'],
    [/"(?:\\.|[^"\\])*"/y, 's'],
    [/-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y, 'n'],
    [/\b(?:true|false|null)\b/y, 'b'],
  ],
  js: [
    [/\/\/[^\n]*|\/\*[\s\S]*?\*\//y, 'c'],
    [/`(?:\\.|\$\{[^}]*\}|[^`\\])*`/y, 's'],
    [/'(?:\\.|[^'\\\n])*'/y, 's'],
    [/"(?:\\.|[^"\\\n])*"/y, 's'],
    [/<\/?[A-Za-z][\w.]*(?=[\s>/])/y, 'x', (s, i) => !/[\w)\]]\s*$/.test(s.slice(Math.max(0, i - 20), i))],
    [words(JS_KW), 'k'],
    [/\b(?:true|false|null|undefined|NaN|Infinity)\b/y, 'b'],
    [/\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?)\b/y, 'n'],
    [/\b[A-Z][\w$]*\b/y, 't'],
    [/[A-Za-z_$][\w$]*(?=\s*\()/y, 'f'],
    [/(?<=\.)[A-Za-z_$][\w$]*/y, 'p'],
    [/[A-Za-z_$][\w$]*(?=\??:\s)/y, 'p'],
  ],
  diff: [
    [/^(?:\+\+\+|---)[^\n]*/my, 'm', (s, i) => i === 0 || s[i - 1] === '\n'],
    [/^@@[^\n]*/my, 'm', (s, i) => i === 0 || s[i - 1] === '\n'],
    [/^\+[^\n]*/my, 'i', (s, i) => i === 0 || s[i - 1] === '\n'],
    [/^-[^\n]*/my, 'd', (s, i) => i === 0 || s[i - 1] === '\n'],
  ],
  sql: [
    [/--[^\n]*/y, 'c'],
    [/'(?:''|[^'])*'/y, 's'],
    [/\b(?:select|from|where|and|or|not|null|is|in|insert|into|values|update|set|delete|create|table|index|on|join|left|inner|group|by|order|limit|as|desc|asc|count|distinct|primary|key|integer|text|default|having|like|case|when|then|else|end)\b/iy, 'k'],
    [/\b\d+(?:\.\d+)?\b/y, 'n'],
  ],
  caddy: [
    [/#[^\n]*/y, 'c', (s, i) => i === 0 || /\s/.test(s[i - 1])],
    [/"(?:\\.|[^"\\])*"/y, 's'],
    [/\{[\w.$-]+\}/y, 'v'],
    [/(?<=^|\n)[^\s{#][^\s{]*(?=\s*\{)/y, 'x'],
    [/(?<=^\s+|\n\s+)[a-z_]+/y, 'k'],
    [/\b\d+[smhd]?\b/y, 'n'],
  ],
  markdown: [
    [/(?<=^|\n)#{1,6} [^\n]*/y, 'k'],
    [/`[^`\n]+`/y, 's'],
    [/\*\*[^*\n]+\*\*/y, 'b'],
    [/\[[^\]\n]*\]\([^)\n]*\)/y, 'f'],
    [/(?<=^|\n)\s*(?:[-*+]|\d+\.)(?= )/y, 'm'],
    [/(?<=^|\n)---+(?=\n|$)/y, 'm'],
  ],
  ini: [
    [/[#;][^\n]*/y, 'c', (s, i) => i === 0 || s[i - 1] === '\n'],
    [/(?<=^|\n)\[[^\]\n]+\]/y, 'x'],
    [/(?<=^|\n)[\w.-]+(?==)/y, 'p'],
  ],
};
RULES.ts = RULES.tsx = RULES.jsx = RULES.javascript = RULES.typescript = RULES.mjs = RULES.js;
RULES.bash = RULES.shell = RULES.console = RULES.zsh = RULES.sh;
RULES.jsonc = RULES.json5 = RULES.json;
RULES.caddyfile = RULES.caddy;
RULES.md = RULES.markdown;
RULES.toml = RULES.systemd = RULES.env = RULES.ini;

const LABELS = {
  sh: 'Shell', bash: 'Bash', shell: 'Shell', console: 'Console', zsh: 'Shell', json: 'JSON', jsonc: 'JSON', json5: 'JSON5',
  js: 'JavaScript', javascript: 'JavaScript', mjs: 'JavaScript', jsx: 'JSX', ts: 'TypeScript', typescript: 'TypeScript',
  tsx: 'TSX', diff: 'Diff', sql: 'SQL', caddy: 'Caddyfile', caddyfile: 'Caddyfile', markdown: 'Markdown', md: 'Markdown',
  text: 'Text', txt: 'Text', yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI', systemd: 'systemd', env: '.env',
  html: 'HTML', css: 'CSS', dockerfile: 'Dockerfile', python: 'Python', py: 'Python',
};

export const langLabel = (lang) => (lang ? LABELS[lang] || lang.toUpperCase() : '');

export function highlight(code, lang) {
  const rules = RULES[lang];
  if (!rules) return esc(code);
  let out = '';
  let plain = '';
  let i = 0;
  outer: while (i < code.length) {
    for (const [re, cls, guard] of rules) {
      if (guard && !guard(code, i)) continue;
      re.lastIndex = i;
      const m = re.exec(code);
      if (m && m[0].length) {
        if (plain) { out += esc(plain); plain = ''; }
        out += `<span class="t${cls}">${esc(m[0])}</span>`;
        i += m[0].length;
        continue outer;
      }
    }
    // Copy a run of identifier characters at once, so rules can't match inside a word.
    const word = /[\w$]+/y; word.lastIndex = i;
    const w = word.exec(code);
    const step = w ? w[0].length : 1;
    plain += code.slice(i, i + step);
    i += step;
  }
  return out + esc(plain);
}
