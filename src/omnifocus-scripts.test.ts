import { beforeEach, describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Anchor,
  evaluate,
  existing,
  FakeRule,
  housekeeping,
  local,
  morning,
  moves,
  project,
  projects,
  ProjectStatus,
  reset,
  ruleCalls,
  Schedule,
  slot,
  Status,
  tag,
  TagStatus,
  tags,
  tasks,
} from './omnifocus-fake.ts'
import {
  CompleteResults,
  ScheduledCompletion,
  DroppedTasks,
  FoundTasks,
  ScheduleSnapshot,
  ScriptFailure,
  TaskResult,
} from './omnifocus-schema.ts'
import type {
  CompleteTasksParams,
  FindTasksParams,
  ScheduleSnapshotParams,
} from './omnifocus-schema.ts'
import {
  completeScheduledTask,
  completeTasks,
  createTask,
  dropTasks,
  findTasks,
  scheduleSnapshot,
  updateTask,
} from './omnifocus-scripts.ts'

beforeEach(reset)

const strange = `Call "Dad" about Zoë's \\ backslash\nsecond line 🎉`

describe('createTask', () => {
  test('creates an Inbox task with the exact name, OmniFocus default times for dates alone, and tags by path or name', () => {
    const { task } = evaluate(
      createTask,
      {
        name: strange,
        note: 'a note',
        tags: ['Slot/Morning', 'Home', 'Errands'],
        deferDate: '2026-10-27',
        dueDate: '2026-10-28 09:30',
      },
      TaskResult
    )

    expect(task).toEqual({
      id: 'task-1',
      name: strange,
      note: 'a note',
      status: 'Available',
      deferDate: '2026-10-27 06:00',
      dueDate: '2026-10-28 09:30',
      plannedDate: null,
      tags: ['Slot/Morning', 'Home', 'Errands'],
      project: null,
      repeat: null,
    })
    expect(tasks[0]?.position).toBe('inbox.ending')
  })

  test.each([
    ['Domestic/Housekeeping', 'housekeeping', 'Domestic/Housekeeping'],
    ['Housekeeping', 'housekeeping', 'Domestic/Housekeeping'],
    ['Garden', 'garden', 'Garden'],
    // On hold, which still takes tasks.
    ['Bikes', 'bikes', 'Bikes'],
    ['Reading', 'reading', 'Reading'],
    // By id, which also tells apart projects a name or path can't.
    ['work-shopping', 'work-shopping', 'Work/Shopping'],
  ])('creates at the end of the project %s', (ref, id, path) => {
    const { task } = evaluate(
      createTask,
      { name: 'x', project: ref },
      TaskResult
    )

    expect(task.project).toBe(path)
    expect(tasks[0]?.position).toBe(`${id}.ending`)
  })

  test.each([
    ['evening2', 'Work/Evening'],
    ['morning', 'Slot/Morning'],
  ])('takes the tag %s by id', (ref, path) => {
    const { task } = evaluate(
      createTask,
      { name: 'x', tags: [ref] },
      TaskResult
    )

    expect(task.tags).toEqual([path])
  })

  test('a date alone for dueDate takes the default due time', () => {
    const { task } = evaluate(
      createTask,
      { name: 'x', dueDate: '2026-10-28' },
      TaskResult
    )

    expect(task.dueDate).toBe('2026-10-28 17:00')
  })

  test('passes null for every repeat field that is left out, so OmniFocus applies its defaults', () => {
    const { task } = evaluate(
      createTask,
      {
        name: 'x',
        repeat: { rule: 'FREQ=DAILY' },
      },
      TaskResult
    )

    expect(ruleCalls).toEqual([['FREQ=DAILY', null, null, null, null]])
    expect(task.repeat).toEqual({
      rule: 'FREQ=DAILY',
      schedule: 'regularly',
      anchor: 'dueDate',
      catchUp: false,
    })
  })

  test('passes the repeat fields that are given as OmniFocus values', () => {
    evaluate(
      createTask,
      {
        name: 'x',
        repeat: {
          rule: 'FREQ=WEEKLY;BYDAY=SA,SU',
          schedule: 'fromCompletion',
          anchor: 'deferDate',
          catchUp: true,
        },
      },
      TaskResult
    )

    expect(ruleCalls).toEqual([
      [
        'FREQ=WEEKLY;BYDAY=SA,SU',
        null,
        Schedule.FromCompletion,
        Anchor.DeferDate,
        true,
      ],
    ])
  })

  test.each([
    [{ tags: ['Nope'] }, 'OmniFocusTagNotFound', '"Nope"'],
    [
      { tags: ['Evening'] },
      'OmniFocusTagAmbiguous',
      '"Slot/Evening" (id evening), "Work/Evening" (id evening2); give the full path or the id',
    ],
    [
      { repeat: { rule: 'EVERY DAY' } },
      'OmniFocusRepeatInvalid',
      'Unknown rule',
    ],
    [{ project: 'Nope' }, 'OmniFocusProjectNotFound', '"Nope"'],
    [
      { project: 'Shopping' },
      'OmniFocusProjectAmbiguous',
      '"Home/Shopping" (id home-shopping), "Work/Shopping" (id work-shopping); give the full path or the id',
    ],
    [{ project: 'Taxes' }, 'OmniFocusProjectClosed', '"Taxes" is completed'],
    [{ project: 'taxes' }, 'OmniFocusProjectClosed', '"Taxes" is completed'],
    [
      { project: 'Cello' },
      'OmniFocusProjectClosed',
      '"Cello" is dropped, so a task added to it would be dropped already. The OmniFocus project "Cello" is completed',
    ],
  ])('refuses %j before creating anything', (fields, error, detail) => {
    const reply = evaluate(createTask, { name: 'x', ...fields }, ScriptFailure)

    expect<string>(reply._tag).toBe(error)
    expect(reply.message).toContain(detail)
    expect(tasks).toEqual([])
  })
})

