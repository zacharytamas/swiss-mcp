import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Script } from 'node:vm'
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Layer,
  Schema,
  Sink,
  Stream,
} from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { failureOf, requestOnce } from '../scripts/mcp-client.ts'
import { OmniFocusTimedOut } from './omnifocus-errors.ts'
import {
  JXA,
  OmniFocus,
  OmniFocusToolkit,
  OmniFocusToolkitLive,
} from './omnifocus.ts'

const bytes = (value: string) => Stream.succeed(new TextEncoder().encode(value))

const handle = (
  stdout: string,
  exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: bytes(stdout),
    stderr: bytes(''),
    all: bytes(stdout),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  })

// Every run echoes its source back as a JSON string after a short wait, recording what it was given and how many
// runs overlapped.
const slowEcho = () => {
  const spawned: { args: readonly string[]; stdin: unknown }[] = []
  let running = 0
  let mostAtOnce = 0
  const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* spawn() {
        if (!ChildProcess.isStandardCommand(command)) {
          return yield* Effect.die('piped command')
        }
        spawned.push({ args: command.args, stdin: command.options.stdin })
        running += 1
        mostAtOnce = Math.max(mostAtOnce, running)
        const done = Effect.sleep('20 millis').pipe(
          Effect.andThen(
            Effect.sync(() => {
              running -= 1
              return ChildProcessSpawner.ExitCode(0)
            })
          )
        )
        return handle(JSON.stringify(command.args.at(-1)), done)
      })
    )
  )
  return { spawned, mostAtOnce: () => mostAtOnce, layer }
}

// A run that never exits until its scope closes, which marks it killed.
const hanging = () => {
  let killed = false
  const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make(() =>
      Effect.gen(function* spawn() {
        const done = yield* Deferred.make<number>()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            killed = true
          }).pipe(Effect.andThen(Deferred.succeed(done, 143)))
        )
        return handle(
          '',
          Effect.map(Deferred.await(done), ChildProcessSpawner.ExitCode)
        )
      })
    )
  )
  return { killed: () => killed, layer }
}

const runWith = async <A, E>(
  layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>,
  effect: Effect.Effect<A, E, OmniFocus>
) =>
  await Effect.runPromiseExit(
    effect.pipe(Effect.provide(OmniFocus.layer.pipe(Layer.provide(layer))))
  )

describe('OmniFocus.evaluate', () => {
  test('hands the source to OmniFocus through osascript as one argument, with stdin closed', async () => {
    const cli = slowEcho()

    const exit = await runWith(
      cli.layer,
      OmniFocus.use((of) => of.evaluate('echo', 'say "hi"\n', Schema.String))
    )

    expect(exit).toEqual(Exit.succeed('say "hi"\n'))
    expect(cli.spawned).toEqual([
      {
        args: ['-l', 'JavaScript', '-e', JXA, 'say "hi"\n'],
        stdin: 'ignore',
      },
    ])
  })

  test('runs one call at a time', async () => {
    const cli = slowEcho()

    const exit = await runWith(
      cli.layer,
      OmniFocus.use((of) =>
        Effect.forEach(
          ['a', 'b', 'c'],
          (s) => of.evaluate('echo', s, Schema.String),
          { concurrency: 'unbounded' }
        )
      )
    )

    expect(exit).toEqual(Exit.succeed(['a', 'b', 'c']))
    expect(cli.mostAtOnce()).toBe(1)
  })

  test('gives up after the timeout, kills osascript, and warns the call may still have run', async () => {
    const cli = hanging()

    const exit = await runWith(
      cli.layer,
      OmniFocus.use((of) =>
        of.evaluate('snapshot', 'x', Schema.String, '20 millis')
      )
    )

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(
      new OmniFocusTimedOut({
        timeoutMs: 20,
        message:
          'OmniFocus snapshot timed out after 20 ms. It may still have run, so do not retry blindly. A pending macOS Automation permission prompt is the usual cause.',
      })
    )
    expect(cli.killed()).toBe(true)
  })
})

