// A reader for the part of TOML that a pyproject.toml uses (SPEC-07 AC14), so that the dependency scan can read the dependencies of a Python project without a dependency of its own.
//
// Supported: comments, tables and arrays of tables (`[a.b]`, `[[a.b]]`), bare, quoted and dotted keys, basic and literal strings (on one line and on several), integers, floats,
// booleans, date-times (kept as text), arrays (over several lines, with comments and a trailing comma) and inline tables. Anything else is refused with a TomlError that
// names the line. The tables of the result are objects without a prototype, so a key named `__proto__` is an ordinary key.

export class TomlError extends Error {
  constructor(message, line) {
    super(`${message} (line ${line})`);
    this.name = "TomlError";
    this.line = line;
  }
}

const MAX_DEPTH = 32;
const BARE_KEY = /[A-Za-z0-9_-]/;
const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

const newTable = () => Object.create(null);
const isTable = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @returns {Record<string, unknown>} the document */
export function parseToml(input) {
  const text = String(input).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let at = 0;
  const fail = (message, index = at) => {
    throw new TomlError(message, text.slice(0, index).split("\n").length);
  };
  const spaces = () => {
    while (text[at] === " " || text[at] === "\t") at += 1;
  };
  const comment = () => {
    if (text[at] === "#") while (at < text.length && text[at] !== "\n") at += 1;
  };
  /** Spaces, comments and line breaks: what may lie between the items of an array. */
  const gap = () => {
    for (;;) {
      spaces();
      comment();
      if (text[at] === "\n") at += 1;
      else return;
    }
  };

  /** After the opening quote of a basic string (`multiline`: after the three quotes). */
  const basicString = (multiline) => {
    let out = "";
    for (;;) {
      if (at >= text.length) fail("unterminated string");
      const char = text[at];
      if (multiline) {
        if (text.startsWith('"""', at)) {
          let extra = 0;
          while (extra < 2 && text[at + 3 + extra] === '"') extra += 1;
          at += 3 + extra;
          return out + '"'.repeat(extra);
        }
      } else if (char === '"') {
        at += 1;
        return out;
      } else if (char === "\n") {
        fail("a string cannot hold a line break");
      }
      if (char !== "\\") {
        out += char;
        at += 1;
        continue;
      }
      at += 1;
      const escape = text[at];
      if (Object.hasOwn(ESCAPES, escape ?? "")) {
        out += ESCAPES[escape];
        at += 1;
      } else if (escape === "u" || escape === "U") {
        const length = escape === "u" ? 4 : 8;
        const digits = text.slice(at + 1, at + 1 + length);
        const code = Number.parseInt(digits, 16);
        if (digits.length !== length || !/^[0-9A-Fa-f]+$/.test(digits) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail("invalid unicode escape");
        out += String.fromCodePoint(code);
        at += 1 + length;
      } else if (multiline && (escape === " " || escape === "\t" || escape === "\n")) {
        let end = at;
        while (text[end] === " " || text[end] === "\t") end += 1;
        if (text[end] !== "\n") fail("invalid escape");
        while (end < text.length && /\s/.test(text[end])) end += 1;
        at = end;
      } else {
        fail("invalid escape");
      }
    }
  };

  const literalString = (multiline) => {
    if (!multiline) {
      const end = text.indexOf("'", at);
      if (end === -1 || text.slice(at, end).includes("\n")) fail("unterminated string");
      const content = text.slice(at, end);
      at = end + 1;
      return content;
    }
    const end = text.indexOf("'''", at);
    if (end === -1) fail("unterminated string");
    let extra = 0;
    while (extra < 2 && text[end + 3 + extra] === "'") extra += 1;
    const content = text.slice(at, end) + "'".repeat(extra);
    at = end + 3 + extra;
    return content;
  };

  /** A key, with its dots: `a.b."c d"` is three parts. */
  const key = () => {
    const parts = [];
    for (;;) {
      spaces();
      const char = text[at];
      if (char === '"') {
        at += 1;
        parts.push(basicString(false));
      } else if (char === "'") {
        at += 1;
        parts.push(literalString(false));
      } else {
        const start = at;
        while (at < text.length && BARE_KEY.test(text[at])) at += 1;
        if (at === start) fail("expected a key");
        parts.push(text.slice(start, at));
      }
      spaces();
      if (text[at] === ".") at += 1;
      else return parts;
    }
  };

  const assign = (target, keys, value) => {
    let node = target;
    for (const part of keys.slice(0, -1)) {
      if (node[part] === undefined) node[part] = newTable();
      if (!isTable(node[part])) fail(`the key '${part}' is not a table`);
      node = node[part];
    }
    node[keys.at(-1)] = value;
  };

  const array = (depth) => {
    at += 1;
    const items = [];
    for (;;) {
      gap();
      if (text[at] === "]") {
        at += 1;
        return items;
      }
      if (at >= text.length) fail("unterminated array");
      items.push(value(depth + 1));
      gap();
      if (at >= text.length) fail("unterminated array");
      if (text[at] === ",") at += 1;
      else if (text[at] === "]") {
        at += 1;
        return items;
      } else fail("expected ',' or ']'");
    }
  };

  const inlineTable = (depth) => {
    at += 1;
    const result = newTable();
    for (;;) {
      gap();
      if (text[at] === "}") {
        at += 1;
        return result;
      }
      const keys = key();
      spaces();
      if (text[at] !== "=") fail("expected '='");
      at += 1;
      spaces();
      assign(result, keys, value(depth + 1));
      gap();
      if (at >= text.length) fail("unterminated inline table");
      if (text[at] === ",") at += 1;
      else if (text[at] === "}") {
        at += 1;
        return result;
      } else fail("expected ',' or '}'");
    }
  };

  function value(depth) {
    if (depth > MAX_DEPTH) fail("nested too deeply");
    const char = text[at];
    if (char === '"') {
      if (text.startsWith('"""', at)) {
        at += 3;
        if (text[at] === "\n") at += 1;
        return basicString(true);
      }
      at += 1;
      return basicString(false);
    }
    if (char === "'") {
      if (text.startsWith("'''", at)) {
        at += 3;
        if (text[at] === "\n") at += 1;
        return literalString(true);
      }
      at += 1;
      return literalString(false);
    }
    if (char === "[") return array(depth);
    if (char === "{") return inlineTable(depth);
    const start = at;
    while (at < text.length && !/[\s,\]}#]/.test(text[at])) at += 1;
    const token = text.slice(start, at);
    if (token === "") fail("expected a value");
    if (token === "true") return true;
    if (token === "false") return false;
    if (/^[+-]?(?:inf|nan)$/.test(token)) return Number(token.replace("nan", "NaN").replace("inf", "Infinity"));
    if (/^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?$/.test(token) || /^0[xob][0-9A-Fa-f_]+$/.test(token)) return Number(token.replaceAll("_", ""));
    if (/^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(token) || /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(token)) return token;
    return fail(`unsupported value '${token.slice(0, 40)}'`, start);
  }

  /** The table that a header names; an array of tables is entered at its last element. */
  const descend = (parts) => {
    let node = root;
    for (const part of parts) {
      let next = node[part];
      if (next === undefined) next = node[part] = newTable();
      if (Array.isArray(next)) next = next.at(-1);
      if (!isTable(next)) fail(`the key '${part}' is not a table`);
      node = next;
    }
    return node;
  };

  const root = newTable();
  let current = root;
  for (;;) {
    gap();
    if (at >= text.length) break;
    if (text[at] === "[") {
      const isArray = text[at + 1] === "[";
      at += isArray ? 2 : 1;
      const parts = key();
      spaces();
      if (!text.startsWith(isArray ? "]]" : "]", at)) fail(isArray ? "expected ']]'" : "expected ']'");
      at += isArray ? 2 : 1;
      if (isArray) {
        const parent = descend(parts.slice(0, -1));
        const name = parts.at(-1);
        if (parent[name] === undefined) parent[name] = [];
        if (!Array.isArray(parent[name])) fail(`the key '${name}' is not an array of tables`);
        current = newTable();
        parent[name].push(current);
      } else {
        current = descend(parts);
      }
    } else {
      const keys = key();
      spaces();
      if (text[at] !== "=") fail("expected '='");
      at += 1;
      spaces();
      assign(current, keys, value(0));
    }
    spaces();
    comment();
    if (at < text.length && text[at] !== "\n") fail("unexpected text after a value");
  }
  return root;
}