describe('updateTask', () => {
  test('leaves out what is omitted and removes what is named in clear', () => {
    const task = existing({
      note: 'keep',
      deferDate: local(2026, 10, 27, 6, 0),
      dueDate: local(2026, 10, 28, 17, 0),
      repetitionRule: new FakeRule('FREQ=DAILY', null, null, null, null),
      tags: [morning()],
    })

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        clear: ['deferDate', 'repeat'],
      },
      TaskResult
    )

    expect(reply.task).toMatchObject({
      name: 'Existing',
      note: 'keep',
      deferDate: null,
      dueDate: '2026-10-28 17:00',
      tags: ['Slot/Morning'],
      repeat: null,
    })
  })

  test('refuses a field that is both given and cleared, and changes nothing', () => {
    const task = existing({ deferDate: local(2026, 10, 27, 6, 0) })

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        deferDate: '2026-10-30',
        clear: ['deferDate'],
      },
      ScriptFailure
    )

    expect(reply._tag).toBe('OmniFocusUpdateConflict')
    expect(task.deferDate).toEqual(local(2026, 10, 27, 6, 0))
  })

  test('replaces the tags with the given ones, in the given order', () => {
    const task = existing({ tags: [morning(), slot()] })

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        tags: ['Home', 'Slot/Morning'],
      },
      TaskResult
    )

    expect(reply.task.tags).toEqual(['Home', 'Slot/Morning'])
  })

  test('rebuilds a repeat from the existing rule, changing only the given fields', () => {
    const task = existing({
      repetitionRule: new FakeRule(
        'FREQ=DAILY;INTERVAL=4',
        null,
        Schedule.FromCompletion,
        Anchor.DeferDate,
        false
      ),
    })
    ruleCalls.length = 0

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        repeat: { catchUp: true },
      },
      TaskResult
    )

    expect(ruleCalls).toEqual([
      [
        'FREQ=DAILY;INTERVAL=4',
        null,
        Schedule.FromCompletion,
        Anchor.DeferDate,
        true,
      ],
    ])
    expect(reply.task.repeat).toEqual({
      rule: 'FREQ=DAILY;INTERVAL=4',
      schedule: 'fromCompletion',
      anchor: 'deferDate',
      catchUp: true,
    })
  })

  test('a repeat without a rule on a task that does not repeat changes nothing at all', () => {
    const task = existing()

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        name: 'Renamed',
        repeat: { schedule: 'regularly' },
      },
      ScriptFailure
    )

    expect(reply._tag).toBe('OmniFocusRepeatInvalid')
    expect(task.name).toBe('Existing')
  })

  test('an unknown tag changes nothing at all', () => {
    const task = existing({ tags: [morning()] })

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        name: 'Renamed',
        tags: ['Home', 'Nope'],
      },
      ScriptFailure
    )

    expect(reply._tag).toBe('OmniFocusTagNotFound')
    expect([task.name, task.tags]).toEqual(['Existing', [morning()]])
  })

  test('project moves the task to the end of that project, and clearing project moves it to the Inbox', () => {
    const task = existing()

    const moved = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        project: 'Domestic/Housekeeping',
      },
      TaskResult
    )
    const back = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        clear: ['project'],
      },
      TaskResult
    )

    expect(moved.task.project).toBe('Domestic/Housekeeping')
    expect(back.task.project).toBeNull()
    expect(moves).toEqual([
      [[task.id.primaryKey], 'housekeeping.ending'],
      [[task.id.primaryKey], 'inbox.ending'],
    ])
  })

  test('a task already where it should go is not moved', () => {
    const inProject = existing({ containingProject: housekeeping() })
    const inInbox = existing()

    evaluate(
      updateTask,
      {
        id: inProject.id.primaryKey,
        project: 'Housekeeping',
      },
      TaskResult
    )
    evaluate(
      updateTask,
      { id: inInbox.id.primaryKey, clear: ['project'] },
      TaskResult
    )

    expect(moves).toEqual([])
  })

  test.each([[{ project: 'Garden' }], [{ clear: ['project'] as const }]])(
    "refuses to move a project's own task with %j, and changes nothing",
    (fields) => {
      const task = existing({
        containingProject: housekeeping(),
        project: housekeeping(),
      })

      const reply = evaluate(
        updateTask,
        {
          id: task.id.primaryKey,
          name: 'Renamed',
          ...fields,
        },
        ScriptFailure
      )

      expect(reply._tag).toBe('OmniFocusTaskIsProject')
      expect(reply.message).toContain('"Domestic/Housekeeping" itself')
      expect([task.name, moves]).toEqual(['Existing', []])
    }
  )

  test.each([
    [{ project: 'Nope' }, 'OmniFocusProjectNotFound'],
    [{ project: 'Shopping' }, 'OmniFocusProjectAmbiguous'],
    [{ project: 'Taxes' }, 'OmniFocusProjectClosed'],
    [{ project: 'Cello' }, 'OmniFocusProjectClosed'],
    [
      { project: 'Housekeeping', clear: ['project'] as const },
      'OmniFocusUpdateConflict',
    ],
  ])('%j is %s and changes nothing at all', (fields, error) => {
    const task = existing()

    const reply = evaluate(
      updateTask,
      {
        id: task.id.primaryKey,
        name: 'Renamed',
        ...fields,
      },
      ScriptFailure
    )

    expect<string>(reply._tag).toBe(error)
    expect([task.name, moves]).toEqual(['Existing', []])
  })

  test('an unknown id is OmniFocusTaskNotFound', () => {
    expect(
      evaluate(updateTask, { id: 'gone', name: 'x' }, ScriptFailure)._tag
    ).toBe('OmniFocusTaskNotFound')
  })
})

