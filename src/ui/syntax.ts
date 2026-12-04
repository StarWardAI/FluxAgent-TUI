import { theme } from './theme.js'

interface HighlightOptions {
  readonly onDiffSurface?: 'add' | 'remove'
}

type LangFamily = 'js' | 'py' | 'rs' | 'go' | 'sh' | 'json' | 'yaml' | 'sql' | 'css' | 'diff' | 'plain'

const EXT_TO_LANG: Record<string, LangFamily> = {
  ts: 'js', tsx: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', mts: 'js', cts: 'js',
  java: 'js', c: 'js', cc: 'js', cpp: 'js', h: 'js', hpp: 'js', cs: 'js', swift: 'js', kt: 'js', scala: 'js', dart: 'js',
  rs: 'rs', rust: 'rs',
  go: 'go', golang: 'go',
  py: 'py', python: 'py', rb: 'py', ruby: 'py',
  sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', console: 'sh', dockerfile: 'sh', makefile: 'sh',
  json: 'json', jsonc: 'json', jsonl: 'json',
  yaml: 'yaml', yml: 'yaml', toml: 'yaml', ini: 'yaml', env: 'yaml',
  sql: 'sql',
  css: 'css', scss: 'css', less: 'css',
  diff: 'diff', patch: 'diff',
}

const LANG_ALIASES: Record<string, LangFamily> = {
  ...EXT_TO_LANG,
  typescript: 'js',
  javascript: 'js',
  node: 'js',
  zsh: 'sh',
  fish: 'sh',
  postgres: 'sql',
  sqlite: 'sql',
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'finally', 'for', 'from', 'function', 'get',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'keyof', 'let', 'namespace', 'new',
  'of', 'override', 'package', 'private', 'protected', 'public', 'readonly', 'return', 'satisfies',
  'set', 'static', 'super', 'switch', 'this', 'throw', 'try', 'type', 'typeof', 'var', 'void',
  'while', 'yield', 'as', 'is', 'infer', 'declare', 'abstract',
])

const RS_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
  'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref',
  'return', 'Self', 'self', 'static', 'struct', 'super', 'trait', 'type', 'unsafe', 'use', 'where', 'while',
])

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for',
  'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select',
  'struct', 'switch', 'type', 'var',
])

const PY_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda',
  'match', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
])

const SH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'case', 'esac', 'while', 'until',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'set', 'unset', 'shift', 'source',
  'cd', 'echo', 'printf', 'npm', 'npx', 'node', 'git', 'cargo', 'python', 'python3', 'go', 'rg',
])

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create',
  'table', 'index', 'drop', 'alter', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group',
  'by', 'order', 'having', 'limit', 'offset', 'as', 'and', 'or', 'not', 'null', 'is', 'in',
  'distinct', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'with', 'returning',
])

const LITERAL_CONSTANTS = new Set([
  'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'None', 'True', 'False', 'nil', 'iota', ' Some', 'Ok', 'Err',
])

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'symbol', 'bigint', 'unknown', 'never', 'any', 'object',
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
  'f32', 'f64', 'bool', 'char', 'str', 'String', 'Vec', 'Option', 'Result', 'Box', 'Arc', 'Rc',
  'int', 'int64', 'float64', 'byte', 'rune', 'error', 'Promise', 'Record', 'Partial', 'Readonly', 'Map', 'Set', 'Array',
])

function resolveLanguage(raw?: string): LangFamily {
  if (!raw) return 'plain'
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, '').split(/[\s,{]/)[0] ?? ''
  return LANG_ALIASES[cleaned] ?? 'plain'
}

export function inferLanguageFromPath(filePath?: string): string | undefined {
  if (!filePath) return undefined
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const lower = base.toLowerCase()
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile'
  if (lower === 'makefile') return 'makefile'
  const dot = lower.lastIndexOf('.')
  if (dot < 0 || dot === lower.length - 1) return undefined
  return lower.slice(dot + 1)
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return isIdentStart(ch) || (c >= 48 && c <= 57)
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return c >= 48 && c <= 57
}

interface BlockState {
  inBlockComment: boolean
  inTripleQuote: '"""' | "'''" | null
}