describe('completion followup failure boundary', () => {
  test.each(['defect', 'interruption'])(
    'does not turn a read %s into successful completion output',
    async (kind) => {
      const operations: string[] = []
      const receipt = { results: [] }
      const native = Layer.succeed(OmniFocus)({
        evaluate: (operation, _source, output) => {
          operations.push(operation)
          if (operations.length === 1) {
            return Schema.decodeEffect(output)(receipt).pipe(Effect.orDie)
          }
          return kind === 'defect'
            ? Effect.die('read defect')
            : Effect.interrupt
        },
      })
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* exit() {
            const toolkit = yield* OmniFocusToolkit
            const stream = yield* toolkit.handle('omnifocus_complete_tasks', {
              tasks: [{ id: 't1' }],
              returnList: { type: 'tag', selector: 'Home' },
            })
            return yield* Stream.runCollect(stream)
          })
        ).pipe(Effect.provide(OmniFocusToolkitLive.pipe(Layer.provide(native))))
      )
      expect(operations).toEqual(['complete tasks', 'find tasks'])
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(
          kind === 'defect'
            ? Cause.hasDies(exit.cause)
            : Cause.hasInterrupts(exit.cause)
        ).toBe(true)
      }
    }
  )
})

let dir = ''

// A stand-in for /usr/bin/osascript: records its flags, the JXA and the OmniJS source it was given, then answers with
// $dir/reply on stdout, $dir/stderr on stderr and the exit code in $dir/exit.
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'swiss-fake-osascript-'))
  await Bun.write(
    path.join(dir, 'osascript'),
    `#!/bin/sh
printf '%s ' "$1" "$2" "$3" > "${dir}/flags"
printf '%s' "$4" > "${dir}/jxa"
printf '%s' "$5" > "${dir}/source.js"
count=$(cat "${dir}/count")
count=$((count + 1))
printf '%s' "$count" > "${dir}/count"
cp "${dir}/source.js" "${dir}/source-$count.js"
if [ -f "${dir}/answer-$count" ]; then
  sleep "$(cat "${dir}/delay-$count")"
  cat "${dir}/stderr-$count" >&2
  cat "${dir}/answer-$count"
  exit "$(cat "${dir}/exit-$count")"
fi
cat "${dir}/stderr" >&2
cat "${dir}/reply"
exit "$(cat "${dir}/exit")"
`
  )
  await chmod(path.join(dir, 'osascript'), 0o755)
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

interface Answer {
  reply?: string
  stderr?: string
  exit?: number
  delay?: number
}

const request = async (
  method: string,
  params: object,
  {
    reply = '{}',
    stderr = '',
    exit = 0,
    answers = [],
  }: Answer & { answers?: readonly Answer[] } = {}
) => {
  await Bun.write(path.join(dir, 'count'), '0')
  await Promise.all(
    [...new Bun.Glob('{answer,delay,stderr,exit,source}-*').scanSync(dir)].map(
      async (entry) => {
        await rm(path.join(dir, entry))
      }
    )
  )
  await Promise.all(
    answers.flatMap((answer, i) => [
      Bun.write(path.join(dir, `answer-${i + 1}`), answer.reply ?? '{}'),
      Bun.write(path.join(dir, `stderr-${i + 1}`), answer.stderr ?? ''),
      Bun.write(path.join(dir, `exit-${i + 1}`), String(answer.exit ?? 0)),
      Bun.write(path.join(dir, `delay-${i + 1}`), String(answer.delay ?? 0)),
    ])
  )
  await Bun.write(path.join(dir, 'reply'), reply)
  await Bun.write(path.join(dir, 'stderr'), stderr)
  await Bun.write(path.join(dir, 'exit'), String(exit))
  await rm(path.join(dir, 'source.js'), { force: true })
  return await requestOnce(method, params, {
    protocolVersion: '2025-11-25',
    env: { ...process.env, SWISS_OSASCRIPT_BIN: path.join(dir, 'osascript') },
  })
}

const callTool = async (
  name: string,
  args: object,
  answer: Answer & { answers?: readonly Answer[] } = {}
) => await request('tools/call', { name, arguments: args }, answer)

// The OmniJS program OmniFocus would have run, and the arguments it carries on its second-to-last line.
const sent = async () => {
  const source = await Bun.file(path.join(dir, 'source.js')).text()
  const args: unknown = JSON.parse(source.split('\n').at(-2) ?? '')
  return { source, args }
}

const invocations = async () => {
  const count = Number(await Bun.file(path.join(dir, 'count')).text())
  return await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const source = await Bun.file(path.join(dir, `source-${i + 1}.js`)).text()
      const args: unknown = JSON.parse(source.split('\n').at(-2) ?? '')
      return { source, args }
    })
  )
}

// bun-types types asymmetric matchers as `any`; held as unknown they do not trip the unsafe-any lint rules.
const anyString: unknown = expect.any(String)

const failure = (reply: Awaited<ReturnType<typeof callTool>>) => {
  expect(reply.result?.isError).toBe(true)
  return failureOf(reply.result)
}