const daily = (name = 'Existing') =>
  existing({
    name,
    deferDate: local(2026, 10, 27, 6, 0),
    repetitionRule: new FakeRule(
      'FREQ=DAILY',
      null,
      null,
      Anchor.DeferDate,
      null
    ),
  })
const complete = <S extends Schema.Top>(
  output: S,
  ...items: CompleteTasksParams['tasks']
) => evaluate(completeTasks, { tasks: items }, output)

describe('completeTasks', () => {
  test('completes the occurrence the caller saw and returns the next one', () => {
    const task = daily()

    const [result] = complete(CompleteResults, {
      id: task.id.primaryKey,
      deferDate: '2026-10-27 06:00',
    }).results

    expect(result?.id).toBe(task.id.primaryKey)
    expect(result?.completed).toMatchObject({
      status: 'Completed',
      deferDate: '2026-10-27 06:00',
    })
    expect(result?.completed?.id).not.toBe(task.id.primaryKey)
    expect(result?.next).toMatchObject({
      id: task.id.primaryKey,
      status: 'Available',
      deferDate: '2026-10-28 06:00',
    })
  })

  test('completes every task given, and answers in the order given', () => {
    const stretch = daily('Stretch')
    const pack = existing({ name: 'Pack bag' })
    const shoes = existing({ name: 'Shoes on' })

    const reply = complete(
      CompleteResults,
      { id: shoes.id.primaryKey },
      { id: stretch.id.primaryKey, deferDate: '2026-10-27 06:00' },
      { id: pack.id.primaryKey, deferDate: null }
    )

    expect(reply.results.map((r) => [r.id, r.completed?.status])).toEqual([
      [shoes.id.primaryKey, 'Completed'],
      [stretch.id.primaryKey, 'Completed'],
      [pack.id.primaryKey, 'Completed'],
    ])
    expect(stretch.deferDate).toEqual(local(2026, 10, 28, 6, 0))
  })

  test('a repeating task without a deferDate changes nothing, and the refusal gives the deferDate it is on now', () => {
    const task = daily('Stretch')

    expect(complete(ScriptFailure, { id: task.id.primaryKey })).toEqual({
      _tag: 'OmniFocusOccurrenceRequired',
      message:
        '"Stretch" repeats, so give the deferDate you saw for it: 2026-10-27 06:00 if you mean the occurrence it is on now. Nothing changed.',
    })
    expect(task.deferDate).toEqual(local(2026, 10, 27, 6, 0))
  })

  test('restoring the direct date lets a stale request match a later occurrence', () => {
    const task = daily()
    const request = { id: task.id.primaryKey, deferDate: '2026-10-27 06:00' }
    const [first] = complete(CompleteResults, request).results
    task.deferDate = local(2026, 10, 27, 6, 0)
    const [replay] = complete(CompleteResults, request).results
    expect(replay?.completed?.id).not.toBe(first?.completed?.id)
    expect(replay?.next?.id).toBe(request.id)
  })

  test('changes nothing once the task has moved on from the deferDate the caller saw', () => {
    const task = daily()
    complete(CompleteResults, {
      id: task.id.primaryKey,
      deferDate: '2026-10-27 06:00',
    })

    const reply = complete(ScriptFailure, {
      id: task.id.primaryKey,
      deferDate: '2026-10-27 06:00',
    })

    expect(reply).toEqual({
      _tag: 'OmniFocusOccurrenceMoved',
      message:
        '"Existing" is now deferred to 2026-10-28 06:00, not 2026-10-27 06:00, so the occurrence you saw was probably already completed; read the task again before completing it. Nothing changed.',
    })
    expect(task.deferDate).toEqual(local(2026, 10, 28, 6, 0))
  })

  test('one task that cannot be completed stops the whole batch, and the refusal names every such task', () => {
    const fine = existing({ name: 'Fine' })
    const moved = daily('Moved')
    const plain = existing({ name: 'Plain' })

    const reply = complete(
      ScriptFailure,
      { id: fine.id.primaryKey },
      { id: moved.id.primaryKey, deferDate: '2026-10-26 06:00' },
      { id: 'gone' },
      { id: plain.id.primaryKey, skip: true }
    )

    expect(reply._tag).toBe('OmniFocusOccurrenceMoved')
    expect(reply.message).toBe(
      '3 of the 4 tasks can\'t be completed, so nothing changed. OmniFocusOccurrenceMoved: "Moved" is now deferred to 2026-10-27 06:00, not 2026-10-26 06:00, so the occurrence you saw was probably already completed; read the task again before completing it. OmniFocusTaskNotFound: No OmniFocus task has the id "gone". OmniFocusNotRepeating: "Plain" does not repeat, so it has no occurrence to skip.'
    )
    expect([fine, moved, plain].map((t) => t.taskStatus)).toEqual([
      Status.Available,
      Status.Available,
      Status.Available,
    ])
    expect(moved.deferDate).toEqual(local(2026, 10, 27, 6, 0))
  })

  test('a task listed twice is refused, since a repeating one would move on twice', () => {
    const task = daily()

    const reply = complete(
      ScriptFailure,
      { id: task.id.primaryKey, deferDate: '2026-10-27 06:00' },
      { id: task.id.primaryKey, deferDate: '2026-10-27 06:00' }
    )

    expect(reply._tag).toBe('OmniFocusTasksOverlap')
    expect(task.deferDate).toEqual(local(2026, 10, 27, 6, 0))
  })

  test('a task listed with a group it is inside is refused, since completing it can complete the group', () => {
    const group = daily('Morning routine')
    const step = existing({ name: 'Brush teeth', parent: group })
    const nested = existing({ name: 'Floss', parent: step })

    const reply = complete(
      ScriptFailure,
      { id: group.id.primaryKey, deferDate: '2026-10-27 06:00' },
      { id: nested.id.primaryKey }
    )

    expect(reply).toEqual({
      _tag: 'OmniFocusTasksOverlap',
      message:
        '"Floss" is inside "Morning routine", which is also listed, and completing it can complete "Morning routine" too. Complete "Morning routine" in a separate call if it is still open after. Nothing changed.',
    })
    expect(group.deferDate).toEqual(local(2026, 10, 27, 6, 0))
  })

  test('compares a missing deferDate as null', () => {
    const task = existing()

    expect(
      complete(ScriptFailure, {
        id: task.id.primaryKey,
        deferDate: '2026-10-27 06:00',
      })._tag
    ).toBe('OmniFocusOccurrenceMoved')
    expect(
      complete(CompleteResults, { id: task.id.primaryKey, deferDate: null })
        .results[0]?.completed?.status
    ).toBe('Completed')
  })

  test('a task that does not repeat has no next occurrence, and completing it again changes nothing', () => {
    const task = existing()

    const first = complete(CompleteResults, { id: task.id.primaryKey })
    const again = complete(CompleteResults, { id: task.id.primaryKey })

    expect(first).toEqual(again)
    expect(first.results[0]?.next).toBeNull()
    expect(first.results[0]?.completed).toMatchObject({
      id: task.id.primaryKey,
      status: 'Completed',
    })
  })

  test('skip drops only this occurrence of a repeating task', () => {
    const task = daily()

    const [result] = complete(CompleteResults, {
      id: task.id.primaryKey,
      deferDate: '2026-10-27 06:00',
      skip: true,
    }).results

    expect(result?.completed).toMatchObject({
      status: 'Dropped',
      deferDate: '2026-10-27 06:00',
    })
    expect(result?.next).toMatchObject({
      id: task.id.primaryKey,
      deferDate: '2026-10-28 06:00',
      repeat: { rule: 'FREQ=DAILY' },
    })
  })
})

