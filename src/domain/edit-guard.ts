// What a reviewed edit may not bring in. site.js is not editable, so script
// must not arrive by another door. HTML is read with HTMLRewriter, a real HTML
// tokenizer: text patterns were bypassed by a ">" inside a quoted value, by
// entities, and by changing an existing tag instead of adding one. Every
// script-capable item in the edited file must already exist, exactly, in the
// source; removing one is allowed.

const BLOCKED_ELEMENTS = new Set(["iframe", "frame", "object", "embed", "applet", "base"]);

const NAMED_ENTITIES: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
};

/** Attribute values arrive undecoded; read them the way a browser would. */
function decodeAttribute(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (whole, body: string) => {
    if (body[0] !== "#") return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

interface ActiveItem {
  label: string;
  /** Exact identity: label, element and content. */
  signature: string;
}

async function activeHtmlItems(html: string): Promise<ActiveItem[]> {
  const items: ActiveItem[] = [];
  const scripts: Array<{ attributes: string; body: string }> = [];
  await new HTMLRewriter()
    .on("*", {
      element(element) {
        const tag = element.tagName.toLowerCase();
        const attributes = [...element.attributes].map((pair) => [pair[0].toLowerCase(), pair[1]] as const);
        const all = JSON.stringify([...attributes].sort((a, b) => a[0].localeCompare(b[0])));
        const add = (label: string, detail: string) => items.push({ label, signature: `${label}|${tag}|${detail}` });
        if (tag === "script") scripts.push({ attributes: all, body: "" });
        if (BLOCKED_ELEMENTS.has(tag)) add(`a <${tag}> element`, all);
        for (const [name, value] of attributes) {
          const plain = decodeAttribute(value)
            .replace(/[\u0000- ]/g, "")
            .toLowerCase();
          if (name.startsWith("on")) add(`an event handler (${name})`, value);
          else if (name === "srcdoc") add("an embedded document (srcdoc)", value);
          else if (/^(?:javascript|vbscript|data:text\/html)/.test(plain) || /;(?:javascript|vbscript):/.test(plain)) {
            add("a script address", `${name}=${value}`);
          } else if (name === "attributename" && /^(?:on|href$|xlink:href$)/.test(plain)) {
            add("an animation that changes a link or handler", all);
          } else if (name === "http-equiv" && plain === "refresh") add("a page refresh redirect", all);
        }
      },
    })
    .on("script", {
      text(chunk) {
        const script = scripts[scripts.length - 1];
        if (script) script.body += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  for (const script of scripts) {
    items.push({
      label: "a new or changed script",
      signature: `script|${script.attributes}|${script.body.replace(/\r\n?/g, "\n")}`,
    });
  }
  return items;
}

const REMOTE_CSS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "an @import", pattern: /@import\b[^;{}]*/gi },
  { label: "a remote url()", pattern: /url\(\s*["']?\s*(?:https?:)?\/\/[^)]*\)/gi },
];

function activeCssItems(css: string): ActiveItem[] {
  return REMOTE_CSS.flatMap(({ label, pattern }) =>
    [...css.matchAll(pattern)].map((match) => ({ label, signature: `${label}|${match[0]}` }))
  );
}

export async function findForbiddenAdditions(file: string, before: string, after: string): Promise<string[]> {
  const read = async (text: string) => (file.endsWith(".css") ? activeCssItems(text) : activeHtmlItems(text));
  const allowed = new Map<string, number>();
  for (const item of await read(before)) allowed.set(item.signature, (allowed.get(item.signature) ?? 0) + 1);
  const problems: string[] = [];
  for (const item of await read(after)) {
    const left = allowed.get(item.signature) ?? 0;
    if (left > 0) allowed.set(item.signature, left - 1);
    else problems.push(`${file}: adds ${item.label}, which a reviewed edit may not do`);
  }
  return [...new Set(problems)];
}
