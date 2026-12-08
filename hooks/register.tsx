import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Pin } from '../types'

const LIST_PANE = 'pins'
const STORE_KEY = 'pins'
const HIDDEN_KEY = 'paneHidden'
const TITLE_LENGTH = 60
const HEADER_BACKGROUND = 'subtle'
const ACCENT = 'claude'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const formatDay = (timestamp: number) => {
  const day = new Date(timestamp)

  return `${MONTHS[day.getMonth()]} ${day.getDate()}`
}

const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path

const TITLE_ENTRY = /^\{"type":"(custom-title|agent-name|ai-title)"/
const TITLE_FIELDS = [
  ['custom-title', 'customTitle'],
  ['agent-name', 'agentName'],
  ['ai-title', 'aiTitle'],
] as const

const findSessionNames = async ($: EngineInterface, sessionIds: readonly string[]) => {
  const names = new Map<string, string>()
  if (sessionIds.length === 0) return names

  const configDirectory = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`
  const nameMatchers = sessionIds.flatMap((sessionId, index) => [
    ...(index > 0 ? ['-o'] : []),
    '-name',
    `${sessionId}.jsonl`,
  ])
  const located = await $.process
    .run(['find', `${configDirectory}/projects`, '-maxdepth', '2', '(', ...nameMatchers, ')'])
    .catch(() => undefined)
  const transcriptPaths = located?.stdout.split('\n').filter(line => line.trim().length > 0) ?? []
  if (transcriptPaths.length === 0) return names

  const matched = await $.process
    .run(['grep', '-H', '-E', TITLE_ENTRY.source, ...transcriptPaths])
    .catch(() => undefined)
  const latestBySession = new Map<string, Map<string, string>>()
  for (const line of matched?.stdout.split('\n') ?? []) {
    const separator = line.indexOf(':{')
    if (separator === -1) continue

    const sessionId = line.slice(0, separator).split('/').at(-1)?.replace(/\.jsonl$/, '') ?? ''
    try {
      const entry = JSON.parse(line.slice(separator + 1)) as Record<string, unknown>
      const field = TITLE_FIELDS.find(([type]) => type === entry.type)?.[1]
      const value = field ? entry[field] : undefined
      if (typeof value !== 'string' || !value.trim()) continue

      const latestByType = latestBySession.get(sessionId) ?? new Map<string, string>()
      latestByType.set(String(entry.type), value.trim())
      latestBySession.set(sessionId, latestByType)
    } catch {
      continue
    }
  }

  for (const [sessionId, latestByType] of latestBySession) {
    const name = TITLE_FIELDS.map(([type]) => latestByType.get(type)).find(Boolean)
    if (name) names.set(sessionId, name)
  }

  return names
}

const pinsAtom = atom({ plugin: 'pins', key: 'pins' } as const, [], { shape: 'pins-1' })
const viewingAtom = atom({ plugin: 'pins', key: 'viewing' } as const, '')
const renamingAtom = atom({ plugin: 'pins', key: 'renaming' } as const, '')

const loadStoredPins = async ($: EngineInterface): Promise<Pin[]> => {
  const stored = await $.store.get(STORE_KEY)

  return Array.isArray(stored) ? (stored as Pin[]) : []
}

const syncPins = async ($: EngineInterface) => {
  const storedPins = await loadStoredPins($)
  const shownPins = await read($, pinsAtom)
  if (JSON.stringify(storedPins) !== JSON.stringify(shownPins)) await update($, pinsAtom, () => storedPins)

  return storedPins
}

const refreshSessionNames = async ($: EngineInterface) => {
  const storedPins = await loadStoredPins($)
  const sessionIds = [...new Set(storedPins.flatMap(pin => (pin.sessionId ? [pin.sessionId] : [])))]
  const names = await findSessionNames($, sessionIds).catch(() => new Map<string, string>())
  const isRenamed = (pin: Pin) => !!pin.sessionId && !!names.get(pin.sessionId) && names.get(pin.sessionId) !== pin.sessionName
  if (!storedPins.some(isRenamed)) return 0

  const renamedSessions = new Set(storedPins.filter(isRenamed).map(pin => pin.sessionId))
  await changePins($, current =>
    current.map(pin => (isRenamed(pin) ? { ...pin, sessionName: names.get(pin.sessionId ?? '') } : pin)),
  )

  return renamedSessions.size
}

const changePins = async ($: EngineInterface, change: (pins: Pin[]) => Pin[]) => {
  const nextPins = change(await loadStoredPins($))
  await $.store.set(STORE_KEY, nextPins)
  await update($, pinsAtom, () => nextPins)

  return nextPins
}

const deriveTitle = (text: string) => {
  const firstLine =
    text
      .split('\n')
      .map(line => line.replace(/^[\s#>*\-`|]+/, '').replace(/[*`_]/g, '').trim())
      .find(line => line.length > 0) ?? 'Untitled'

  return firstLine.length > TITLE_LENGTH ? `${firstLine.slice(0, TITLE_LENGTH - 1)}…` : firstLine
}

const isHidden = async ($: EngineInterface) => (await $.store.get(HIDDEN_KEY)) === true

const openList = async ($: EngineInterface, focus: boolean) => {
  if (focus) {
    await $.store.set(HIDDEN_KEY, false)
    return $.ui.open({ id: LIST_PANE, title: 'Pins', focus: true })
  }

  if (await isHidden($)) return undefined

  return $.ui.open({ id: LIST_PANE, title: 'Pins' })
}

const hideList = async ($: EngineInterface) => {
  await $.store.set(HIDDEN_KEY, true)
  await update($, viewingAtom, () => '')
  await $.ui.close({ id: LIST_PANE }).catch(() => undefined)
}

const showPin = async ($: EngineInterface, pinId: string) => {
  await update($, renamingAtom, () => '')
  await update($, viewingAtom, () => pinId)
  await $.ui.scroll({ in: LIST_PANE, to: 'start' }).catch(() => undefined)
}

const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_DIVIDER = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/
const FENCE = /^\s*(```|~~~)/

type Block = { kind: 'markdown' | 'table'; text: string }

const splitTables = (text: string) => {
  const lines = text.split('\n')
  const blocks: Block[] = []
  let prose: string[] = []
  let isInFence = false
  const flushProse = () => {
    const joined = prose.join('\n').trim()
    if (joined) blocks.push({ kind: 'markdown', text: joined })
    prose = []
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (FENCE.test(line)) isInFence = !isInFence
    if (isInFence || !TABLE_ROW.test(line) || !TABLE_DIVIDER.test(lines[index + 1] ?? '')) {
      prose.push(line)
      continue
    }

    let end = index + 2
    while (end < lines.length && TABLE_ROW.test(lines[end] ?? '')) end++
    flushProse()
    blocks.push({ kind: 'table', text: lines.slice(index, end).join('\n') })
    index = end - 1
  }
  flushProse()

  return blocks
}

const MIN_COLUMN_WIDTH = 3

const charCount = (text: string) => [...text].length

const tableRows = (table: string) =>
  table
    .split('\n')
    .filter(line => !TABLE_DIVIDER.test(line))
    .map(line =>
      line
        .trim()
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map(cell =>
          cell
            .replace(/\\\|/g, '|')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\*\*|__|`/g, '')
            .trim(),
        ),
    )

const wrapCell = (text: string, width: number) => {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let rest = word
    while (charCount(rest) > width) {
      if (line) lines.push(line)
      line = ''
      lines.push([...rest].slice(0, width).join(''))
      rest = [...rest].slice(width).join('')
    }
    if (!rest) continue

    const candidate = line ? `${line} ${rest}` : rest
    if (charCount(candidate) <= width) {
      line = candidate
    } else {
      lines.push(line)
      line = rest
    }
  }
  if (line || lines.length === 0) lines.push(line)

  return lines
}

const drawTable = (table: string, maxWidth: number) => {
  const rows = tableRows(table)
  const columnCount = Math.max(...rows.map(row => row.length))
  const widths = Array.from({ length: columnCount }, (_, column) =>
    Math.max(MIN_COLUMN_WIDTH, ...rows.map(row => charCount(row[column] ?? ''))),
  )
  const available = maxWidth - (3 * columnCount + 1)
  let total = widths.reduce((sum, width) => sum + width, 0)
  while (total > available) {
    const widest = Math.max(...widths)
    if (widest <= MIN_COLUMN_WIDTH) break

    widths[widths.indexOf(widest)] = widest - 1
    total--
  }

  const rule = (left: string, middle: string, right: string) =>
    `${left}${widths.map(width => '─'.repeat(width + 2)).join(middle)}${right}`
  const lines = [{ text: rule('┌', '┬', '┐'), isHeader: false }]
  rows.forEach((row, rowIndex) => {
    const cells = widths.map((width, column) => wrapCell(row[column] ?? '', width))
    const height = Math.max(...cells.map(cell => cell.length))
    for (let lineIndex = 0; lineIndex < height; lineIndex++) {
      const parts = cells.map((cell, column) => {
        const part = cell[lineIndex] ?? ''

        return part + ' '.repeat((widths[column] ?? 0) - charCount(part))
      })
      lines.push({ text: `│ ${parts.join(' │ ')} │`, isHeader: rowIndex === 0 })
    }
    lines.push({ text: rowIndex === rows.length - 1 ? rule('└', '┴', '┘') : rule('├', '┼', '┤'), isHeader: false })
  })

  return lines
}

const comparable = (line: string) => line.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

const findMarkdownSource = (selectedText: string, replies: string[]) => {
  const selectedLines = selectedText.split('\n').map(comparable).filter(line => line.length >= 3)
  const firstSelected = selectedLines[0]
  const lastSelected = selectedLines.at(-1)
  if (!firstSelected || !lastSelected) return undefined

  for (const reply of replies) {
    const sourceLines = reply.split('\n')
    const comparableSource = sourceLines.map(line => [
      comparable(line),
      comparable(line.replace(/\]\([^)]*\)/g, ']')),
    ])
    const holds = (forms: string[], wanted: string) => forms.some(form => form.length > 0 && form.includes(wanted))
    const start = comparableSource.findIndex(forms => holds(forms, firstSelected))
    if (start === -1) continue

    const endOffset = comparableSource.slice(start).findIndex(forms => holds(forms, lastSelected))
    if (endOffset === -1) continue

    return sourceLines.slice(start, start + endOffset + 1).join('\n').trim()
  }

  return undefined
}

const openLink = async ($: EngineInterface, href: string) => {
  if (!/^https?:\/\//i.test(href)) return

  const opened = await $.process.run(['open', href]).catch(() => undefined)
  if (opened?.exitCode === 0) return

  const fallback = await $.process.run(['xdg-open', href]).catch(() => undefined)
  if (fallback?.exitCode !== 0) $.ui.toast(`Could not open ${href}`)
}

const fileName = (pin: Pin) => {
  const slug = pin.title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)

  return `${slug || 'pin'}-${pin.id}.md`
}

const revealFile = async ($: EngineInterface, path: string) => {
  const run = (argv: string[]) => $.process.run(argv).catch(() => undefined)
  const { sysname } = await $.session.machine()

  if (sysname === 'Darwin') return (await run(['open', '-R', path]))?.exitCode === 0
  if (sysname === 'Windows_NT') return (await run(['explorer.exe', `/select,${path.replaceAll('/', '\\')}`])) !== undefined

  const uri = `file://${path.split('/').map(encodeURIComponent).join('/')}`
  const shown = await run([
    'dbus-send',
    '--session',
    '--print-reply',
    '--dest=org.freedesktop.FileManager1',
    '--type=method_call',
    '/org/freedesktop/FileManager1',
    'org.freedesktop.FileManager1.ShowItems',
    `array:string:${uri}`,
    'string:',
  ])
  if (shown?.exitCode === 0) return true

  return (await run(['xdg-open', path.slice(0, path.lastIndexOf('/'))]))?.exitCode === 0
}

const openAsMarkdown = async ($: EngineInterface, pin: Pin) => {
  const { CLAUDE_PLUGIN_DATA: dataDirectory } = await $.process.hookEnv()
  const path = `${dataDirectory}/markdown/${fileName(pin)}`
  const saved = await $.fs.write(path, `${pin.text}\n`, { ifVersion: 0 }).catch((error: Error) => error)
  if (saved instanceof Error) return $.ui.toast(`Could not save ${path}: ${saved.message}`)

  $.ui.toast((await revealFile($, path)) ? `saved ↓ ${path}` : `Saved ${path}, but could not show it`)
}

const RENAME_INPUT = 'rename'

const startRename = async ($: EngineInterface, pinId: string) => {
  await update($, renamingAtom, () => pinId)
  await $.ui.focus({ requestId: LIST_PANE, key: RENAME_INPUT }).catch(() => undefined)
}

const finishRename = async ($: EngineInterface, pin: Pin, value: string) => {
  const title = value.replace(/\s+/g, ' ').trim().slice(0, TITLE_LENGTH)
  await update($, renamingAtom, () => '')
  if (title && title !== pin.title) {
    await changePins($, pins => pins.map(candidate => (candidate.id === pin.id ? { ...candidate, title } : candidate)))
    $.ui.toast(`renamed ✎ "${title}"`)
  }
  if (!(await read($, viewingAtom))) await $.ui.focus({ requestId: LIST_PANE, key: pin.id }).catch(() => undefined)
}

const PIN_REFERENCE = /\[Pin: [^\]\n]*#([a-z0-9-]+)\]/g

const referenceTitle = (pin: Pin) => pin.title.replace(/\s+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').trim()

const pinReference = (pin: Pin) => `[Pin: ${referenceTitle(pin)} #${pin.id}]`

const referencedIds = (text: string) => new Map([...text.matchAll(PIN_REFERENCE)].map(match => [match[1] ?? '', match[0]]))

const referenceDecorations = (text: string) =>
  [...text.matchAll(PIN_REFERENCE)].map(match => ({
    start: match.index,
    end: match.index + match[0].length,
    color: ACCENT,
  }))

const pinContext = (pin: Pin, reference: string) =>
  [
    `From the pinned notes: the prompt refers to this note as ${reference}. Read it as reference material and answer the prompt itself.`,
    `<pinned-note title="${referenceTitle(pin).replace(/"/g, "'")}">`,
    pin.text,
    '</pinned-note>',
  ].join('\n')

const chatAbout = async ($: EngineInterface, pin: Pin) => {
  const draft = (await $.prompt.read()).text
  const text = referencedIds(draft).has(pin.id) ? draft : `${pinReference(pin)} ${draft.trimStart()}`
  const filled = await $.prompt.fill({ text, decorations: referenceDecorations(text), cursor: text.length })
  if (!filled.isFilled) return $.ui.toast(filled.refusal === 'dialog' ? 'Close the open dialog first.' : 'Could not reach the prompt.')

  await $.ui.open({ id: LIST_PANE, title: 'Pins' })
  $.ui.toast('added to the prompt ↙ the pin goes with your message')
}

const unpinUsage = 'Usage: /unpin <number> (as listed in /pins) or /unpin all.'

const quietly = async ($: EngineInterface, message: string) => {
  await $.ui.toast(message)

  return {}
}

const removePin = async ($: EngineInterface, pinId: string) => {
  const before = await loadStoredPins($)
  const index = before.findIndex(candidate => candidate.id === pinId)
  const removed = before[index]
  if (!removed) return undefined

  const after = await changePins($, current => current.filter(candidate => candidate.id !== pinId))
  const neighbor = after[Math.min(index, after.length - 1)]
  if (neighbor) await $.ui.focus({ requestId: LIST_PANE, key: neighbor.id }).catch(() => undefined)
  $.ui.toast(`unpinned ⌫ "${removed.title}"`)

  return removed
}

export const register: Register = on => {
  let focusedPinId = ''

  on('ui.focus', { component: 'Pane', requestId: LIST_PANE }, async ($, e, next) => {
    const pins = await syncPins($).catch(() => [] as Pin[])
    if (e.element && pins.some(candidate => candidate.id === e.element)) focusedPinId = e.element

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'pin',
      description: 'Pin the selected text, or the last reply, to the Pins pane',
      argumentHint: '[title]',
      immediate: true,
    })
    await $.command.register({ name: 'pins', description: 'Show the Pins pane and jump into it', immediate: true })
    await $.command.register({
      name: 'unpin',
      description: 'Remove a pin by its number in the Pins pane, or all of them',
      argumentHint: '<number|all>',
      immediate: true,
    })

    const storedPins = await syncPins($)
    if (storedPins.length > 0) void openList($, false)

    return next(e)
  })

  // A /clear or a resume keeps the process (and the pane) but swaps the conversation, and no
  // session.start follows, so resync here. This used to hook classic.SessionStart, which a managed
  // plugin above the user tier can send past with next.to, skipping this hook on every start.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') await syncPins($).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'pins' }, async $ => {
    const listPane = (await $.ui.panes()).find(pane => pane.id === LIST_PANE && pane.isShown)
    if (!listPane) await update($, viewingAtom, () => '')
    await syncPins($)
    await openList($, true)

    const isFocused = (await $.ui.panes()).some(pane => pane.id === LIST_PANE && pane.isFocused)
    if (listPane && !isFocused) return quietly($, 'Clear the input to jump into Pins, or press ctrl+x tab')

    return {}
  })

  on('prompt.edit', async ($, e, next) => {
    const edited = await next(e)
    const decorations = referenceDecorations(edited.text)
    if (decorations.length === 0) return edited

    return { ...edited, decorations: [...(edited.decorations ?? []), ...decorations] }
  })

  on('prompt.submit', async ($, e, next) => {
    const references = referencedIds(e.text)
    if (e.command || references.size === 0) return next(e)

    const pins = await loadStoredPins($)
    const notes = [...references].flatMap(([id, reference]) => {
      const pin = pins.find(candidate => candidate.id === id)

      return pin ? [pinContext(pin, reference)] : []
    })
    if (notes.length === 0) return next(e)

    return next({ ...e, context: [...(e.context ?? []), ...notes] })
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === LIST_PANE && e.origin.kind === 'person') await $.store.set(HIDDEN_KEY, true).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'unpin' }, async ($, e) => {
    const target = e.args.trim().toLowerCase()

    if (target === 'all') {
      const removed = (await loadStoredPins($)).length
      await changePins($, () => [])

      return quietly($, `unpinned all ${removed}`)
    }

    const position = Number(target)
    if (!target || !Number.isInteger(position) || position < 1) return quietly($, unpinUsage)

    const pins = await loadStoredPins($)
    const pin = pins[position - 1]
    if (!pin) return quietly($, `No pin #${position}; there are ${pins.length}. ${unpinUsage}`)

    await changePins($, current => current.filter(candidate => candidate.id !== pin.id))

    return quietly($, `unpinned ⌫ "${pin.title}"`)
  })

  on('command.run', { command: 'pin' }, async ($, e) => {
    const selection = await $.ui.selection()
    const selectedText = selection?.text.trim() ?? ''
    const replies = (await $.session.messages())
      .filter(message => message.role === 'assistant' && message.text.trim().length > 0)
      .map(message => message.text.trim())
      .reverse()
    let text = selectedText
    let source: Pin['source'] = 'selection'

    if (selectedText) {
      text = findMarkdownSource(selectedText, replies) ?? selectedText
    } else {
      text = replies[0] ?? ''
      source = 'reply'
    }

    if (!text) return quietly($, 'Nothing to pin: select some text or wait for a reply.')

    const createdAt = await $.clock.now()
    const sessionId = await $.session.id()
    const sessionName = (await findSessionNames($, [sessionId]).catch(() => undefined))?.get(sessionId)
    const pin: Pin = {
      id: `${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      title: e.args.trim() || deriveTitle(text),
      text,
      createdAt,
      source,
      sessionId,
      ...(sessionName ? { sessionName } : {}),
      projectRoot: await $.session.root(),
    }
    const savedPins = await changePins($, pins => [pin, ...pins])
    await openList($, false)

    return quietly($, `pinned ¶ "${pin.title}" (${savedPins.length})`)
  })

  on('ui.render', { component: 'Pane', requestId: LIST_PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown, Input } = $.ui.resolve(e)
    const pins = await read($, pinsAtom)
    const viewingId = await read($, viewingAtom)
    const renamingId = await read($, renamingAtom)
    const renameInput = (pin: Pin) => (
      <Input
        key={RENAME_INPUT}
        label="✎"
        value={pin.title}
        submitLabel="rename"
        autoFocus
        onSubmit={value => void finishRename($, pin, value)}
      />
    )
    const viewedIndex = pins.findIndex(candidate => candidate.id === viewingId)
    const viewed = pins[viewedIndex]
    const expandButton = e.props.placement === 'full' ? undefined : (
      <Button
        key="expand"
        plain
        dimColor
        hotkey="e"
        onPress={() => $.ui.open({ id: LIST_PANE, title: 'Pins', focus: true, placement: 'full' })}
      >
        expand
      </Button>
    )
    const closeButton = (
      <Button key="close" plain dimColor hotkey="x" onPress={() => hideList($)}>
        close
      </Button>
    )

    if (viewed) {
      return (
        <Box flexDirection="column">
          <Box flexDirection="column" backgroundColor={HEADER_BACKGROUND} paddingX={1}>
            {renamingId === viewed.id ? (
              renameInput(viewed)
            ) : (
              <Box flexDirection="row" justifyContent="space-between" gap={1}>
                <Text bold color={ACCENT} wrap="truncate-end">
                  ¶ {viewed.title}
                </Text>
                <Text dimColor>#{viewedIndex + 1}</Text>
              </Box>
            )}
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              <Button key="back" plain dimColor hotkey="b" autoFocus onPress={() => showPin($, '')}>
                back
              </Button>
              <Button
                key="copy"
                plain
                dimColor
                hotkey="c"
                onPress={async press => {
                  const copied = await $.ui.copy({ text: viewed.text, surface: press.surface })
                  $.ui.toast(copied.isCopied ? 'copied ↗' : `Copy failed: ${copied.reason}`)
                }}
              >
                copy
              </Button>
              <Button
                key="unpin"
                plain
                dimColor
                hotkey="d"
                onPress={async () => {
                  await update($, viewingAtom, () => '')
                  await removePin($, viewed.id)
                }}
              >
                unpin
              </Button>
              <Button key="chat-viewed" plain dimColor hotkey="a" onPress={() => chatAbout($, viewed)}>
                chat about
              </Button>
              <Button key="rename-viewed" plain dimColor hotkey="n" onPress={() => startRename($, viewed.id)}>
                rename
              </Button>
              <Button key="open-md" plain dimColor hotkey="o" onPress={() => openAsMarkdown($, viewed)}>
                open as .md
              </Button>
              {expandButton}
              {closeButton}
            </Box>
            <Text dimColor wrap="truncate-end">
              {[
                formatDay(viewed.createdAt),
                viewed.sessionName,
                viewed.projectRoot ? folderName(viewed.projectRoot) : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </Box>
          <Box flexDirection="column" gap={1} paddingX={1} paddingTop={1}>
            {splitTables(viewed.text).map((block, index) => {
              const body = (
                <Markdown key={`body-${index}`} text={block.text} onLinkPress={link => void openLink($, link.href)} />
              )
              const bodyWidth = e.props.bodyColumns - 2
              const lines = block.kind === 'table' ? drawTable(block.text, Number.POSITIVE_INFINITY) : []
              if (lines.every(line => charCount(line.text) <= bodyWidth)) return body

              return (
                <Box key={`table-${index}`} flexDirection="column" overflowX="scroll">
                  {drawTable(block.text, bodyWidth).map(line => (
                    <Text bold={line.isHeader} wrap="truncate-end">
                      {line.text}
                    </Text>
                  ))}
                </Box>
              )
            })}
          </Box>
        </Box>
      )
    }

    const header = (
      <Box flexDirection="row" justifyContent="space-between" backgroundColor={HEADER_BACKGROUND} paddingX={1}>
        <Text bold color={ACCENT}>
          ¶ Pins
        </Text>
        <Text dimColor>{pins.length === 1 ? '1 saved' : `${pins.length} saved`}</Text>
      </Box>
    )

    const refreshButton = (
      <Button
        key="refresh"
        plain
        dimColor
        hotkey="r"
        onPress={async () => {
          const refreshed = await syncPins($)
          const renamedCount = await refreshSessionNames($)
          $.ui.toast(
            renamedCount > 0
              ? `refreshed (${refreshed.length} saved, ${renamedCount} session ${renamedCount === 1 ? 'name' : 'names'} updated)`
              : `refreshed (${refreshed.length} saved)`,
          )
        }}
      >
        refresh
      </Button>
    )

    if (pins.length === 0) {
      return (
        <Box flexDirection="column">
          {header}
          <Box flexDirection="column" paddingX={1} paddingTop={1}>
            <Text>⁂ nothing pinned yet</Text>
            <Text dimColor>/pin saves your selection, or the last reply.</Text>
          </Box>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1} paddingTop={1}>
            {refreshButton}
            {expandButton}
            {closeButton}
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {header}
        <Box flexDirection="column" paddingX={1} paddingTop={1}>
          {pins.map((pin, index) =>
            pin.id === renamingId ? (
              renameInput(pin)
            ) : (
              <Button
                key={pin.id}
                plain
                hotkey={index < 9 ? String(index + 1) : undefined}
                autoFocus={index === 0 ? true : undefined}
                onPress={() => showPin($, pin.id)}
              >
                {index >= 9 ? `${index + 1}. ` : ''}
                {pin.title}
              </Button>
            ),
          )}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1} paddingTop={1}>
          <Text dimColor>⏎ open</Text>
          <Button
            key="remove-focused"
            plain
            dimColor
            hotkey="d"
            onPress={async () => {
              const target = pins.find(candidate => candidate.id === focusedPinId)
              if (target) await removePin($, target.id)
              else $.ui.toast('Move to a pin with the arrow keys first.')
            }}
          >
            remove
          </Button>
          <Button
            key="chat-focused"
            plain
            dimColor
            hotkey="a"
            onPress={async () => {
              const target = pins.find(candidate => candidate.id === focusedPinId)
              if (target) await chatAbout($, target)
              else $.ui.toast('Move to a pin with the arrow keys first.')
            }}
          >
            chat about
          </Button>
          <Button
            key="rename-focused"
            plain
            dimColor
            hotkey="n"
            onPress={async () => {
              const target = pins.find(candidate => candidate.id === focusedPinId)
              if (target) await startRename($, target.id)
              else $.ui.toast('Move to a pin with the arrow keys first.')
            }}
          >
            rename
          </Button>
          <Button
            key="open-md-focused"
            plain
            dimColor
            hotkey="o"
            onPress={async () => {
              const target = pins.find(candidate => candidate.id === focusedPinId)
              if (target) await openAsMarkdown($, target)
              else $.ui.toast('Move to a pin with the arrow keys first.')
            }}
          >
            open as .md
          </Button>
          {refreshButton}
          {expandButton}
          {closeButton}
        </Box>
      </Box>
    )
  })
}
