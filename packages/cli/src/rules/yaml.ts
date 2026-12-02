/**
 * Reads `overtable/rules.yaml`: the YAML the relay writes (`overtable pull`) and a person edits.
 * A reader for that file's shapes, with no dependency: block mappings and lists, flow mappings and
 * lists (`{ path: amount, op: gt, value: 2000 }`, `[verified, unknown]`), quoted and plain scalars,
 * comments. What the file never needs is refused with its line instead of being read wrong:
 * anchors, aliases, tags, block scalars (| and >), several documents, tabs.
 */

export class YamlError extends Error {
  constructor(message: string, readonly line: number) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
  }
}

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  n: number;
  indent: number;
  text: string;
}

/** The line without its comment: a # at its start or after a space, outside quotes. */
function stripComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if ((c === '"' || c === "'") && (i === 0 || " :[{,-".includes(raw[i - 1]!))) quote = c;
    else if (c === "#" && (i === 0 || raw[i - 1] === " ")) return raw.slice(0, i);
  }
  return raw;
}

function lines(text: string): Line[] {
  const out: Line[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1;
    if (/^\t| \t/.test(raw) && raw.trim() !== "") throw new YamlError("a tab indents this line: indent with spaces", n);
    const body = stripComment(raw).replace(/\s+$/, "");
    if (body.trim() === "") return;
    if (body === "---" || body === "...") {
      if (out.length > 0) throw new YamlError("one document per file", n);
      return;
    }
    out.push({ n, indent: body.length - body.trimStart().length, text: body.trimStart() });
  });
  return out;
}

function scalar(raw: string, n: number): YamlValue {
  const s = raw.trim();
  if (s === "") return null;
  if (/^[&*!|>]/.test(s)) throw new YamlError(`${s[0]} (an anchor, an alias, a tag or a block scalar) is not read in this file`, n);
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      throw new YamlError(`unreadable string ${s}`, n);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new YamlError(`unclosed string ${s}`, n);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === "null" || s === "~" || s === "Null" || s === "NULL") return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?\d+$/.test(s)) return Number(s);
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s);
  return s;
}

/** A flow value: `{ a: b, c: [x, y] }`, `[a, b]`, or a scalar. */
function flow(src: string, n: number): YamlValue {
  let i = 0;
  const ws = () => {
    while (i < src.length && src[i] === " ") i += 1;
  };
  const value = (stops: string): YamlValue => {
    ws();
    if (src[i] === "{") {
      i += 1;
      const obj: Record<string, YamlValue> = {};
      ws();
      if (src[i] === "}") {
        i += 1;
        return obj;
      }
      for (;;) {
        ws();
        const key = readScalar(":");
        if (src[i] !== ":") throw new YamlError(`expected ":" after ${key}`, n);
        i += 1;
        const k = String(scalar(key, n));
        if (k === "__proto__") throw new YamlError("__proto__ is not a key", n);
        if (Object.hasOwn(obj, k)) throw new YamlError(`${k} is written twice`, n);
        obj[k] = value(",}");
        ws();
        if (src[i] === ",") i += 1;
        else if (src[i] === "}") {
          i += 1;
          return obj;
        } else throw new YamlError(`expected "," or "}" in ${src}`, n);
      }
    }
    if (src[i] === "[") {
      i += 1;
      const list: YamlValue[] = [];
      ws();
      if (src[i] === "]") {
        i += 1;
        return list;
      }
      for (;;) {
        list.push(value(",]"));
        ws();
        if (src[i] === ",") i += 1;
        else if (src[i] === "]") {
          i += 1;
          return list;
        } else throw new YamlError(`expected "," or "]" in ${src}`, n);
      }
    }
    return scalar(readScalar(stops), n);
  };
  const readScalar = (stops: string): string => {
    ws();
    const start = i;
    if (src[i] === '"' || src[i] === "'") {
      const q = src[i]!;
      i += 1;
      for (;;) {
        if (i >= src.length) throw new YamlError(`unclosed string in ${src}`, n);
        if (src[i] === "\\" && q === '"') i += 2;
        else if (src[i] === q && q === "'" && src[i + 1] === "'") i += 2;
        else if (src[i] === q) break;
        else i += 1;
      }
      i += 1;
      return src.slice(start, i);
    }
    while (i < src.length && !stops.includes(src[i]!)) i += 1;
    return src.slice(start, i).trim();
  };
  const out = value("");
  ws();
  if (i < src.length) throw new YamlError(`unexpected ${src.slice(i)}`, n);
  return out;
}