const drop = <S extends Schema.Top>(output: S, ...ids: readonly string[]) =>
  evaluate(dropTasks, { ids }, output)

describe('dropTasks', () => {
  test('drops plain and repeating tasks, keeping the repeat, and answers in the order given', () => {
    const plain = existing({ name: 'Plain' })
    const stretch = existing({
      name: 'Stretch',
      deferDate: local(2026, 10, 27, 6, 0),
      repetitionRule: new FakeRule('FREQ=DAILY', null, null, null, null),
    })
    const before = tasks.length

    const reply = drop(DroppedTasks, stretch.id.primaryKey, plain.id.primaryKey)

    expect(reply.tasks).toMatchObject([
      {
        id: stretch.id.primaryKey,
        status: 'Dropped',
        deferDate: '2026-10-27 06:00',
        repeat: { rule: 'FREQ=DAILY' },
      },
      { id: plain.id.primaryKey, status: 'Dropped', repeat: null },
    ])
    expect(tasks.length).toBe(before)
  })

  test('dropping a task again changes nothing', () => {
    const task = existing()

    const first = drop(DroppedTasks, task.id.primaryKey)
    const again = drop(DroppedTasks, task.id.primaryKey)

    expect(again).toEqual(first)
    expect(task.taskStatus).toBe(Status.Dropped)
  })

  test('a completed task is left completed', () => {
    const task = existing({ taskStatus: Status.Completed, completed: true })

    expect(drop(DroppedTasks, task.id.primaryKey).tasks[0]?.status).toBe(
      'Completed'
    )
    expect(task.completed).toBe(true)
  })

  test('dropping a group drops the open tasks inside it and leaves a completed one completed', () => {
    const group = existing({ name: 'Move house' })
    const open = existing({ name: 'Pack', parent: group })
    const nested = existing({ name: 'Label boxes', parent: open })
    const done = existing({
      name: 'Book van',
      parent: group,
      taskStatus: Status.Completed,
      completed: true,
    })

    drop(DroppedTasks, group.id.primaryKey)

    expect([group, open, nested, done].map((t) => t.taskStatus)).toEqual([
      Status.Dropped,
      Status.Dropped,
      Status.Dropped,
      Status.Completed,
    ])
  })

  test('an unknown id and a project in one batch change nothing, and the refusal names both', () => {
    const fine = existing({ name: 'Fine' })
    const root = existing({
      name: 'Housekeeping',
      containingProject: housekeeping(),
      project: housekeeping(),
    })

    const reply = drop(
      ScriptFailure,
      fine.id.primaryKey,
      'gone',
      root.id.primaryKey
    )

    expect(reply).toEqual({
      _tag: 'OmniFocusTaskNotFound',
      message:
        '2 of the 3 tasks can\'t be dropped, so nothing changed. OmniFocusTaskNotFound: No OmniFocus task has the id "gone". OmniFocusTaskIsProject: "Housekeeping" is the project "Domestic/Housekeeping" itself, not a task in it, and dropping it here would drop the whole project.',
    })
    expect([fine.taskStatus, root.taskStatus]).toEqual([
      Status.Available,
      Status.Available,
    ])
  })
})

const find = (args: FindTasksParams, limit = 100) =>
  evaluate(findTasks, { ...args, limit }, FoundTasks)
const names = (reply: { tasks: readonly { name: string }[] }) =>
  reply.tasks.map((t) => t.name)
const at = (id: string) => projects.find((p) => p.id.primaryKey === id) ?? null

