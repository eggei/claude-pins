import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const paneProps = (title: string) => ({
  title,
  isFocused: true,
  bodyColumns: 60,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 30 },
  view: {},
})

const LIST = { plugin: 'pins', component: 'Pane', requestId: 'pins', props: paneProps('Pins') } as const
const typedFrom = {
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: true, columns: 160 },
}

const storedPin = {
  id: 'a1',
  title: 'Deploy checklist',
  text: '## Deploy checklist\n\n- run migrations',
  createdAt: 1,
  source: 'reply',
}

const toasts: string[] = []

const registered: { name: string; immediate?: true }[] = []
const openPanes = new Set<string>()
const placements: (string | undefined)[] = []
const paneFocus = { isFocused: false, canTakeFocus: true }

const engineBeneath = (on: On) => {
  toasts.length = 0
  registered.length = 0
  openPanes.clear()
  placements.length = 0
  paneFocus.isFocused = false
  paneFocus.canTakeFocus = true
  on('command.register', (_, e) => {
    registered.push({ name: e.name, immediate: e.immediate })

    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    openPanes.add(e.id)
    placements.push(e.placement)
    if (e.focus && paneFocus.canTakeFocus) paneFocus.isFocused = true

    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    openPanes.delete(e.id)
    paneFocus.isFocused = false

    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: [...openPanes].map(id => ({ id, title: id, isShown: true, isFocused: paneFocus.isFocused, isPlaced: true })),
  }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'current-session' }))
  on('session.root', () => ({ value: '/work/app' }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.scroll', () => ({}))
  on('ui.focus', { plugin: '*' }, () => ({}))
}

const memoryStore = (on: On, entries: Record<string, unknown>) => {
  on('store.get', (_, e) => ({ value: entries[e.key] }))
  on('store.set', (_, e) => {
    entries[e.key] = JSON.parse(JSON.stringify(e.value))

    return { value: undefined }
  })

  return entries
}

test('pressing a pin shows it in the same pane, and unpin removes it', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, { pins: [storedPin] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  expect((await pane.find({ key: 'a1' }))?.text).toMatch(/Deploy checklist/)
  await pane.press({ key: 'a1' })
  expect((await pane.find({ type: 'Markdown' }))?.text).toMatch(/run migrations/)

  await pane.press({ key: 'back' })
  expect(await pane.find({ type: 'Markdown' })).toBeUndefined()

  await pane.press({ key: 'a1' })
  await pane.press({ key: 'unpin' })
  expect(store.pins).toEqual([])
  expect((await pane.find({ type: 'Text', text: /nothing pinned yet/ }))?.text).toBe('⁂ nothing pinned yet')
  await pane.unmount()
})

test('commands run at once mid-turn and print nothing to the thread', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(registered).toEqual([
    { name: 'pin', immediate: true },
    { name: 'pins', immediate: true },
    { name: 'unpin', immediate: true },
  ])
  expect((await $.command.run({ command: 'pins', args: '', ...typedFrom })).text).toBeUndefined()
})

test('r in the pane, /pins and focusing the pane pick up pins saved by another session', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, {})

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /nothing pinned yet/ })).toBeDefined()

  store.pins = [{ ...storedPin, id: 'c3', title: 'From elsewhere' }]
  await pane.press({ key: 'refresh' })
  expect((await pane.find({ key: 'c3' }))?.text).toMatch(/From elsewhere/)
  expect(toasts.at(-1)).toBe('refreshed (1 saved)')

  store.pins = [storedPin]
  await $.command.run({ command: 'pins', args: '', ...typedFrom })
  expect(await pane.find({ key: 'c3' })).toBeUndefined()

  store.pins = [{ ...storedPin, id: 'd4', title: 'Later' }, storedPin]
  await $.ui.focus({ component: 'Pane', requestId: 'pins', plugin: 'pins', element: 'a1', origin: { kind: 'person' } })
  expect((await pane.find({ key: 'd4' }))?.text).toMatch(/Later/)
  await pane.unmount()
})

