const JS_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "else",
  "export",
  "extends",
  "false",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "let",
  "new",
  "null",
  "of",
  "return",
  "switch",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "while",
]);

/**
 * @typedef {{ type: string, value: string }} HighlightToken
 * @typedef {"auto" | "js" | "json" | "wire" | "plain"} HighlightLanguage
 */

/**
 * Push a token while coercing empty strings away and merging adjacent tokens
 * of the same type so the resulting DOM stays compact.
 * @param {HighlightToken[]} tokens
 * @param {string} type
 * @param {string} value
 */
function pushToken(tokens, type, value) {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type) {
    last.value += value;
  } else {
    tokens.push({ type, value });
  }
}

/**
 * @param {string} src
 * @param {number} start
 * @param {string} quoteChar
 */
function readQuoted(src, start, quoteChar) {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += Math.min(2, src.length - i);
      continue;
    }
    if (ch === quoteChar) {
      return i + 1;
    }
    if (quoteChar !== "`" && ch === "\n") {
      return i;
    }
    i += 1;
  }
  return src.length;
}

/**
 * Attempt to parse an HTML tag (<tag attr="val"> or </tag>) strictly so JS
 * relational comparisons like `a < b` are never misread as markup.
 * @param {string} src
 * @param {number} start
 * @returns {{ end: number, tokens: HighlightToken[] } | null}
 */
function tryTokenizeHtmlTag(src, start) {
  if (src[start] !== "<") return null;
  let i = start + 1;
  const isClosing = src[i] === "/";
  if (isClosing) i += 1;

  if (i >= src.length || !/[A-Za-z]/.test(src[i])) return null;
  while (i < src.length && /[A-Za-z0-9-]/.test(src[i])) i += 1;

  // An ASCII identifier immediately followed by '<' in JS might just be `a<b`.
  if (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) return null;

  const out = [];
  out.push({ type: "tag", value: src.slice(start, i) });

  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === " " || ch === "\t") {
      const wsStart = i;
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
      out.push({ type: "plain", value: src.slice(wsStart, i) });
      continue;
    }
    if (ch === ">") {
      out.push({ type: "tag", value: ">" });
      return { end: i + 1, tokens: out };
    }
    if (ch === "/" && src[i + 1] === ">") {
      out.push({ type: "tag", value: "/>" });
      return { end: i + 2, tokens: out };
    }
    if (!isClosing && /[A-Za-z_:]/.test(ch)) {
      const attrStart = i;
      while (i < src.length && /[A-Za-z0-9_.:-]/.test(src[i])) i += 1;
      out.push({ type: "attr", value: src.slice(attrStart, i) });
      while (i < src.length && (src[i] === " " || src[i] === "\t")) {
        out.push({ type: "plain", value: src[i] });
        i += 1;
      }
      if (src[i] === "=") {
        out.push({ type: "plain", value: "=" });
        i += 1;
        while (i < src.length && (src[i] === " " || src[i] === "\t")) {
          out.push({ type: "plain", value: src[i] });
          i += 1;
        }
        const valCh = src[i];
        if (valCh === '"' || valCh === "'") {
          const endStr = readQuoted(src, i, valCh);
          out.push({ type: "str", value: src.slice(i, endStr) });
          i = endStr;
        } else {
          const valStart = i;
          while (i < src.length && /[A-Za-z0-9_.:/-]/.test(src[i])) i += 1;
          if (i === valStart) return null;
          out.push({ type: "str", value: src.slice(valStart, i) });
        }
      }
      continue;
    }
    return null;
  }
  return null;
}

/**
 * @param {string} src
 * @returns {HighlightToken[]}
 */
function tokenizeJsAndMarkup(src) {
  /** @type {HighlightToken[]} */
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const close = src.indexOf("-->", i + 4);
      const end = close === -1 ? src.length : close + 3;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      const end = nl === -1 ? src.length : nl;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close === -1 ? src.length : close + 2;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const end = readQuoted(src, i, src[i]);
      pushToken(tokens, "str", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "<") {
      const parsedTag = tryTokenizeHtmlTag(src, i);
      if (parsedTag) {
        for (const t of parsedTag.tokens) {
          pushToken(tokens, t.type, t.value);
        }
        i = parsedTag.end;
        continue;
      }
      pushToken(tokens, "plain", "<");
      i += 1;
      continue;
    }

    if (
      /[0-9]/.test(src[i]) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))
    ) {
      const slice = src.slice(i);
      const numMatch = slice.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/);
      if (numMatch) {
        pushToken(tokens, "num", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(src[i])) {
      const slice = src.slice(i);
      const idMatch = slice.match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (idMatch) {
        const word = idMatch[0];
        const nextChar = src[i + word.length];
        if (JS_KEYWORDS.has(word)) {
          pushToken(tokens, "kw", word);
        } else if (nextChar === "(") {
          pushToken(tokens, "fn", word);
        } else {
          pushToken(tokens, "plain", word);
        }
        i += word.length;
        continue;
      }
    }

    pushToken(tokens, "plain", src[i]);
    i += 1;
  }

  return tokens;
}