describe('findTasks', () => {
  test('with nothing to match, every remaining task; closed ones only with includeClosed', () => {
    existing({ name: 'Open' })
    existing({ name: 'Done', taskStatus: Status.Completed })
    existing({ name: 'Gave up', taskStatus: Status.Dropped })

    expect(find({})).toEqual({
      tasks: [expect.objectContaining({ name: 'Open' })],
      omitted: 0,
    })
    expect(names(find({ includeClosed: true }))).toEqual([
      'Open',
      'Done',
      'Gave up',
    ])
  })

  test('text matches part of the name in any case', () => {
    existing({ name: 'Take Ella out before bed' })
    existing({ name: 'Bedtime story' })
    existing({ name: 'Walk' })

    expect(names(find({ text: 'BED' }))).toEqual([
      'Take Ella out before bed',
      'Bedtime story',
    ])
  })

  test('a tag matches the tags nested under it, and a name matches every tag that has it', () => {
    existing({ name: 'Stretch', tags: [morning()] })
    const evenings = tags.filter((t) => t.name === 'Evening')
    existing({ name: 'Read', tags: evenings.slice(0, 1) })
    existing({ name: 'Log off', tags: evenings.slice(1) })
    existing({ name: 'Untagged' })

    expect(names(find({ tag: 'Slot' }))).toEqual(['Stretch', 'Read'])
    expect(names(find({ tag: 'Evening' }))).toEqual(['Read', 'Log off'])
    expect(names(find({ tag: 'Slot/Evening' }))).toEqual(['Read'])
  })

  test('a path names every project or tag that also has it as a name, but an id only its own', () => {
    const errands = tags.filter((t) => t.name === 'Errands')
    existing({ name: 'Weed', containingProject: at('garden') })
    existing({ name: 'Mow', containingProject: at('domestic-garden') })
    existing({ name: 'Post office', tags: errands.slice(0, 1) })
    existing({ name: 'Bank', tags: errands.slice(1) })

    expect(names(find({ project: 'Garden' }))).toEqual(['Weed', 'Mow'])
    expect(names(find({ project: 'garden' }))).toEqual(['Weed'])
    expect(names(find({ tag: 'Errands' }))).toEqual(['Post office', 'Bank'])
    expect(names(find({ tag: 'errands' }))).toEqual(['Post office'])
  })

  test('a project matches closed projects too, every project with that name, and combines with the rest', () => {
    existing({ name: 'Home list', containingProject: at('home-shopping') })
    existing({ name: 'Work list', containingProject: at('work-shopping') })
    existing({ name: 'File taxes', containingProject: at('taxes') })
    existing({
      name: 'Home tea',
      containingProject: at('home-shopping'),
      taskStatus: Status.Completed,
    })

    expect(names(find({ project: 'Shopping' }))).toEqual([
      'Home list',
      'Work list',
    ])
    expect(names(find({ project: 'Taxes' }))).toEqual(['File taxes'])
    expect(
      names(
        find({ project: 'Home/Shopping', text: 'tea', includeClosed: true })
      )
    ).toEqual(['Home tea'])
  })

  test('an unknown project or tag is refused rather than finding nothing', () => {
    expect(
      evaluate(findTasks, { project: 'Nope', limit: 100 }, ScriptFailure)._tag
    ).toBe('OmniFocusProjectNotFound')
    expect(
      evaluate(findTasks, { tag: 'Nope', limit: 100 }, ScriptFailure)._tag
    ).toBe('OmniFocusTagNotFound')
  })

  test.each([0, 100, 101])(
    'project and tag searches cap %i matching tasks at 100',
    (count) => {
      for (let i = 0; i < count; i += 1) {
        existing({
          name: `Task ${i}`,
          containingProject: housekeeping(),
          tags: [morning()],
        })
      }
      for (const selector of [{ project: 'housekeeping' }, { tag: 'slot' }]) {
        const found = find(selector)
        expect(found.tasks).toHaveLength(Math.min(count, 100))
        expect(found.omitted).toBe(Math.max(0, count - 100))
      }
    }
  )

  test('lists at most the limit and counts the rest', () => {
    for (const name of ['a', 'b', 'c']) {
      existing({ name })
    }

    expect(find({}, 2)).toMatchObject({
      tasks: [{ name: 'a' }, { name: 'b' }],
      omitted: 1,
    })
  })
})

const snap = (args: ScheduleSnapshotParams = {}) =>
  Schema.decodeUnknownSync(ScheduleSnapshot)(
    evaluate(scheduleSnapshot, args, ScheduleSnapshot)
  )

const row = (task: { id: { primaryKey: string } }) =>
  snap().tasks.find((t) => t.id === task.id.primaryKey)
const order = () => {
  const rows = snap().tasks
  const nameOf = new Map(rows.map((t) => [t.id, t.name]))
  return rows.map((t) => [t.name, t.predecessorIds.map((id) => nameOf.get(id))])
}
const withId = (id: string, fields: Parameters<typeof existing>[0] = {}) =>
  existing({ id: { primaryKey: id }, name: id, ...fields })

const requestFor = (task: ReturnType<typeof existing>) => {
  const completionToken = row(task)?.completionToken
  if (completionToken === null || completionToken === undefined) {
    throw new Error('Expected a completion token')
  }
  return { id: task.id.primaryKey, completionToken }
}
const submit = (input: ReturnType<typeof requestFor>) =>
  evaluate(completeScheduledTask, input, ScheduledCompletion).outcome