test('/unpin removes by number or all', async ($, on) => {
  engineBeneath(on)
  const second = { ...storedPin, id: 'b2', title: 'Second' }
  const store = memoryStore(on, { pins: [storedPin, second] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect((await $.command.run({ command: 'unpin', args: '5', ...typedFrom })).text).toBeUndefined()
  expect(toasts.at(-1)).toMatch(/No pin #5/)
  await $.command.run({ command: 'unpin', args: '', ...typedFrom })
  expect(toasts.at(-1)).toMatch(/Usage/)
  await $.command.run({ command: 'unpin', args: '1', ...typedFrom })
  expect(toasts.at(-1)).toMatch(/Deploy checklist/)
  expect(store.pins).toEqual([second])
  await $.command.run({ command: 'unpin', args: 'all', ...typedFrom })
  expect(store.pins).toEqual([])
})

test('/pin saves the last reply when nothing is selected', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, {})
  mock.clock(on, { now: 1000 })
  on('ui.selection', () => ({ value: undefined }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'how do I deploy?', toolUses: [] },
      { role: 'assistant', text: '**Step one:** run migrations', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [] },
    ],
  }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const { text } = await $.command.run({ command: 'pin', args: '', ...typedFrom })

  expect(text).toBeUndefined()
  expect(toasts.at(-1)).toBe('pinned ¶ "Step one: run migrations" (1)')
  const pins = store.pins as { text: string; source: string }[]
  expect(pins[0]?.text).toBe('**Step one:** run migrations')
  expect(pins[0]?.source).toBe('reply')
})

test('/pin prefers the selection and takes a title', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, { pins: [storedPin] })
  mock.clock(on, { now: 2000 })
  on('ui.selection', () => ({ value: { text: 'bundle exec rspec spec/models' } }))
  on('session.messages', () => ({ value: [] }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'pin', args: 'spec cmd', ...typedFrom })

  const pins = store.pins as { title: string; source: string }[]
  expect(pins.map(pin => pin.title)).toEqual(['spec cmd', 'Deploy checklist'])
  expect(pins[0]?.source).toBe('selection')
})

test('/pin keeps the markdown and links behind a selection', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, {})
  mock.clock(on, { now: 3000 })
  on('ui.selection', () => ({
    value: { text: 'Existing options:\n• claude-pin pins whole sessions.\n• Bookmarks app' },
  }))
  on('session.messages', () => ({
    value: [
      {
        role: 'assistant',
        text: 'Intro line\n\n**Existing options:**\n- [claude-pin](https://example.com/pin) pins whole sessions.\n- [Bookmarks](https://example.com/b) app\n\nOutro',
        toolUses: [],
      },
    ],
  }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'pin', args: '', ...typedFrom })

  const pins = store.pins as { text: string }[]
  expect(pins[0]?.text).toBe(
    '**Existing options:**\n- [claude-pin](https://example.com/pin) pins whole sessions.\n- [Bookmarks](https://example.com/b) app',
  )
})

test('a link press in a pin opens it in the browser', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [{ ...storedPin, text: 'See [docs](https://example.com/docs)' }] })
  const opened: string[][] = []
  on('process.run', (_, e) => {
    opened.push([...e.argv])

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  await pane.press({ key: 'body-0', link: { href: 'https://example.com/docs' } })
  await pane.unmount()

  expect(opened).toEqual([['open', 'https://example.com/docs']])
})

test('d removes the focused pin from the list', async ($, on) => {
  engineBeneath(on)
  const second = { ...storedPin, id: 'b2', title: 'Second' }
  const store = memoryStore(on, { pins: [storedPin, second] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })

  await $.ui.focus({
    component: 'Pane',
    requestId: 'pins',
    plugin: 'pins',
    element: 'b2',
    origin: { kind: 'person' },
  })
  await pane.press({ key: 'remove-focused' })
  expect(store.pins).toEqual([storedPin])
  expect(await pane.find({ key: 'b2' })).toBeUndefined()
  await pane.unmount()
})

test('/pin records the session, its name and the project it came from', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, {})
  mock.clock(on, { now: 4000 })
  on('ui.selection', () => ({ value: undefined }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'hello', toolUses: [] }] }))
  const transcriptPath = '/home/me/.claude/projects/-work-app/current-session.jsonl'
  const titleLines = [
    '{"type":"ai-title","aiTitle":"auto title","sessionId":"current-session"}',
    '{"type":"custom-title","customTitle":"Old name","sessionId":"current-session"}',
    '{"type":"custom-title","customTitle":"Deploy work","sessionId":"current-session"}',
  ]
    .map(line => `${transcriptPath}:${line}`)
    .join('\n')
  on('process.run', (_, e) => {
    const stdout = e.argv[0] === 'find' ? `${transcriptPath}\n` : e.argv.includes(transcriptPath) ? titleLines : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'pin', args: '', ...typedFrom })

  const pins = store.pins as { id: string; sessionId: string; sessionName: string; projectRoot: string }[]
  expect(pins[0]?.sessionId).toBe('current-session')
  expect(pins[0]?.sessionName).toBe('Deploy work')
  expect(pins[0]?.projectRoot).toBe('/work/app')

  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: pins[0]?.id ?? '' })
  expect(await pane.find({ type: 'Text', text: /Deploy work · app/ })).toBeDefined()
  expect(await pane.find({ key: 'session' })).toBeUndefined()
  await pane.unmount()
})