const OK_JSON_STRINGS = new Set([
  "ALLOW",
  "completed",
  "done",
  "fixed_point",
  "published",
  "stream_complete",
  "terminal_done",
  "TASK_RESULT",
  "QUEUE_DRAINED",
  "ACTOR_RESTARTED",
]);

const DENY_JSON_STRINGS = new Set([
  "DENY",
  "BLOCKED",
  "guard_cap",
  "max_steps_guard",
  "restarting",
  "ACTOR_FAULT",
  "FAULT_DETECTED",
  "fixed_point_awaiting_human",
]);

/**
 * @param {string} src
 * @returns {HighlightToken[]}
 */
function tokenizeJson(src) {
  /** @type {HighlightToken[]} */
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    if (src[i] === '"') {
      const end = readQuoted(src, i, '"');
      const raw = src.slice(i, end);
      let j = end;
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j += 1;
      if (src[j] === ":") {
        pushToken(tokens, "key", raw);
      } else {
        const inner = raw.slice(1, -1);
        if (OK_JSON_STRINGS.has(inner)) {
          pushToken(tokens, "ok", raw);
        } else if (DENY_JSON_STRINGS.has(inner)) {
          pushToken(tokens, "deny", raw);
        } else {
          pushToken(tokens, "str", raw);
        }
      }
      i = end;
      continue;
    }

    if (
      (src[i] === "-" && /[0-9]/.test(src[i + 1] || "")) ||
      /[0-9]/.test(src[i])
    ) {
      const numMatch = src
        .slice(i)
        .match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (numMatch) {
        pushToken(tokens, "num", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    if (/[a-z]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      const kwMatch = src.slice(i).match(/^(?:true|false|null)\b/);
      if (kwMatch) {
        pushToken(tokens, "kw", kwMatch[0]);
        i += kwMatch[0].length;
        continue;
      }
    }

    pushToken(tokens, "plain", src[i]);
    i += 1;
  }

  return tokens;
}

const WIRE_INLINE_PATTERN =
  /(\[(?:tick|step|pass|guard|corrupt)[^\n\]]*\]|##STOP##|"[^"\n]*"|->|\b(?:START_INTERVIEW|ASK_HUMAN|SUBMIT_HUMAN_ANSWER|VERIFICATION_PASSED|NEEDS_CLARIFICATION|FINALIZE_DRAFT|RESET|INIT_PORT|RUN_TASK|TASK_RESULT|ACTOR_FAULT|BLOCKED|ok|guard_cap|terminal_done|fixed_point|fixed_point_awaiting_human|corruptedTransitions|GET|POST|200|400|405|500)\b|\b(?:EscalationRouter|FactChecker|Reconciler|Publisher|Interviewer|Human)\b)/g;

const WIRE_OK_TOKENS = new Set([
  "ok",
  "terminal_done",
  "fixed_point",
  "TASK_RESULT",
  "200",
]);

const WIRE_DENY_TOKENS = new Set([
  "BLOCKED",
  "##STOP##",
  "guard_cap",
  "corruptedTransitions",
  "ACTOR_FAULT",
  "400",
  "405",
  "500",
]);

const WIRE_KW_TOKENS = new Set([
  "START_INTERVIEW",
  "ASK_HUMAN",
  "SUBMIT_HUMAN_ANSWER",
  "VERIFICATION_PASSED",
  "NEEDS_CLARIFICATION",
  "FINALIZE_DRAFT",
  "RESET",
  "INIT_PORT",
  "RUN_TASK",
  "GET",
  "POST",
  "->",
]);

/** @param {string} text */
function classifyWireMatch(text) {
  if (text.startsWith("[guard") || text.startsWith("[corrupt")) return "deny";
  if (text.startsWith("[")) return "cm";
  if (text.startsWith('"')) return "str";
  if (WIRE_OK_TOKENS.has(text)) return "ok";
  if (WIRE_DENY_TOKENS.has(text)) return "deny";
  if (WIRE_KW_TOKENS.has(text)) return "kw";
  if (text === "fixed_point_awaiting_human") return "num";
  return "fn";
}

/**
 * @param {HighlightToken[]} tokens
 * @param {string} line
 */
function tokenizeWireLine(tokens, line) {
  let cursor = 0;
  const headerMatch = line.match(
    /^(\s*)((?:Content-Security-Policy|Content-Type|Cache-Control|X-Content-Type-Options):)/
  );
  if (headerMatch) {
    pushToken(tokens, "plain", headerMatch[1]);
    pushToken(tokens, "hdr", headerMatch[2]);
    cursor = headerMatch[0].length;
  }

  const rest = line.slice(cursor);
  WIRE_INLINE_PATTERN.lastIndex = 0;
  let lastIdx = 0;
  let match;
  while ((match = WIRE_INLINE_PATTERN.exec(rest)) !== null) {
    if (match.index > lastIdx) {
      pushToken(tokens, "plain", rest.slice(lastIdx, match.index));
    }
    pushToken(tokens, classifyWireMatch(match[0]), match[0]);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < rest.length) {
    pushToken(tokens, "plain", rest.slice(lastIdx));
  }
}

/**
 * @param {string} src
 * @returns {HighlightToken[]}
 */
function tokenizeWire(src) {
  /** @type {HighlightToken[]} */
  const tokens = [];
  const lines = src.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx > 0) pushToken(tokens, "plain", "\n");
    tokenizeWireLine(tokens, lines[idx]);
  }
  return tokens;
}