/** "key: value" split at the first ": " outside quotes and flow brackets; null when the line is no mapping entry. */
function splitKey(text: string): [string, string] | null {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "{" || c === "[") depth += 1;
    else if (c === "}" || c === "]") depth -= 1;
    else if (c === ":" && depth === 0 && (i === text.length - 1 || text[i + 1] === " ")) return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
  }
  return null;
}

function inline(raw: string, n: number): YamlValue {
  const s = raw.trim();
  return s.startsWith("{") || s.startsWith("[") ? flow(s, n) : scalar(s, n);
}

class Parser {
  i = 0;
  constructor(private readonly ls: Line[]) {}

  block(indent: number): YamlValue {
    const first = this.ls[this.i];
    if (!first || first.indent < indent) return null;
    return first.text === "-" || first.text.startsWith("- ") ? this.list(first.indent) : this.map(first.indent);
  }

  private list(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    while (this.i < this.ls.length) {
      const l = this.ls[this.i]!;
      if (l.indent < indent) break;
      if (l.indent > indent) throw new YamlError("this line is indented more than the list it belongs to", l.n);
      if (!(l.text === "-" || l.text.startsWith("- "))) break;
      const rest = l.text === "-" ? "" : l.text.slice(2).trimStart();
      const inner = indent + (l.text.length - rest.length);
      if (rest === "") {
        this.i += 1;
        out.push(this.block(indent + 1));
      } else if (splitKey(rest) && !rest.startsWith("{") && !rest.startsWith("[")) {
        // "- key: value": a mapping whose first key shares the dash's line.
        this.ls[this.i] = { n: l.n, indent: inner, text: rest };
        out.push(this.map(inner));
      } else {
        this.i += 1;
        out.push(inline(rest, l.n));
      }
    }
    return out;
  }

  private map(indent: number): Record<string, YamlValue> {
    const out: Record<string, YamlValue> = {};
    while (this.i < this.ls.length) {
      const l = this.ls[this.i]!;
      if (l.indent < indent) break;
      if (l.indent > indent) throw new YamlError("this line is indented more than the mapping it belongs to", l.n);
      if (l.text.startsWith("- ")) break;
      const kv = splitKey(l.text);
      if (!kv) throw new YamlError(`expected "key: value", read ${l.text}`, l.n);
      const key = String(scalar(kv[0], l.n));
      if (key === "__proto__") throw new YamlError("__proto__ is not a key", l.n);
      if (Object.hasOwn(out, key)) throw new YamlError(`${key} is written twice`, l.n);
      this.i += 1;
      if (kv[1] !== "") {
        out[key] = inline(kv[1], l.n);
        continue;
      }
      const next = this.ls[this.i];
      // A list may sit at the key's own indent ("rules:\n- id: x") or deeper.
      if (next && (next.indent > indent || (next.indent === indent && (next.text === "-" || next.text.startsWith("- "))))) out[key] = this.block(next.indent);
      else out[key] = null;
    }
    return out;
  }
}

/** The document as plain data. An empty file is an empty mapping. */
export function parseYaml(text: string): YamlValue {
  const ls = lines(text);
  if (ls.length === 0) return {};
  const p = new Parser(ls);
  const doc = p.block(ls[0]!.indent);
  if (p.i < ls.length) throw new YamlError("unexpected indentation", ls[p.i]!.n);
  return doc;
}