test('/pins only opens and focuses the pane, and a closed pane stays closed', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, { pins: [storedPin] })
  mock.clock(on, { now: 5000 })
  on('ui.selection', () => ({ value: undefined }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'hello', toolUses: [] }] }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(openPanes.has('pins')).toBe(true)
  expect(paneFocus.isFocused).toBe(false)

  paneFocus.canTakeFocus = false
  await $.command.run({ command: 'pins', args: '', ...typedFrom })
  expect(openPanes.has('pins')).toBe(true)
  expect(toasts.at(-1)).toMatch(/Clear the input/)

  paneFocus.canTakeFocus = true
  await $.command.run({ command: 'pins', args: '', ...typedFrom })
  expect(openPanes.has('pins')).toBe(true)
  expect(paneFocus.isFocused).toBe(true)

  await $.command.run({ command: 'pins', args: '', ...typedFrom })
  expect(openPanes.has('pins')).toBe(true)
  expect(paneFocus.isFocused).toBe(true)

  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'close' })
  expect(openPanes.has('pins')).toBe(false)
  expect(store.paneHidden).toBe(true)
  await pane.unmount()

  await $.command.run({ command: 'pin', args: '', ...typedFrom })
  expect(openPanes.has('pins')).toBe(false)

  await $.command.run({ command: 'pins', args: '', ...typedFrom })
  expect(openPanes.has('pins')).toBe(true)
  expect(store.paneHidden).toBe(false)
})

test('r picks up a session renamed after pinning, and names older pins', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, {
    pins: [
      { ...storedPin, id: 'a1', sessionId: 'first', sessionName: 'Old name' },
      { ...storedPin, id: 'b2', sessionId: 'second' },
      { ...storedPin, id: 'c3' },
    ],
  })
  const transcripts: Record<string, string[]> = {
    '/home/me/.claude/projects/-work-app/first.jsonl': [
      '{"type":"ai-title","aiTitle":"auto","sessionId":"first"}',
      '{"type":"custom-title","customTitle":"Renamed","sessionId":"first"}',
    ],
    '/home/me/.claude/projects/-work-other/second.jsonl': ['{"type":"agent-name","agentName":"job name","sessionId":"second"}'],
  }
  const runs: string[][] = []
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const stdout =
      e.argv[0] === 'find'
        ? Object.keys(transcripts).join('\n')
        : Object.entries(transcripts)
            .filter(([path]) => e.argv.includes(path))
            .flatMap(([path, lines]) => lines.map(line => `${path}:${line}`))
            .join('\n')

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'refresh' })
  await pane.unmount()

  const pins = store.pins as { id: string; sessionName?: string }[]
  expect(pins.map(pin => pin.sessionName)).toEqual(['Renamed', 'job name', undefined])
  expect(toasts.at(-1)).toBe('refreshed (3 saved, 2 session names updated)')
  expect(runs.map(argv => argv[0])).toEqual(['find', 'grep'])
})

const wideTable = [
  'Before the table.',
  '',
  '| Name | What it does |',
  '| --- | --- |',
  '| `deploy` | Runs the **full** deploy checklist against production |',
  '',
  'After the table.',
].join('\n')

test('a table wider than the pane is redrawn to fit, its cells wrapped', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [{ ...storedPin, text: wideTable }] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, props: { ...paneProps('Pins'), bodyColumns: 40 }, surface: 'terminal' })
  await pane.press({ key: 'a1' })

  expect((await pane.find({ key: 'body-0' }))?.text).toMatch(/Before the table/)
  expect((await pane.find({ key: 'body-2' }))?.text).toMatch(/After the table/)
  expect(await pane.find({ key: 'table-1' })).toBeDefined()
  expect(await pane.find({ key: 'body-1' })).toBeUndefined()
  const top = (await pane.find({ type: 'Text', text: /^┌/ }))?.text ?? ''
  expect(top.length).toBe(38)
  expect((await pane.find({ type: 'Text', text: /│ deploy/ }))?.text).toBe('│ deploy │ Runs the full deploy      │')
  await pane.unmount()
})