const task = (id: string, name: string, status: string, tags: string[]) => ({
  id,
  name,
  note: '',
  status,
  deferDate: null,
  dueDate: null,
  plannedDate: null,
  tags,
  project: null,
  repeat: null,
})
const MORNING_TASK = task('t1', 'Stretch', 'Available', ['Slot/Morning'])
const HOME_TASKS = [
  task('t2', 'Fix the gate', 'Blocked', ['Home']),
  task('t3', 'Water plants', 'Next', ['Home']),
]
const perspective = (id: string, name: string, rules: unknown) => ({
  id,
  name,
  rules,
  aggregation: 'all',
})
const PERSPECTIVES = [
  perspective('p1', 'Morning', [
    { actionAvailability: 'available' },
    { actionHasAnyOfTags: ['slot'] },
  ]),
  perspective('p2', 'Home', [
    { actionAvailability: 'remaining' },
    { actionHasAnyOfTags: ['home'] },
  ]),
  perspective('p3', 'Completed', [{ actionAvailability: 'completed' }]),
  perspective('p4', 'Twice', [{ actionAvailability: 'available' }]),
  perspective('p5', 'Twice', [{ actionAvailability: 'remaining' }]),
]
const TAG_TREE = [
  { id: 'slot', name: 'Slot', parentId: null },
  { id: 'morning', name: 'Morning', parentId: 'slot' },
  { id: 'home', name: 'Home', parentId: null },
]
const SNAPSHOT = JSON.stringify({
  tags: TAG_TREE,
  tasks: [
    { ...MORNING_TASK, tagIds: ['morning'] },
    ...HOME_TASKS.map((t) => ({ ...t, tagIds: ['home'] })),
  ].map((t) => ({ ...t, leaf: true, effectiveDeferDate: null })),
  perspectives: PERSPECTIVES,
})

const strange = `Call "Dad" about Zoë's \\ backslash\nsecond line 🎉`

const scheduled = (id: string, predecessorIds: string[]) => ({
  id,
  name: id,
  completionToken: 'from-snapshot',
  kind: 'action',
  tagIds: ['morning'],
  projectId: null,
  flagged: false,
  effectiveFlagged: true,
  plannedDate: '2026-11-01T09:00:00.000Z',
  repeat: {
    rule: 'FREQ=DAILY',
    schedule: 'regularly',
    anchor: 'plannedDate',
    catchUp: false,
  },
  estimatedMinutes: null,
  effectiveDeferDate: '2026-11-02T06:00:00.000Z',
  effectiveDueDate: null,
  predecessorIds,
  availability: { blocked: false, reasons: [] },
})