/** @param {string} trimmed */
function isNdjsonOrJson(trimmed) {
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      const lines = trimmed.split("\n").filter((l) => l.trim().length > 0);
      if (lines.length > 0 && lines.every((l) => l.trim().startsWith("{"))) {
        try {
          for (const l of lines) JSON.parse(l);
          return true;
        } catch {
          return /^\{\s*(?:"[^"]+"\s*:|\})/.test(trimmed);
        }
      }
      if (trimmed.startsWith("{") && /^\{\s*(?:"[^"]+"\s*:|\})/.test(trimmed)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * @param {string} source
 * @returns {HighlightLanguage}
 */
export function detectLanguage(source) {
  const src = String(source ?? "");
  const trimmed = src.trim();
  if (!trimmed) return "plain";

  if (isNdjsonOrJson(trimmed)) {
    return "json";
  }

  if (
    /^\[(?:tick|step|pass|guard|corrupt)\b/m.test(src) ||
    src.includes("##STOP##") ||
    /\b(?:BLOCKED|guard_cap|corruptedTransitions)\b/.test(src)
  ) {
    return "wire";
  }

  if (
    /(?:^|\n)\s*(?:export\s|import\s|const\s|let\s|async\s|function\s|await\s|\/\/|<!--|<[A-Za-z][A-Za-z0-9-]*[\s>]|effect\(|transition\(|deriveUiSignals\(|matchTuplePattern\(|worker\.postMessage|port1\.postMessage)/.test(
      src
    )
  ) {
    return "js";
  }

  return "plain";
}

/**
 * Tokenize source text losslessly for CSP-safe span-based highlighting.
 * @param {string} source
 * @param {"auto" | "js" | "json" | "wire" | "plain"} [language]
 * @returns {Array<{ type: string, value: string }>}
 */
export function tokenizeCode(source, language = "auto") {
  const src = String(source ?? "");
  if (!src) return [];
  const lang = language === "auto" ? detectLanguage(src) : language;
  if (lang === "json") return tokenizeJson(src);
  if (lang === "wire") return tokenizeWire(src);
  if (lang === "js") return tokenizeJsAndMarkup(src);
  return [{ type: "plain", value: src }];
}

/**
 * Highlight a <code> element in place using DocumentFragment and text nodes only.
 * @param {HTMLElement | null} codeEl
 * @param {string | null} [sourceText]
 * @param {"auto" | "js" | "json" | "wire" | "plain"} [language]
 */
export function highlightElement(codeEl, sourceText, language = "auto") {
  if (!codeEl) return;
  const text =
    sourceText === undefined || sourceText === null
      ? codeEl.textContent ?? ""
      : String(sourceText);
  const rawLang =
    language === "auto"
      ? codeEl.dataset?.lang || "auto"
      : language;
  /** @type {HighlightLanguage} */
  const effectiveLang =
    rawLang === "js" || rawLang === "json" || rawLang === "wire" || rawLang === "plain" || rawLang === "auto"
      ? rawLang
      : "auto";
  const tokens = tokenizeCode(text, effectiveLang);
  const doc = codeEl.ownerDocument;
  const fragment = doc.createDocumentFragment();

  for (const token of tokens) {
    if (token.type === "plain") {
      fragment.appendChild(doc.createTextNode(token.value));
    } else {
      const span = doc.createElement("span");
      span.className = `hl-${token.type}`;
      span.textContent = token.value;
      fragment.appendChild(span);
    }
  }

  codeEl.replaceChildren(fragment);
  if (codeEl.dataset) {
    codeEl.dataset.highlighted = "true";
  }
}