test('a table that fits the pane draws as it is', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [{ ...storedPin, text: wideTable }] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, props: { ...paneProps('Pins'), bodyColumns: 120 }, surface: 'terminal' })
  await pane.press({ key: 'a1' })

  expect(await pane.find({ key: 'table-1' })).toBeUndefined()
  expect((await pane.find({ key: 'body-1' }))?.text).toMatch(/Runs the/)
  await pane.unmount()
})

test('expand asks for the whole window, and a full pane hides it', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  placements.length = 0
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  expect((await pane.find({ key: 'expand' }))?.props.hotkey).toBe('e')
  await pane.press({ key: 'expand' })
  expect(placements).toEqual(['full'])
  await pane.unmount()

  const full = await $.ui.mount({ ...LIST, props: { ...paneProps('Pins'), placement: 'full' }, surface: 'terminal' })
  expect(await full.find({ key: 'expand' })).toBeUndefined()
  await full.unmount()
})

const machine = (sysname: string) => ({
  sysname,
  release: '1',
  machine: 'arm64',
  packageManagers: [],
  runtimes: [],
})

const markdownSetup = (on: On, sysname: string, failing: string[] = []) => {
  const files: Record<string, string> = {}
  const ran: string[][] = []
  on('session.machine', () => ({ value: machine(sysname) }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data/my pins' } }))
  on('fs.write', (_, e) => {
    const isSet = !(e.path in files)
    if (isSet) files[e.path] = e.text

    return { value: { isSet, version: 1 } }
  })
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    const exitCode = failing.includes(e.argv[0] ?? '') ? 1 : 0

    return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  return { files, ran }
}

const path = '/data/my pins/markdown/deploy-checklist-a1.md'

test('o saves a pin as a .md file once and shows it in Finder', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  const { files, ran } = markdownSetup(on, 'Darwin')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  expect((await pane.find({ key: 'open-md' }))?.text).toMatch(/open as \.md/)

  await pane.press({ key: 'open-md' })
  expect(files[path]).toBe(`${storedPin.text}\n`)
  files[path] = 'edited in the IDE'
  await pane.press({ key: 'open-md' })
  await pane.unmount()

  expect(files).toEqual({ [path]: 'edited in the IDE' })
  expect(ran).toEqual([
    ['open', '-R', path],
    ['open', '-R', path],
  ])
  expect(toasts.at(-1)).toBe(`saved ↓ ${path}`)
})

test('o selects the file in Explorer on Windows', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  const { ran } = markdownSetup(on, 'Windows_NT', ['explorer.exe'])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  await pane.press({ key: 'open-md' })
  await pane.unmount()

  expect(ran).toEqual([['explorer.exe', '/select,\\data\\my pins\\markdown\\deploy-checklist-a1.md']])
  expect(toasts.at(-1)).toBe(`saved ↓ ${path}`)
})

test('o asks the Linux file manager to select the file, else opens its folder', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  const { ran } = markdownSetup(on, 'Linux', ['dbus-send'])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  await pane.press({ key: 'open-md' })
  await pane.unmount()

  expect(ran.map(argv => argv[0])).toEqual(['dbus-send', 'xdg-open'])
  expect(ran[0]).toContain('array:string:file:///data/my%20pins/markdown/deploy-checklist-a1.md')
  expect(ran[1]).toEqual(['xdg-open', '/data/my pins/markdown'])
})

