/** A command the user ran with `!`, delivered to the model with their next message. */
export interface ShellResult {
  command: string
  exitCode: number | null
  output: string
}

const OPEN = '<shell_commands>'
const CLOSE = '</shell_commands>'
const ENTRY = /<shell_command exit="(-?\d+|signal)">\n\$ (.*)\n([\s\S]*?)<\/shell_command>/g

export function formatShellContext(results: readonly ShellResult[]): string {
  if (!results.length) return ''
  const entries = results.map(result => {
    const output = result.output.replace(/<\/shell_command>/g, '<\\/shell_command>').replace(/\n?$/, '\n')
    return `<shell_command exit="${result.exitCode ?? 'signal'}">\n$ ${result.command.replace(/\n/g, ' ')}\n${output}</shell_command>`
  })
  return [OPEN, 'The user ran these commands in the terminal before writing the message below.', ...entries, CLOSE].join('\n')
}

/** Separates the leading shell context from the text the user actually typed. */
export function splitShellContext(content: string): { results: ShellResult[]; text: string } {
  if (!content.startsWith(OPEN)) return { results: [], text: content }
  const end = content.indexOf(`\n${CLOSE}`)
  if (end < 0) return { results: [], text: content }
  const block = content.slice(0, end)
  const results = [...block.matchAll(ENTRY)].map(match => ({
    command: match[2]!,
    exitCode: match[1] === 'signal' ? null : Number(match[1]),
    output: match[3]!.replace(/<\\\/shell_command>/g, '</shell_command>'),
  }))
  return { results, text: content.slice(end + CLOSE.length + 1).replace(/^\n+/, '') }
}