function keywordsFor(family: LangFamily): ReadonlySet<string> {
  switch (family) {
    case 'js': return JS_KEYWORDS
    case 'rs': return RS_KEYWORDS
    case 'go': return GO_KEYWORDS
    case 'py': return PY_KEYWORDS
    case 'sh': return SH_KEYWORDS
    case 'sql': return SQL_KEYWORDS
    default: return JS_KEYWORDS
  }
}

function highlightWithState(line: string, family: LangFamily, state: BlockState, options: HighlightOptions): string {
  if (!line || family === 'plain') return line
  const onDiff = options.onDiffSurface
  const paintComment = theme.syntaxComment
  const paintKeyword = onDiff ? theme.syntaxKeywordDiff : theme.syntaxKeyword
  const paintString = onDiff === 'add' ? theme.syntaxStringOnAdd : onDiff === 'remove' ? theme.syntaxStringOnRemove : theme.syntaxString
  const paintNumber = theme.syntaxNumber
  const paintType = theme.syntaxType
  const paintAttr = theme.syntaxAttr

  if (family === 'diff') {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return paintAttr(line)
    if (line.startsWith('+')) return theme.add(line)
    if (line.startsWith('-')) return theme.remove(line)
    return line
  }

  if (family === 'yaml') {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('#')) return paintComment(line)
    const colonIdx = line.indexOf(':')
    if (colonIdx > 0 && !trimmed.startsWith('- "') && !trimmed.startsWith("- '")) {
      const keyPart = line.slice(0, colonIdx)
      const restPart = line.slice(colonIdx + 1)
      if (/^[\s\-A-Za-z0-9_."']+$/.test(keyPart)) {
        return paintAttr(keyPart) + ':' + highlightWithState(restPart, 'js', { inBlockComment: false, inTripleQuote: null }, options)
      }
    }
  }

  let out = ''
  let i = 0
  const len = line.length
  const kwSet = keywordsFor(family)

  while (i < len) {
    if (state.inBlockComment) {
      const closeIdx = line.indexOf('*/', i)
      if (closeIdx < 0) {
        out += paintComment(line.slice(i))
        return out
      }
      out += paintComment(line.slice(i, closeIdx + 2))
      state.inBlockComment = false
      i = closeIdx + 2
      continue
    }

    if (state.inTripleQuote) {
      const delim = state.inTripleQuote
      const closeIdx = line.indexOf(delim, i)
      if (closeIdx < 0) {
        out += paintString(line.slice(i))
        return out
      }
      out += paintString(line.slice(i, closeIdx + 3))
      state.inTripleQuote = null
      i = closeIdx + 3
      continue
    }

    const ch = line[i]!
    const next = line[i + 1]

    // Line comments
    if (
      ((family === 'js' || family === 'rs' || family === 'go' || family === 'json' || family === 'css') && ch === '/' && next === '/')
      || ((family === 'py' || family === 'sh' || family === 'yaml') && ch === '#' && (i === 0 || /\s/.test(line[i - 1]!)))
      || (family === 'sql' && ch === '-' && next === '-')
    ) {
      out += paintComment(line.slice(i))
      return out
    }

    // Block comments
    if ((family === 'js' || family === 'rs' || family === 'go' || family === 'css' || family === 'sql') && ch === '/' && next === '*') {
      const closeIdx = line.indexOf('*/', i + 2)
      if (closeIdx < 0) {
        state.inBlockComment = true
        out += paintComment(line.slice(i))
        return out
      }
      out += paintComment(line.slice(i, closeIdx + 2))
      i = closeIdx + 2
      continue
    }

    // Python triple quotes
    if (family === 'py' && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const delim = line.slice(i, i + 3) as '"""' | "'''"
      const closeIdx = line.indexOf(delim, i + 3)
      if (closeIdx < 0) {
        state.inTripleQuote = delim
        out += paintString(line.slice(i))
        return out
      }
      out += paintString(line.slice(i, closeIdx + 3))
      i = closeIdx + 3
      continue
    }

    // Strings
    if (ch === '"' || ch === "'" || (ch === '`' && (family === 'js' || family === 'go' || family === 'sh' || family === 'sql'))) {
      // Rust lifetime `'a` vs char literal `'a'`
      if (family === 'rs' && ch === "'" && next && isIdentStart(next) && line[i + 2] !== "'") {
        let end = i + 2
        while (end < len && isIdentPart(line[end]!)) end++
        out += paintType(line.slice(i, end))
        i = end
        continue
      }
      let end = i + 1
      while (end < len) {
        if (line[end] === '\\') { end += 2; continue }
        if (line[end] === ch) { end++; break }
        end++
      }
      const token = line.slice(i, end)
      let after = end
      while (after < len && (line[after] === ' ' || line[after] === '\t')) after++
      if ((family === 'json' || family === 'js') && ch === '"' && line[after] === ':') {
        out += paintAttr(token)
      } else {
        out += paintString(token)
      }
      i = end
      continue
    }

    // Decorators / attributes (`@foo`, `#[derive(...)]`)
    if ((ch === '@' && next && isIdentStart(next)) || (family === 'rs' && ch === '#' && (next === '[' || (next === '!' && line[i + 2] === '[')))) {
      if (ch === '#') {
        const close = line.indexOf(']', i + 2)
        const end = close >= 0 ? close + 1 : len
        out += paintAttr(line.slice(i, end))
        i = end
        continue
      }
      let end = i + 2
      while (end < len && (isIdentPart(line[end]!) || line[end] === '.')) end++
      out += paintAttr(line.slice(i, end))
      i = end
      continue
    }

    // Shell flags (`--flag`, `-p`) & `$VAR`
    if (family === 'sh') {
      if (ch === '$' && next && (isIdentStart(next) || next === '{')) {
        let end = i + 2
        if (next === '{') {
          const close = line.indexOf('}', end)
          end = close >= 0 ? close + 1 : len
        } else {
          while (end < len && isIdentPart(line[end]!)) end++
        }
        out += paintAttr(line.slice(i, end))
        i = end
        continue
      }
      if (ch === '-' && (i === 0 || /\s/.test(line[i - 1]!)) && next && (next === '-' || isIdentStart(next))) {
        let end = i + 2
        while (end < len && /[A-Za-z0-9_-]/.test(line[end]!)) end++
        out += paintAttr(line.slice(i, end))
        i = end
        continue
      }
    }

    // Numbers (`42`, `0x1f`, `3.14`, `1_000`)
    if (isDigit(ch) || (ch === '.' && next && isDigit(next) && (i === 0 || !isIdentPart(line[i - 1]!)))) {
      let end = i + 1
      while (end < len && /[0-9a-fA-FxXoObB_n.]/.test(line[end]!)) end++
      out += paintNumber(line.slice(i, end))
      i = end
      continue
    }

    // Identifiers, keywords, types, function calls
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < len && (isIdentPart(line[end]!) || (family === 'sh' && line[end] === '-'))) end++
      const word = line.slice(i, end)
      const lookup = family === 'sql' ? word.toLowerCase() : word
      if (LITERAL_CONSTANTS.has(word) || (family === 'sql' && word.toLowerCase() === 'null')) {
        out += paintNumber(word)
      } else if (kwSet.has(lookup)) {
        out += paintKeyword(word)
      } else if (BUILTIN_TYPES.has(word) || (/^[A-Z][A-Za-z0-9]*$/.test(word) && !/^[A-Z0-9_]+$/.test(word))) {
        out += paintType(word)
      } else if (line[end] === '(' || (family === 'rs' && line[end] === '!' && line[end + 1] === '(')) {
        out += paintAttr(word)
      } else {
        out += word
      }
      i = end
      continue
    }

    out += ch
    i++
  }

  return out
}

export function highlightCodeLine(line: string, lang?: string, options: HighlightOptions = {}): string {
  const family = resolveLanguage(lang)
  if (family === 'plain' || !line) return line
  return highlightWithState(line, family, { inBlockComment: false, inTripleQuote: null }, options)
}

export function highlightCodeBlock(code: string, lang?: string): string {
  const family = resolveLanguage(lang)
  if (family === 'plain' || !code) return code
  const state: BlockState = { inBlockComment: false, inTripleQuote: null }
  return code
    .split('\n')
    .map(line => highlightWithState(line, family, state, {}))
    .join('\n')
}
