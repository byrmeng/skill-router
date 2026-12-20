// skill-router: look for passwords and tokens in text before it goes to Google. Catches common cases, not all.
// Reports line and kind only, never the value. Zero dependencies. Node 18+.
const TOKENS = [
  ["private-key", /-----BEGIN (?:[A-Z]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{30})/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["slack-token", /\bxox[abeoprs]-[0-9A-Za-z-]{10}/],
  ["stripe-key", /\b[sr]k_live_[0-9A-Za-z]{16}/],
  ["anthropic-key", /\bsk-ant-[0-9A-Za-z_-]{20}/],
  ["openai-key", /\bsk-(?!ant-)(?:(?:proj|svcacct|admin)-)?[0-9A-Za-z_-]{32}/],
];

// A key name ending in password, token, ... then a value. #define has no sign between the two.
const NAME = "(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)";
const ASSIGN = new RegExp(`${NAME}["']?(?:\\[\\])?(?:\\s{0,20}(?::=|=|:)\\s{0,20})(?:"([^"]{6,200})"|'([^']{6,200})'|([^\\s"'\`,;]{8,200}))`, "gi");
const DEFINE = new RegExp(`#\\s{0,5}define\\s{1,20}\\w{0,60}${NAME}\\s{1,20}"([^"]{6,200})"`, "gi");
const PLACEHOLDER = /^(?:<.*>|\$\{.*|\{\{.*|%.*%|(.)\1*|.*(?:change[ _-]?me|your[ _-]|example|placeholder|dummy|redacted|enter |is required|must be|invalid ).*|(?:pass(?:word)?|secret|token|string|undefined|required|optional))$/i;

function isPassword(line) {
  for (const re of [ASSIGN, DEFINE]) {
    for (const m of line.matchAll(re)) {
      const quoted = m[1] ?? m[2], bare = m[3];
      if (quoted !== undefined ? PLACEHOLDER.test(quoted) : PLACEHOLDER.test(bare) || !/\d/.test(bare) || /[(.$<[{]/.test(bare)) continue;
      // Unquoted code such as `token = nextToken2` names a variable; a config value is not a plain camelCase or snake_case word.
      if (quoted === undefined && /^[a-z]+(?:[A-Z][a-z]+|_[a-z]+)*\d?$/.test(bare)) continue;
      return true;
    }
  }
  return false;
}

export function findSecrets(text) {
  const hits = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    for (const [kind, re] of TOKENS) if (re.test(line)) hits.push({ line: i + 1, kind });
    if (isPassword(line)) hits.push({ line: i + 1, kind: "password" });
  });
  return hits;
}
