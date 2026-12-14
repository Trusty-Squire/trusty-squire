import { TOKEN_PATTERNS, HTML_SECRET_PATTERNS } from "./playbook-safety.js";

export function redactCredentials(text: string): string {
  let out = text;
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, (match) => {
      const sepIdx = Math.max(match.indexOf("_"), match.indexOf("-"));
      const prefix = sepIdx > 0 ? match.slice(0, sepIdx + 1) : match.slice(0, 3);
      const tail = match.slice(-6);
      return `${prefix}REDACTED...${tail}`;
    });
  }
  return out;
}

export function redactHtml(html: string): string {
  let out = redactCredentials(html);
  for (const [re, repl] of HTML_SECRET_PATTERNS) {
    out = out.replace(re, repl);
  }
  return out;
}