describe('OmniFocus tools over MCP', () => {
  test('tools/list marks what each tool does and tells clients the local date format', async () => {
    const reply = await request('tools/list', {})
    const tools = (reply.result?.tools ?? []).filter((t) =>
      t.name.startsWith('omnifocus_')
    )

    expect(
      tools.map((t) => [
        t.name,
        t.annotations?.readOnlyHint,
        t.annotations?.destructiveHint,
        JSON.stringify(t.inputSchema).includes('YYYY-MM-DD HH:mm'),
      ])
    ).toEqual([
      ['omnifocus_list_perspectives', true, false, false],
      ['omnifocus_perspective_tasks', true, false, false],
      ['omnifocus_find_tasks', true, false, false],
      ['omnifocus_schedule_snapshot', true, false, false],
      ['omnifocus_list_tags', true, false, false],
      ['omnifocus_list_projects', true, false, false],
      ['omnifocus_create_tag', false, false, false],
      ['omnifocus_create_project', false, false, false],
      ['omnifocus_create_task', false, false, true],
      ['omnifocus_update_task', false, true, true],
      ['omnifocus_complete_scheduled_task', false, true, false],
      ['omnifocus_complete_tasks', false, true, true],
      ['omnifocus_drop_tasks', false, true, false],
    ])
  })

  test('omnifocus_list_perspectives says which perspectives are supported and why not', async () => {
    const reply = await callTool(
      'omnifocus_list_perspectives',
      {},
      { reply: JSON.stringify({ tags: TAG_TREE, perspectives: PERSPECTIVES }) }
    )

    expect(reply.result?.structuredContent).toEqual({
      perspectives: [
        { id: 'p1', name: 'Morning', supported: true },
        { id: 'p2', name: 'Home', supported: true },
        {
          id: 'p3',
          name: 'Completed',
          supported: false,
          unsupportedReason:
            'rule actionAvailability: "completed" is not supported',
        },
        { id: 'p4', name: 'Twice', supported: true },
        { id: 'p5', name: 'Twice', supported: true },
      ],
    })
  })

  test("omnifocus_perspective_tasks returns the perspective's tasks in snapshot order, in the task shape", async () => {
    const morning = await callTool(
      'omnifocus_perspective_tasks',
      { perspective: 'Morning' },
      { reply: SNAPSHOT }
    )
    const home = await callTool(
      'omnifocus_perspective_tasks',
      { perspective: 'Home' },
      { reply: SNAPSHOT }
    )

    expect(morning.result?.structuredContent).toEqual({
      perspective: 'Morning',
      tasks: [MORNING_TASK],
    })
    expect(home.result?.structuredContent?.tasks).toEqual(HOME_TASKS)
  })

  test.each([
    ['Nope', 'OmniFocusPerspectiveNotFound', 'No OmniFocus custom perspective'],
    [
      'Twice',
      'OmniFocusPerspectiveAmbiguous',
      '2 OmniFocus custom perspectives',
    ],
    [
      'Completed',
      'OmniFocusPerspectiveUnsupported',
      'rule actionAvailability: "completed" is not supported',
    ],
  ])('the perspective %s is %s', async (name, error, message) => {
    const reply = await callTool(
      'omnifocus_perspective_tasks',
      { perspective: name },
      { reply: SNAPSHOT }
    )

    const { error: tag, message: text } = failure(reply)
    expect(tag).toBe(error)
    expect(text).toContain(message)
  })

  test('omnifocus_find_tasks sends what to match and how many to list, and returns what OmniFocus found', async () => {
    const reply = await callTool(
      'omnifocus_find_tasks',
      { text: 'ella', tag: 'Slot', project: null },
      { reply: JSON.stringify({ tasks: [MORNING_TASK], omitted: 0 }) }
    )

    const { args } = await sent()
    expect(args).toEqual({
      text: 'ella',
      tag: 'Slot',
      limit: 100,
    })
    expect(reply.result?.structuredContent).toEqual({
      tasks: [MORNING_TASK],
      omitted: 0,
    })
  })

  test('passes the opaque token through to one guarded completion script', async () => {
    const input = { id: 'a', completionToken: strange }
    const result = { id: 'a', outcome: 'changed' }
    const reply = await callTool('omnifocus_complete_scheduled_task', input, {
      reply: JSON.stringify(result),
    })
    const { args } = await sent()
    expect(args).toEqual(input)
    expect(reply.result?.structuredContent).toEqual(result)
  })

  test('omnifocus_schedule_snapshot sends what to track and returns the snapshot OmniFocus answered', async () => {
    const snapshot = {
      tags: TAG_TREE.map(({ id, parentId }) => ({ id, parentId })),
      tasks: [scheduled('t1', []), scheduled('t2', ['t1'])],
      tracked: [],
    }

    const all = await callTool(
      'omnifocus_schedule_snapshot',
      {},
      { reply: JSON.stringify(snapshot) }
    )
    const { args: plainArgs } = await sent()
    expect(plainArgs).toEqual({})
    expect(all.result?.structuredContent).toEqual(snapshot)

    const tracked = [
      { id: 't1', status: 'open' },
      { id: 'gone', status: 'notFound' },
    ]
    const withTracked = await callTool(
      'omnifocus_schedule_snapshot',
      { trackedTaskIds: ['t1', 'gone'] },
      { reply: JSON.stringify({ ...snapshot, tracked }) }
    )
    const { args: trackedArgs } = await sent()
    expect(trackedArgs).toEqual({ trackedTaskIds: ['t1', 'gone'] })
    expect(withTracked.result?.structuredContent).toEqual({
      ...snapshot,
      tracked,
    })
  })

  test('an empty OmniFocus is an empty schedule snapshot, but OmniFocus failing is OmniFocusFailed', async () => {
    const empty = await callTool(
      'omnifocus_schedule_snapshot',
      {},
      { reply: JSON.stringify({ tags: [], tasks: [], tracked: [] }) }
    )
    const failed = await callTool(
      'omnifocus_schedule_snapshot',
      {},
      { stderr: 'Error: OmniFocus gave no sequential flag', exit: 1 }
    )

    expect(empty.result?.isError).toBe(false)
    expect(empty.result?.structuredContent).toEqual({
      tags: [],
      tasks: [],
      tracked: [],
    })
    expect(failure(failed).error).toBe('OmniFocusFailed')
  })

  test.each([
    ['a predecessor that is not listed', ['t1'], ['gone']],
    ['a task listed twice', ['t1', 't1'], []],
  ])(
    'a schedule snapshot with %s is OmniFocusOutputInvalid',
    async (_, ids, predecessorIds) => {
      const tasks = ids.map((id) => ({
        ...scheduled(id, predecessorIds),
        tagIds: [],
      }))

      const reply = await callTool(
        'omnifocus_schedule_snapshot',
        {},
        { reply: JSON.stringify({ tags: [], tasks, tracked: [] }) }
      )

      expect(failure(reply).error).toBe('OmniFocusOutputInvalid')
    }
  )

  test.each([
    ['absent inventory', undefined],
    ['unlisted direct tag', []],
    ['missing parent', [{ id: 'morning', parentId: 'slot' }]],
    ['cycle', [{ id: 'morning', parentId: 'morning' }]],
    [
      'duplicate ID',
      [
        { id: 'morning', parentId: null },
        { id: 'morning', parentId: null },
      ],
    ],
  ])('rejects incomplete schedule tag data (%s)', async (_, tags) => {
    const reply = await callTool(
      'omnifocus_schedule_snapshot',
      {},
      {
        reply: JSON.stringify({
          tags,
          tasks: [scheduled('t1', [])],
          tracked: [],
        }),
      }
    )
    expect(failure(reply).error).toBe('OmniFocusOutputInvalid')
  })

  test('omnifocus_list_projects returns the projects OmniFocus listed', async () => {
    const projects = [
      {
        id: 'p1',
        name: 'Housekeeping',
        path: 'Domestic/Housekeeping',
        status: 'Active',
      },
      { id: 'p2', name: 'Taxes', path: 'Taxes', status: 'Dropped' },
    ]

    const reply = await callTool(
      'omnifocus_list_projects',
      {},
      { reply: JSON.stringify({ projects }) }
    )

    expect(reply.result?.structuredContent).toEqual({ projects })
  })

  test('omnifocus_create_tag and omnifocus_create_project send what to make and say whether they made it', async () => {
    const tag = { id: 'g1', name: 'Run', path: 'Slot/Run', status: 'Active' }
    const madeTag = await callTool(
      'omnifocus_create_tag',
      { name: 'Run', parent: 'Slot' },
      { reply: JSON.stringify({ tag, created: true }) }
    )
    const { args: tagArgs } = await sent()
    expect(tagArgs).toEqual({ name: 'Run', parent: 'Slot' })
    expect(madeTag.result?.structuredContent).toEqual({ tag, created: true })

    const project = { id: 'p9', name: 'Run', path: 'Run', status: 'Active' }
    const madeProject = await callTool(
      'omnifocus_create_project',
      { name: 'Run', folder: null, note: 'n' },
      { reply: JSON.stringify({ project, created: false }) }
    )
    const { args: projectArgs } = await sent()
    expect(projectArgs).toEqual({ name: 'Run', note: 'n' })
    expect(madeProject.result?.structuredContent).toEqual({
      project,
      created: false,
    })
  })

  test('a task name with quotes, a backslash, a newline and emoji reaches OmniFocus intact as JSON', async () => {
    const args = {
      name: strange,
      note: strange,
      project: 'Domestic/Housekeeping',
      tags: ['Slot/Morning', strange],
      deferDate: '2026-10-27',
      repeat: { rule: 'FREQ=DAILY' },
    }
    const created = { ...task('t9', strange, 'Available', []), note: strange }

    const reply = await callTool('omnifocus_create_task', args, {
      reply: JSON.stringify({ task: created }),
    })

    const { source, args: received } = await sent()
    expect(received).toEqual(args)
    expect(() => new Script(source)).not.toThrow()
    expect(await Bun.file(path.join(dir, 'flags')).text()).toBe(
      '-l JavaScript -e '
    )
    expect(await Bun.file(path.join(dir, 'jxa')).text()).toBe(JXA)
    expect(reply.result?.structuredContent).toEqual({ task: created })
  })

  test('omnifocus_update_task sends what to clear by name and leaves out what to keep', async () => {
    await callTool(
      'omnifocus_update_task',
      {
        id: 't1',
        clear: ['deferDate', 'project'],
        repeat: { catchUp: true },
      },
      { reply: JSON.stringify({ task: MORNING_TASK }) }
    )

    const { args } = await sent()
    expect(args).toEqual({
      id: 't1',
      clear: ['deferDate', 'project'],
      repeat: { catchUp: true },
    })
  })

  test('null, which the published schema allows for every optional field, is left out rather than cleared', async () => {
    const reply = await callTool(
      'omnifocus_update_task',
      {
        id: 't1',
        name: null,
        note: 'kept',
        project: null,
        tags: null,
        deferDate: null,
        dueDate: null,
        repeat: { rule: null, schedule: null, anchor: null, catchUp: true },
        clear: null,
      },
      { reply: JSON.stringify({ task: MORNING_TASK }) }
    )

    expect(reply.result?.isError).toBe(false)
    const { args } = await sent()
    expect(args).toEqual({
      id: 't1',
      note: 'kept',
      repeat: { catchUp: true },
    })
  })

  test('a complete sends each task with its deferDate, keeps null as no defer date, and leaves a missing one out', async () => {
    const result = { id: 't1', completed: MORNING_TASK, next: null }

    const reply = await callTool(
      'omnifocus_complete_tasks',
      {
        tasks: [
          { id: 't1', deferDate: null, skip: null },
          { id: 't2', deferDate: '2026-10-27 06:00', skip: true },
          { id: 't3' },
        ],
      },
      { reply: JSON.stringify({ results: [result] }) }
    )

    expect(reply.result?.structuredContent).toEqual({ results: [result] })
    const { args } = await sent()
    expect(args).toEqual({
      tasks: [
        { id: 't1', deferDate: null },
        { id: 't2', deferDate: '2026-10-27 06:00', skip: true },
        { id: 't3' },
      ],
    })
  })

  test.each([undefined, null])(
    'returnList %s preserves the exact completion receipt with one invocation',
    async (returnList) => {
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        {
          tasks: [{ id: 't1' }],
          ...(returnList === undefined ? {} : { returnList }),
        },
        { reply: JSON.stringify(receipt) }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toEqual(receipt)
      const calls = await invocations()
      expect(calls.map((i) => i.args)).toEqual([{ tasks: [{ id: 't1' }] }])
    }
  )

  test.each(['perspective', 'project', 'tag'])(
    'returnList %s completes before a fresh read and echoes its source',
    async (type) => {
      const source = {
        type,
        selector: type === 'perspective' ? 'Home' : strange,
      }
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        {
          tasks: [{ id: 't1' }],
          returnList: source,
        },
        {
          answers: [
            { reply: JSON.stringify(receipt) },
            {
              reply:
                type === 'perspective'
                  ? SNAPSHOT
                  : JSON.stringify({ tasks: HOME_TASKS, omitted: 3 }),
            },
          ],
        }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toEqual({
        ...receipt,
        list: {
          kind: 'success',
          source,
          tasks: HOME_TASKS,
          omitted: type === 'perspective' ? 0 : 3,
        },
      })
      const calls = await invocations()
      expect(calls).toHaveLength(2)
      expect(calls[0]?.args).toEqual({ tasks: [{ id: 't1' }] })
      expect(calls[0]?.source).toContain('markComplete')
      expect(calls[1]?.args).toEqual(
        type === 'perspective' ? {} : { [type]: strange, limit: 100 }
      )
      expect(calls[1]?.source).not.toContain('markComplete')
    }
  )

  test.each([0, 100, 101])(
    'a returned perspective caps %i tasks while standalone remains uncapped',
    async (count) => {
      const expected = Array.from({ length: count }, (_, i) =>
        task(`fresh-${i}`, 'Fresh task', 'Available', ['Home'])
      )
      const tasks = expected.map((t) => ({
        ...t,
        tagIds: ['home'],
        leaf: true,
        effectiveDeferDate: null,
      }))
      const snapshot = JSON.stringify({
        tags: TAG_TREE,
        tasks,
        perspectives: PERSPECTIVES,
      })
      const source = { type: 'perspective', selector: 'Home' }
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        { tasks: [{ id: 't1' }], returnList: source },
        {
          answers: [{ reply: JSON.stringify(receipt) }, { reply: snapshot }],
        }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toEqual({
        ...receipt,
        list: {
          kind: 'success',
          source,
          tasks: expected.slice(0, 100),
          omitted: Math.max(0, count - 100),
        },
      })
      expect(await invocations()).toHaveLength(2)
      const standalone = await callTool(
        'omnifocus_perspective_tasks',
        { perspective: 'Home' },
        { reply: snapshot }
      )
      expect(standalone.result?.structuredContent).toEqual({
        perspective: 'Home',
        tasks: expected,
      })
      expect(await invocations()).toHaveLength(1)
    }
  )

  test.each(['project', 'tag'])(
    'an empty returned %s list is a success',
    async (type) => {
      const source = { type, selector: 'exists but empty' }
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        { tasks: [{ id: 't1' }], returnList: source },
        {
          answers: [
            { reply: JSON.stringify(receipt) },
            { reply: JSON.stringify({ tasks: [], omitted: 0 }) },
          ],
        }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toEqual({
        ...receipt,
        list: { kind: 'success', source, tasks: [], omitted: 0 },
      })
      expect(await invocations()).toHaveLength(2)
    }
  )

  test.each([
    ['Nope', 'OmniFocusPerspectiveNotFound'],
    ['Twice', 'OmniFocusPerspectiveAmbiguous'],
    ['Completed', 'OmniFocusPerspectiveUnsupported'],
  ])(
    'the post-completion perspective %s failure preserves the successful receipt',
    async (selector, error) => {
      const source = { type: 'perspective', selector }
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        { tasks: [{ id: 't1' }], returnList: source },
        {
          answers: [{ reply: JSON.stringify(receipt) }, { reply: SNAPSHOT }],
        }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toMatchObject({
        ...receipt,
        list: { kind: 'failure', source, error, message: anyString },
      })
      expect(await invocations()).toHaveLength(2)
    }
  )

  test.each([
    {
      reply: JSON.stringify({
        _tag: 'OmniFocusProjectNotFound',
        message: 'missing project',
      }),
      type: 'project',
      error: 'OmniFocusProjectNotFound',
    },
    {
      reply: JSON.stringify({
        _tag: 'OmniFocusTagNotFound',
        message: 'missing tag',
      }),
      type: 'tag',
      error: 'OmniFocusTagNotFound',
    },
    { reply: 'not json', type: 'project', error: 'OmniFocusOutputInvalid' },
    { reply: '{}', type: 'tag', error: 'OmniFocusOutputInvalid' },
    {
      stderr: 'read failed',
      exit: 1,
      type: 'project',
      error: 'OmniFocusFailed',
    },
  ])(
    'a failed returned list is nested: $error ($type)',
    async ({ type, error, ...answer }) => {
      const source = { type, selector: 'missing' }
      const receipt = {
        results: [{ id: 't1', completed: MORNING_TASK, next: null }],
      }
      const reply = await callTool(
        'omnifocus_complete_tasks',
        { tasks: [{ id: 't1' }], returnList: source },
        {
          answers: [{ reply: JSON.stringify(receipt) }, answer],
        }
      )
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.structuredContent).toMatchObject({
        ...receipt,
        list: { kind: 'failure', source, error, message: anyString },
      })
      expect(await invocations()).toHaveLength(2)
    }
  )

  test('a returned-list timeout preserves the receipt without retrying completion', async () => {
    const source = { type: 'tag', selector: 'slow' }
    const receipt = {
      results: [{ id: 't1', completed: MORNING_TASK, next: null }],
    }
    const reply = await callTool(
      'omnifocus_complete_tasks',
      { tasks: [{ id: 't1' }], returnList: source },
      {
        answers: [{ reply: JSON.stringify(receipt) }, { delay: 35 }],
      }
    )
    const timedOut: unknown = expect.stringContaining('30000 ms')
    expect(reply.result?.isError).toBe(false)
    expect(reply.result?.structuredContent).toMatchObject({
      ...receipt,
      list: {
        kind: 'failure',
        source,
        error: 'OmniFocusTimedOut',
        message: timedOut,
      },
    })
    expect(await invocations()).toHaveLength(2)
  }, 40_000)

  test.each([
    {
      reply: JSON.stringify({
        _tag: 'OmniFocusTaskNotFound',
        message: 'missing task',
      }),
      error: 'OmniFocusTaskNotFound',
    },
    { reply: 'not json', error: 'OmniFocusOutputInvalid' },
    { reply: '{}', error: 'OmniFocusOutputInvalid' },
    { stderr: 'completion failed', exit: 1, error: 'OmniFocusFailed' },
  ])(
    'a completion failure $error does not read the requested list',
    async ({ error, ...answer }) => {
      const reply = await callTool(
        'omnifocus_complete_tasks',
        {
          tasks: [{ id: 't1' }],
          returnList: { type: 'tag', selector: 'Home' },
        },
        answer
      )
      expect(failure(reply).error).toBe(error)
      expect(await invocations()).toHaveLength(1)
    }
  )

  test('a completion timeout stays top-level and does not read the requested list', async () => {
    const reply = await callTool(
      'omnifocus_complete_tasks',
      { tasks: [{ id: 't1' }], returnList: { type: 'tag', selector: 'Home' } },
      { answers: [{ delay: 35 }] }
    )
    expect(failure(reply).error).toBe('OmniFocusTimedOut')
    expect(await invocations()).toHaveLength(1)
  }, 40_000)

  test.each([
    {},
    { type: 'tag' },
    { selector: 'Home' },
    { type: 'unknown', selector: 'Home' },
    { type: 'project', selector: '' },
    { type: 'tag', selector: null },
    { type: 'perspective', selector: 123 },
  ])(
    'rejects invalid returnList %j before any mutation',
    async (returnList) => {
      const reply = await callTool('omnifocus_complete_tasks', {
        tasks: [{ id: 't1' }],
        returnList,
      })
      expect(reply.error ?? reply.result?.isError).toBeTruthy()
      expect(await invocations()).toHaveLength(0)
    }
  )

  test('a complete with no tasks is rejected before OmniFocus is called', async () => {
    const reply = await callTool('omnifocus_complete_tasks', { tasks: [] })

    expect(reply.error ?? reply.result?.isError).toBeTruthy()
    expect(await Bun.file(path.join(dir, 'source.js')).exists()).toBe(false)
  })

  test('a drop sends the ids as given and returns what OmniFocus stored', async () => {
    const dropped = HOME_TASKS.map((t) => ({ ...t, status: 'Dropped' }))

    const reply = await callTool(
      'omnifocus_drop_tasks',
      { ids: ['t3', 't2'] },
      { reply: JSON.stringify({ tasks: dropped }) }
    )

    const { args } = await sent()
    expect(args).toEqual({ ids: ['t3', 't2'] })
    expect(reply.result?.structuredContent).toEqual({ tasks: dropped })
  })

  test('a drop with no ids is rejected before OmniFocus is called', async () => {
    const reply = await callTool('omnifocus_drop_tasks', { ids: [] })

    expect(reply.error ?? reply.result?.isError).toBeTruthy()
    expect(await Bun.file(path.join(dir, 'source.js')).exists()).toBe(false)
  })

  test("a script's refusal is a tool error with its tag and message", async () => {
    const message =
      '"Stretch" is now deferred to 2026-10-28 06:00, not 2026-10-27 06:00.'

    const reply = await callTool(
      'omnifocus_complete_tasks',
      { tasks: [{ id: 't1', deferDate: '2026-10-27 06:00' }] },
      { reply: JSON.stringify({ _tag: 'OmniFocusOccurrenceMoved', message }) }
    )

    expect(failure(reply)).toEqual({
      error: 'OmniFocusOccurrenceMoved',
      message,
    })
  })

  test('osascript failing is OmniFocusFailed with its stderr and, for a denied Automation permission, where to allow it', async () => {
    const reply = await callTool(
      'omnifocus_list_tags',
      {},
      {
        stderr:
          'execution error: Not authorized to send Apple events to OmniFocus. (-1743)\n',
        exit: 1,
      }
    )

    expect(failure(reply)).toEqual({
      error: 'OmniFocusFailed',
      message:
        'OmniFocus list tags failed (exit 1): execution error: Not authorized to send Apple events to OmniFocus. (-1743) Allow it to control OmniFocus in System Settings > Privacy & Security > Automation.',
    })
  })

  test.each([
    ['output that is not JSON', 'not json {'],
    ['JSON in the wrong shape', '{"tags":[{"id":1}]}'],
    ['an unknown refusal', '{"error":"Nope","message":"x"}'],
  ])('%s is OmniFocusOutputInvalid', async (_, output) => {
    const reply = await callTool('omnifocus_list_tags', {}, { reply: output })

    expect(failure(reply).error).toBe('OmniFocusOutputInvalid')
  })

  test.each([
    ['2026-02-30', 'does not exist'],
    ['2026-11-02 24:00', 'does not exist'],
    ['2026-11-02T09:30', 'YYYY-MM-DD'],
  ])(
    'rejects the date %s before OmniFocus is called',
    async (deferDate, expected) => {
      const reply = await callTool('omnifocus_create_task', {
        name: 'x',
        deferDate,
      })

      const message: string =
        reply.error?.message ?? reply.result?.content?.[0]?.text ?? ''
      expect(message).toContain(expected)
      expect(await Bun.file(path.join(dir, 'source.js')).exists()).toBe(false)
    }
  )
})