test('n renames an open pin, and a blank or unchanged title keeps it', async ($, on) => {
  engineBeneath(on)
  const store = memoryStore(on, { pins: [storedPin] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  expect((await pane.find({ key: 'rename-viewed' }))?.props.hotkey).toBe('n')
  await pane.press({ key: 'rename-viewed' })
  expect((await pane.find({ key: 'rename' }))?.props.value).toBe('Deploy checklist')
  await pane.input({ key: 'rename', text: '   ' })
  expect(await pane.find({ key: 'rename' })).toBeUndefined()
  expect((store.pins as { title: string }[])[0]?.title).toBe('Deploy checklist')

  await pane.press({ key: 'rename-viewed' })
  await pane.input({ key: 'rename', text: '  Release   steps ' })
  expect((store.pins as { title: string }[])[0]?.title).toBe('Release steps')
  expect(toasts).toContain('renamed ✎ "Release steps"')
  expect(await pane.find({ type: 'Text', text: /Release steps/ })).toBeDefined()
  await pane.unmount()
})

test('n in the list renames the focused pin in place', async ($, on) => {
  engineBeneath(on)
  const second = { ...storedPin, id: 'b2', title: 'Second' }
  const store = memoryStore(on, { pins: [storedPin, second] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'rename-focused' })
  expect(toasts).toContain('Move to a pin with the arrow keys first.')

  await $.ui.focus({ component: 'Pane', requestId: 'pins', plugin: 'pins', element: 'b2', origin: { kind: 'person' } })
  await pane.press({ key: 'rename-focused' })
  expect(await pane.find({ key: 'b2' })).toBeUndefined()
  await pane.input({ key: 'rename', text: 'Rollback plan' })
  expect(store.pins).toEqual([storedPin, { ...second, title: 'Rollback plan' }])
  expect((await pane.find({ key: 'b2' }))?.text).toContain('Rollback plan')
  await pane.unmount()
})

test('a puts a pin reference at the top of the prompt, and docks a full pane', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  const prompt = { text: '' }
  const fills: { decorations?: { start: number; end: number }[] }[] = []
  on('prompt.read', () => ({ value: { text: prompt.text, cursor: prompt.text.length } }))
  on('prompt.fill', (_, e) => {
    prompt.text = e.text
    fills.push({ decorations: e.decorations?.map(({ start, end }) => ({ start, end })) })

    return { isFilled: true, text: prompt.text }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  placements.length = 0
  const full = await $.ui.mount({ ...LIST, props: { ...paneProps('Pins'), placement: 'full' }, surface: 'terminal' })
  await full.press({ key: 'a1' })
  expect((await full.find({ key: 'chat-viewed' }))?.props.hotkey).toBe('a')
  await full.press({ key: 'chat-viewed' })
  expect(prompt.text).toBe('[Pin: Deploy checklist #a1] ')
  expect(fills[0]?.decorations).toEqual([{ start: 0, end: 27 }])
  expect(placements).toEqual([undefined])
  await full.unmount()

  prompt.text = '[Pin: Old name #a1] Why this order?'
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'chat-viewed' })
  expect(prompt.text).toBe('[Pin: Old name #a1] Why this order?')
  await pane.unmount()

  prompt.text = 'Why this order?'
  const docked = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await docked.press({ key: 'chat-viewed' })
  expect(prompt.text).toBe('[Pin: Deploy checklist #a1] Why this order?')
  await docked.unmount()
})

test('a referenced pin reaches the model by its id, even after a rename', async ($, on) => {
  engineBeneath(on)
  const second = { ...storedPin, id: 'b2', title: 'Rollback [draft]', text: 'Revert the tag.' }
  memoryStore(on, { pins: [storedPin, second] })
  const submitted: { text: string; context?: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ text: e.text, context: e.context })

    return { text: e.text }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const typed = { wait: false, origin: { kind: 'composer' } } as const
  await $.prompt.submit({ ...typed, text: '[Pin: Deploy steps #a1] [Pin: Rollback (draft) #b2] [Pin: Deploy steps #a1] Why?' })
  await $.prompt.submit({ ...typed, text: 'No pins here' })
  await $.prompt.submit({ ...typed, text: '[Pin: Deleted long ago #zz9] [Pin: Deploy checklist] still fine' })

  expect(submitted[0]?.text).toBe('[Pin: Deploy steps #a1] [Pin: Rollback (draft) #b2] [Pin: Deploy steps #a1] Why?')
  expect(submitted[0]?.context).toEqual([
    'From the pinned notes: the prompt refers to this note as [Pin: Deploy steps #a1]. Read it as reference material and answer the prompt itself.\n<pinned-note title="Deploy checklist">\n## Deploy checklist\n\n- run migrations\n</pinned-note>',
    'From the pinned notes: the prompt refers to this note as [Pin: Rollback (draft) #b2]. Read it as reference material and answer the prompt itself.\n<pinned-note title="Rollback (draft)">\nRevert the tag.\n</pinned-note>',
  ])
  expect(submitted[1]?.context).toBeUndefined()
  expect(submitted[2]?.context).toBeUndefined()
})

test('a says why when the prompt cannot take the pin', async ($, on) => {
  engineBeneath(on)
  memoryStore(on, { pins: [storedPin] })
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('prompt.fill', () => ({ isFilled: false, text: '' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pane = await $.ui.mount({ ...LIST, surface: 'terminal' })
  await pane.press({ key: 'a1' })
  await pane.press({ key: 'chat-viewed' })
  expect(toasts).toContain('Could not reach the prompt.')
  await pane.unmount()
})