describe('completeScheduledTask', () => {
  test('one tap advances a daily repeat only once, even if the direct date is restored', () => {
    const t = daily()
    const before = t.deferDate
    const input = requestFor(t)
    expect(submit(input)).toBe('completed')
    expect(submit(input)).toBe('changed')
    t.deferDate = before
    t.modified = new Date(100)
    expect(submit(input)).toBe('changed')
    expect(tasks).toHaveLength(2)
  })

  test('uses direct dates even under a deferred parent and checks the repeat rule', () => {
    const t = daily()
    t.parent = existing({ deferDate: t.deferDate })
    t.dueDate = t.deferDate
    t.deferDate = null
    const input = requestFor(t)
    t.drop(false)
    expect(submit(input)).toBe('changed')
    const next = requestFor(t)
    t.repetitionRule = null
    expect(submit(next)).toBe('changed')
    expect(t.completed).toBe(false)
  })

  test('a sibling can finish, but a repeating project resetting invalidates a nested child', () => {
    const root = daily()
    root.project = housekeeping()
    const group = existing({ parent: root })
    const a = existing({ parent: group })
    const b = existing({ parent: group })
    const first = requestFor(a)
    const next = requestFor(b)
    expect(submit(first)).toBe('completed')
    root.modified = new Date(123)
    expect(submit(next)).toBe('completed')
    root.deferDate = local(2026, 10, 28, 6, 0)
    b.taskStatus = Status.Available
    b.completed = false
    expect(submit(next)).toBe('changed')
    expect(b.completed).toBe(false)
  })

  test('confirms the last child by the new completed copy when its original has already reset', () => {
    const parent = daily()
    const t = existing({ parent })
    const input = requestFor(t)
    t.markComplete = () => {
      withId(`${t.id.primaryKey}.0`, {
        completed: true,
        taskStatus: Status.Completed,
      })
      parent.deferDate = local(2026, 10, 28, 6, 0)
      return t
    }
    expect(submit(input)).toBe('completed')
    expect(t.completed).toBe(false)
    expect(submit(input)).toBe('changed')
  })

  test('an already existing copy cannot confirm a new write', () => {
    const t = existing({ parent: daily() })
    withId(`${t.id.primaryKey}.0`, {
      completed: true,
      taskStatus: Status.Completed,
    })
    const input = requestFor(t)
    t.markComplete = () => t
    expect(() => submit(input)).toThrow('did not confirm completion')
  })

  test('rejects a changed, closed, deleted or different task without mutation', () => {
    const t = existing()
    const other = existing()
    const input = requestFor(t)
    expect(submit({ ...input, id: other.id.primaryKey })).toBe('changed')
    expect(submit({ ...input, id: 'missing' })).toBe('changed')
    t.modified = new Date(2)
    expect(submit(input)).toBe('changed')
    const next = requestFor(t)
    t.drop(true)
    expect(submit(next)).toBe('changed')
    expect(other.completed || t.completed).toBe(false)
  })

  test('detects a new completion copy even when dates and timestamp match', () => {
    const t = daily()
    const input = requestFor(t)
    withId(`${t.id.primaryKey}.0`, { taskStatus: Status.Completed })
    expect(submit(input)).toBe('changed')
    expect(tasks).toHaveLength(2)
  })

  test('withholds completion without a timestamp or a direct date on each repeating owner', () => {
    const t = daily()
    t.deferDate = null
    expect(row(t)?.completionToken).toBeNull()
    const child = existing({ parent: t })
    expect(row(child)?.completionToken).toBeNull()
    expect(row(existing({ modified: null }))?.completionToken).toBeNull()
    expect(row(daily())?.completionToken).toBeString()
  })
})

