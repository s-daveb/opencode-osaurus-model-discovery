/**
 * Minimal JSONC (JSON with comments and trailing commas) parser.
 *
 * opencode config files may be `opencode.jsonc`, which is not valid JSON.
 * This strips comments and trailing commas while preserving string contents
 * (so URLs like `http://...` are untouched).
 */
export function parseJsonc<T = any>(input: string): T {
  return JSON.parse(stripJsonc(input)) as T
}

export function stripJsonc(input: string): string {
  let out = ""
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false
        out += ch
      }
      continue
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false
        i++
      }
      continue
    }

    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }

    if (ch === "/" && next === "/") {
      inLineComment = true
      i++
      continue
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true
      i++
      continue
    }

    out += ch
  }

  return removeTrailingCommas(out)
}

function removeTrailingCommas(input: string): string {
  let out = ""
  let inString = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]

    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }

    if (ch === ",") {
      // Look ahead past whitespace for a closing bracket/brace.
      let j = i + 1
      while (j < input.length && /\s/.test(input[j])) j++
      if (input[j] === "}" || input[j] === "]") {
        continue // drop the trailing comma
      }
    }

    out += ch
  }

  return out
}
