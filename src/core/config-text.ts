/**
 * Pure helpers for reading config files as text without being fooled by
 * comments, and for telling which object a key belongs to.
 */

/** Removes YAML comments: `#` at line start or after whitespace, outside quoted scalars. */
export function stripYamlComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let quote: '"' | "'" | null = null;
      for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (quote !== null) {
          if (quote === '"' && c === "\\") i++;
          else if (c === quote) quote = null;
          continue;
        }
        const atTokenStart = i === 0 || /[\s:[{,]/.test(line[i - 1]!);
        if ((c === '"' || c === "'") && atTokenStart) quote = c;
        else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i).trimEnd();
      }
      return line;
    })
    .join("\n");
}

export interface ConfigTextScan {
  /** The input with every `//` and `/* *\/` comment replaced by spaces (same offsets). */
  readonly code: string;
  /** Offset of the innermost unclosed `{` or `[` around each offset; -1 at top level. */
  readonly container: Int32Array;
  /** Every string literal, with the offset of its opening quote and its raw contents. */
  readonly strings: readonly { readonly start: number; readonly value: string }[];
}

/**
 * Lexes JS/JSON config text (ESLint flat config, .eslintrc.json/.js) just far
 * enough to know which `{...}`/`[...]` encloses each offset. Comments are blanked
 * so commented-out settings don't count.
 */
export function scanConfigText(text: string): ConfigTextScan {
  const code = text.split("");
  const container = new Int32Array(text.length).fill(-1);
  const strings: { start: number; value: string }[] = [];
  const stack: number[] = [];
  const top = (): number => stack[stack.length - 1] ?? -1;

  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    container[i] = top();
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      let end: number;
      if (text[i + 1] === "/") {
        const newline = text.indexOf("\n", i);
        end = newline === -1 ? text.length : newline;
      } else {
        const close = text.indexOf("*/", i + 2);
        end = close === -1 ? text.length : close + 2;
      }
      for (let j = i; j < end; j++) {
        container[j] = top();
        if (code[j] !== "\n") code[j] = " ";
      }
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      for (let k = i; k <= j && k < text.length; k++) container[k] = top();
      strings.push({ start: i, value: text.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "[") stack.push(i);
    else if (c === "}" || c === "]") {
      stack.pop();
      container[i] = top();
    }
    i++;
  }
  return { code: code.join(""), container, strings };
}

/**
 * The string values of the `files` key that belongs directly to the object
 * opening at `objectStart`. Returns null when that object has no `files` key or
 * its value is not a literal string or array of strings (e.g. a variable).
 */
export function filesGlobsOf(scan: ConfigTextScan, objectStart: number): readonly string[] | null {
  for (const m of scan.code.matchAll(/["']?\bfiles["']?\s*:\s*/g)) {
    if (scan.container[m.index] !== objectStart) continue;
    const valueStart = m.index + m[0].length;
    const opener = scan.code[valueStart];
    if (opener === "[") return scan.strings.filter((s) => scan.container[s.start] === valueStart).map((s) => s.value);
    const single = scan.strings.find((s) => s.start === valueStart);
    return single ? [single.value] : null;
  }
  return null;
}