describe('scheduleSnapshot', () => {
  type Fields = Parameters<typeof existing>[0]
  const rootOf = (of: ReturnType<typeof housekeeping>, fields: Fields = {}) =>
    existing({
      name: of.name,
      project: of,
      containingProject: of,
      sequential: true,
      ...fields,
    })
  const inside = (
    parent: ReturnType<typeof existing>,
    name: string,
    fields: Fields = {}
  ) =>
    existing({
      name,
      parent,
      containingProject: parent.containingProject,
      ...fields,
    })

  test('a task after a parallel group waits for the group, which waits for each remaining task in it', () => {
    const trip = rootOf(housekeeping())
    const laundry = inside(trip, 'Laundry')
    const wash = inside(laundry, 'Wash')
    inside(laundry, 'Dry')
    inside(trip, 'Pack')

    expect(order()).toEqual([
      ['Laundry', ['Wash', 'Dry']],
      ['Wash', []],
      ['Dry', []],
      ['Pack', ['Laundry']],
    ])
    expect(row(laundry)?.kind).toBe('actionGroup')

    wash.taskStatus = Status.Completed
    expect(order()).toEqual([
      ['Laundry', ['Dry']],
      ['Dry', []],
      ['Pack', ['Laundry']],
    ])
  })

  test('in a sequential group each task waits for the remaining one before it, and the first for what the group waits for', () => {
    const house = rootOf(housekeeping())
    inside(house, 'Clear out')
    const move = inside(house, 'Move', { sequential: true })
    inside(move, 'Pack')
    inside(move, 'Label', { taskStatus: Status.Dropped })
    inside(move, 'Load')
    inside(move, 'Unload')

    expect(order()).toEqual([
      ['Clear out', []],
      ['Move', ['Clear out', 'Unload']],
      ['Pack', ['Clear out']],
      ['Load', ['Pack']],
      ['Unload', ['Load']],
    ])
  })

  test('a single-actions project orders nothing, even with a sequential flag', () => {
    const lists = rootOf(
      Object.assign(project('lists', 'Lists'), {
        containsSingletonActions: true,
      })
    )
    inside(lists, 'Milk')
    inside(lists, 'Bread')

    expect(order()).toEqual([
      ['Milk', []],
      ['Bread', []],
    ])
  })

  test('direct tags and the full hierarchy reproduce nested ID search and distinguish unused from missing tags', () => {
    const early = tag('early', 'Early', morning())
    tags.push(early)
    withId('deep', { tags: [early] })
    withId('direct', { tags: [slot()] })
    withId('nested', { tags: [morning()] })
    withId('other')
    const result = snap()
    expect(result.tasks.map((t) => t.tagIds)).toEqual([
      ['early'],
      ['slot'],
      ['morning'],
      [],
    ])
    const parents = new Map(result.tags.map((t) => [t.id, t.parentId]))
    expect(parents.get('slot')).toBeNull()
    expect(parents.get('morning')).toBe('slot')
    expect(parents.has('home')).toBe(true)
    expect(parents.has('missing')).toBe(false)
    for (const target of ['slot', 'morning', 'early', 'home']) {
      const matches = (id: string): boolean => {
        const parent = parents.get(id)
        return id === target || (typeof parent === 'string' && matches(parent))
      }
      const matched = result.tasks.filter((t) => t.tagIds.some(matches))
      expect(matched.map((t) => t.id)).toEqual(
        find({ tag: target }).tasks.map((t) => t.id)
      )
    }
  })

  test('a recurring group keeps its own flag, plan and rule while its child inherits only the effective flag', () => {
    const group = inside(rootOf(housekeeping()), 'Group', {
      flagged: true,
      plannedDate: local(2026, 11, 1, 9, 0),
      repetitionRule: new FakeRule(
        'FREQ=WEEKLY',
        null,
        Schedule.FromCompletion,
        Anchor.PlannedDate,
        true
      ),
      tags: [morning()],
    })
    const child = inside(group, 'Child')
    expect(row(group)).toMatchObject({
      kind: 'actionGroup',
      projectId: 'housekeeping',
      tagIds: ['morning'],
      flagged: true,
      effectiveFlagged: true,
      plannedDate: local(2026, 11, 1, 9, 0).toISOString(),
      repeat: {
        rule: 'FREQ=WEEKLY',
        schedule: 'fromCompletion',
        anchor: 'plannedDate',
        catchUp: true,
      },
    })
    expect(row(child)).toMatchObject({
      projectId: 'housekeeping',
      tagIds: [],
      flagged: false,
      effectiveFlagged: true,
      plannedDate: null,
      repeat: null,
    })
  })

  test('keeps planned instants separate from inherited defer and due dates and preserves estimates', () => {
    const call = existing({
      name: 'Call',
      plannedDate: local(2026, 11, 2, 9, 0),
    })
    const house = rootOf(housekeeping(), {
      deferDate: local(2026, 11, 2, 6, 0),
    })
    const tidy = inside(house, 'Tidy', { dueDate: local(2026, 11, 3, 17, 0) })
    const sweep = inside(tidy, 'Sweep', {
      estimatedMinutes: 25,
      plannedDate: local(2026, 11, 2, 9, 0),
    })

    expect(row(call)).toMatchObject({
      projectId: null,
      tagIds: [],
      flagged: false,
      effectiveFlagged: false,
      plannedDate: local(2026, 11, 2, 9, 0).toISOString(),
      repeat: null,
      id: call.id.primaryKey,
      name: 'Call',
      kind: 'action',
      estimatedMinutes: null,
      effectiveDeferDate: null,
      effectiveDueDate: null,
      predecessorIds: [],
      availability: { blocked: false, reasons: [] },
    })
    expect(row(sweep)).toMatchObject({
      projectId: 'housekeeping',
      tagIds: [],
      flagged: false,
      effectiveFlagged: false,
      plannedDate: local(2026, 11, 2, 9, 0).toISOString(),
      repeat: null,
      id: sweep.id.primaryKey,
      name: 'Sweep',
      kind: 'action',
      estimatedMinutes: 25,
      effectiveDeferDate: local(2026, 11, 2, 6, 0).toISOString(),
      effectiveDueDate: local(2026, 11, 3, 17, 0).toISOString(),
      predecessorIds: [],
      availability: { blocked: false, reasons: [] },
    })
  })

  test('a blocked task with a tag cycle fails inside OmniFocus before the snapshot is decoded', () => {
    // Bound the walk even if cycle detection regresses.
    let reads = 0
    Object.defineProperty(slot(), 'parent', {
      get() {
        reads += 1
        if (reads > 10) {
          throw new Error('Tag traversal did not terminate')
        }
        return morning()
      },
    })
    existing({ tags: [morning()], taskStatus: Status.Blocked })

    expect(() => evaluate(scheduleSnapshot, {}, Schema.Unknown)).toThrow(
      'OmniFocus tag hierarchy contains a cycle'
    )
  })

  test("availability is OmniFocus's Blocked status with every cause it can name, and unknown when it names none", () => {
    const bikes = rootOf(project('bikes', 'Bikes', null, ProjectStatus.OnHold))
    const brakes = inside(bikes, 'Fix brakes', { taskStatus: Status.Blocked })
    slot().status = TagStatus.OnHold
    existing({ name: 'Stretch', tags: [slot()], taskStatus: Status.Blocked })
    existing({ name: 'Run', tags: [morning()], taskStatus: Status.Blocked })
    const garden = rootOf(project('garden', 'Garden'))
    inside(garden, 'Buy seeds')
    inside(garden, 'Sow', {
      taskStatus: Status.Blocked,
      deferDate: local(2099, 3, 1, 6, 0),
    })
    const home = tags.filter((t) => t.id.primaryKey === 'home')
    for (const t of home) {
      t.status = TagStatus.Dropped
    }
    existing({
      name: 'Paint',
      tags: home,
      taskStatus: Status.Blocked,
      deferDate: local(2020, 3, 1, 6, 0),
    })
    const errands = existing({ name: 'Errands' })
    const post = existing({ name: 'Post office', parent: errands })
    // OmniFocus 4.10.1 reports a group Blocked while a task inside it remains, even one that is available.
    const laundry = existing({ name: 'Laundry', taskStatus: Status.Blocked })
    existing({ name: 'Wash', parent: laundry })

    const rows = snap().tasks

    expect(rows.map((t) => [t.name, t.availability])).toEqual([
      ['Fix brakes', { blocked: true, reasons: ['onHold'] }],
      ['Stretch', { blocked: true, reasons: ['onHold'] }],
      ['Run', { blocked: true, reasons: ['onHold'] }],
      ['Buy seeds', { blocked: false, reasons: [] }],
      ['Sow', { blocked: true, reasons: ['deferred', 'predecessor'] }],
      ['Paint', { blocked: true, reasons: ['unknown'] }],
      ['Errands', { blocked: false, reasons: [] }],
      ['Post office', { blocked: false, reasons: [] }],
      ['Laundry', { blocked: true, reasons: ['predecessor'] }],
      ['Wash', { blocked: false, reasons: [] }],
    ])
    expect(row(errands)?.predecessorIds).toEqual([post.id.primaryKey])
    expect(row(brakes)?.effectiveDeferDate).toBeNull()
  })

  test('tracked answers once for each id, in the order given, by its own or inherited state, and leaves tasks alone', () => {
    withId('open', { taskStatus: Status.Blocked })
    withId('done', { taskStatus: Status.Completed, completed: true })
    withId('gave-up', { taskStatus: Status.Dropped })
    const plan = withId('old-plan', { taskStatus: Status.Dropped })
    withId('step', { parent: plan })
    const trip = withId('trip', {
      taskStatus: Status.Completed,
      completed: true,
    })
    withId('leg', { parent: trip })

    const reply = snap({
      trackedTaskIds: [
        'open',
        'done',
        'gave-up',
        'step',
        'leg',
        'gone',
        'open',
      ],
    })

    expect(reply.tracked).toEqual([
      { id: 'open', status: 'open' },
      { id: 'done', status: 'completed' },
      { id: 'gave-up', status: 'dropped' },
      { id: 'step', status: 'dropped' },
      { id: 'leg', status: 'completed' },
      { id: 'gone', status: 'notFound' },
    ])
    expect(reply.tasks).toEqual(snap().tasks)
    expect(reply.tasks.map((t) => t.id)).toEqual(['open'])
    expect(snap().tracked).toEqual([])
  })

  test('an inherited defer date fails the direct check, but replaying null can advance the same id twice', () => {
    const group = existing({ deferDate: local(2026, 10, 27, 6, 0) })
    const task = inside(group, 'Stretch', {
      dueDate: local(2026, 10, 27, 9, 0),
      repetitionRule: new FakeRule(
        'FREQ=DAILY',
        null,
        null,
        Anchor.DueDate,
        null
      ),
    })
    const id = task.id.primaryKey
    expect(row(task)?.effectiveDeferDate).toBe(group.deferDate?.toISOString())
    expect(
      complete(ScriptFailure, { id, deferDate: '2026-10-27 06:00' })._tag
    ).toBe('OmniFocusOccurrenceMoved')
    expect(complete(ScriptFailure, { id })._tag).toBe(
      'OmniFocusOccurrenceRequired'
    )

    const request = { id, deferDate: null }
    const [first] = complete(CompleteResults, request).results
    const [replay] = complete(CompleteResults, request).results
    expect(first?.next).toMatchObject({
      id,
      deferDate: null,
      dueDate: '2026-10-28 09:00',
    })
    expect(replay?.next).toMatchObject({
      id,
      deferDate: null,
      dueDate: '2026-10-29 09:00',
    })
  })

  test('a repeating task that moved on keeps its id, so it is open with its next dates, and the completed occurrence is not listed', () => {
    const stretch = existing({
      name: 'Stretch',
      deferDate: local(2026, 10, 27, 6, 0),
      dueDate: local(2026, 10, 27, 9, 0),
      repetitionRule: new FakeRule('FREQ=DAILY', null, null, null, null),
    })
    const occurrence = stretch.markComplete()

    const reply = snap({
      trackedTaskIds: [stretch.id.primaryKey, occurrence.id.primaryKey],
    })

    expect(reply.tracked).toEqual([
      { id: stretch.id.primaryKey, status: 'open' },
      { id: occurrence.id.primaryKey, status: 'completed' },
    ])
    expect(reply.tasks).toMatchObject([
      {
        id: stretch.id.primaryKey,
        effectiveDeferDate: local(2026, 10, 28, 6, 0).toISOString(),
        effectiveDueDate: local(2026, 10, 28, 9, 0).toISOString(),
      },
    ])
  })

  test('lists every remaining action with no cap, and an empty database is an empty snapshot', () => {
    tags.length = 0
    expect(snap()).toEqual({ tags: [], tasks: [], tracked: [] })

    for (let i = 0; i < 150; i += 1) {
      existing({ name: `Task ${i}` })
    }

    expect(snap().tasks).toHaveLength(150)
  })

  test('a group whose sequential flag OmniFocus did not give fails rather than reading as parallel', () => {
    const errands = existing({ name: 'Errands' })
    existing({ name: 'Bank', parent: errands })
    Object.assign(errands, { sequential: undefined })

    expect(() => evaluate(scheduleSnapshot, {}, ScheduleSnapshot)).toThrow(
      'OmniFocus gave no sequential flag for "Errands"'
    )
  })

  test('a task its project does not list among its tasks fails rather than losing its order', () => {
    const house = rootOf(housekeeping())
    inside(house, 'Sweep')
    Object.defineProperty(house, 'children', { value: [] })

    expect(() => evaluate(scheduleSnapshot, {}, ScheduleSnapshot)).toThrow(
      'OmniFocus does not list "Sweep"'
    )
  })
})
