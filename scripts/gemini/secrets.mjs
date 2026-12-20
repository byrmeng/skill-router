// skill-router: look for passwords and tokens in text before it goes to Google. Catches common cases, not all.
// Reports line and kind only, never the value. Zero dependencies. Node 18+.
const TOKENS = [
  ["private-key", /-----BEGIN (?:[A-Z]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{30})/],
  ["gitlab-token", /\bglpat-[0-9A-Za-z_-]{20}/],
  ["npm-token", /\bnpm_[0-9A-Za-z]{36}/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["slack-token", /\bxox[abeoprs]-[0-9A-Za-z-]{10}/],
  ["stripe-key", /\b[sr]k_live_[0-9A-Za-z]{16}/],
  ["anthropic-key", /\bsk-ant-[0-9A-Za-z_-]{20}/],
  ["openai-key", /\bsk-(?!ant-)(?:(?:proj|svcacct|admin)-)?[0-9A-Za-z_-]{32}/],
  ["jwt", /\beyJ[0-9A-Za-z_-]{10,2000}\.eyJ[0-9A-Za-z_-]{10}/],
  ["bearer-token", /\bBearer (?=[^\s"']{0,60}\d)(?!eyJ)[0-9A-Za-z_.=+/-]{20}/],
];
const URL_LOGIN = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]{0,60}:([^\s/@"'`]{3,200})@/gi;

// name <operator> value, in the forms of common languages: name = "v", "name": "v", NAME[32] = "v", name: string = "v",
// env["NAME"] = "v", "name" => "v". The name is judged afterwards, word by word.
const VALUE = "(?:\"([^\"]{6,})\"|'([^']{6,})'|`([^`]{6,})`|([^\\s\"'`,;<>(){}=]{8,}))";
const ASSIGN = new RegExp("(?<!\\w)([A-Za-z_][\\w-]{0,80})[\"'`]?\\]?(?:\\s?\\[\\w{0,20}\\])?(?:\\s?:\\s?[A-Za-z_][\\w.| ]{0,40}(?=\\s?=))?" +
  "\\s{0,20}(?:={1,3}>?|:=|:)\\s{0,20}" + VALUE, "g");
const DEFINE = /#\s{0,5}define\s{1,20}(\w{1,80})\s{1,20}\(?"([^"]{6,})"/g;
const XML = /<([A-Za-z][\w-]{0,60})>([^<>]{6,})<\/\1>/g;
const ENV_LINE = /^[+\- ]?\s{0,20}(?:export\s)?[A-Z][A-Z0-9_]*=\S+\s*$/; // NAME=value, as in .env files

const LAST = /^(?:password|passwd|passphrase|pass|pwd|psk|secret|token|apikey|secretkey|accesskey|privatekey)$/;
const LAST_TWO = /^(?:api|access|private|secret|auth|encryption|signing|account)key$/;
const RUN_ON = /(?:password|passwd|secret|apikey|token)$/; // dbpassword
function isSecretName(name) {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/\d+$/, "").split(/[_-]+/).filter(Boolean);
  const last = words[words.length - 1] || "";
  return LAST.test(last) || RUN_ON.test(last) || LAST_TWO.test(words.slice(-2).join(""));
}

const PLACEHOLDER = /^(?:<.*>|\$.*|%.*%|(.)\1*|your[ _-].*|.*(?:change[ _-]?me|placeholder|dummy|redacted).*)$/i;
const TEMPLATE = /\$\{|#\{|\{\w*\}|%[sd]\b/;
const WORDS = /^\p{L}+(?:[\s_.:,'’-]+\p{L}+)*[?:.…*\s]*$/u; // a word, a phrase, or names like access_token
const PATH = /^(?:~?\.{0,2}[\\/]|[a-z]:[\\/]|https?:)/i;
function looksReal(value, { bare, env }) {
  if (PLACEHOLDER.test(value) || TEMPLATE.test(value) || PATH.test(value)) return false;
  if (env) return !/\s/.test(value);
  if (WORDS.test(value)) return false;
  if (!bare) return !/\s/.test(value) || /\d/.test(value);
  if (!/\d/.test(value) || /[[.\]]|->/.test(value)) return false;
  // nextToken2 or Token1234Type names something in code; a value has several groups of digits or a longer one at the end.
  return !/^[A-Za-z_]+\d+[A-Za-z_]*$/.test(value) || /\d{3}$/.test(value);
}

function isPassword(line) {
  const env = ENV_LINE.test(line);
  for (const m of line.matchAll(ASSIGN)) {
    const quoted = m[2] ?? m[3] ?? m[4];
    if (isSecretName(m[1]) && looksReal(quoted ?? m[5], { bare: quoted === undefined, env })) return true;
  }
  for (const re of [DEFINE, XML]) for (const m of line.matchAll(re)) if (isSecretName(m[1]) && looksReal(m[2], {})) return true;
  return false;
}

export function findSecrets(text) {
  const hits = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    for (const [kind, re] of TOKENS) if (re.test(line)) hits.push({ line: i + 1, kind });
    if ([...line.matchAll(URL_LOGIN)].some((m) => !PLACEHOLDER.test(m[1]) && !TEMPLATE.test(m[1]) && !/^(?:pass(?:word)?|pwd?|secret)$/i.test(m[1]))) hits.push({ line: i + 1, kind: "url-password" });
    if (isPassword(line)) hits.push({ line: i + 1, kind: "password" });
  });
  return hits;
}
