// Calls the OmniFocus tools through the real MCP server and checks what OmniFocus reports back.
// Default: read-only (list perspectives, tags and projects, each supported perspective's tasks, and find tasks).
// --write: create a throwaway project and a throwaway tag with a child, each twice to check a retry makes no second
// one. In the project, create, update, complete and skip a throwaway repeating task, move it to the Inbox and back,
// check returned project/tag/perspective lists, a failed list after completion, and newly available sequential tasks.
// Check a task and one inside it are refused together, complete it with a second task in one call, and check a
// dropped throwaway project takes no task. Drop a throwaway task twice and a repeating one (its repeat kept), and
// check dropping the throwaway project itself is refused and leaves it active. Then delete every task, project and tag
// with the throwaway names.
// A failed write step stops the ones after it, so nothing acts on a task the server returned wrongly.
// --parity: compare each supported perspective's tasks with what OmniFocus renders for it in a temporary tab.
// --schedule: build throwaway projects (sequential, single-actions, on-hold, dated) and check
// omnifocus_schedule_snapshot on them before and after completing a task and a repeating task in them. Then delete
// those projects, which takes every task in them, and check none of their ids is left. Nothing else is touched.
import { Schema } from 'effect'

type Item = Record<string, any>

const write = Bun.argv.includes('--write')
const parity = Bun.argv.includes('--parity')
const schedule = Bun.argv.includes('--schedule')

const call = async (tool: string, args: object) => {
  const started = performance.now()
  const proc = Bun.spawn(
    ['bun', 'scripts/mcp-call.ts', tool, JSON.stringify(args)],
    { stdout: 'pipe', stderr: 'inherit' },
  )
  const reply = JSON.parse(await new Response(proc.stdout).text())
  const ms = Math.round(performance.now() - started)
  const result = reply.result
  if (!result || result.isError) {
    const text = result?.content?.[0]?.text
    return {
      ms,
      content: undefined,
      error: text ? (JSON.parse(text) as Item) : undefined,
      problem: JSON.stringify(text ?? reply.error),
    }
  }
  return {
    ms,
    content: result.structuredContent as Item,
    error: undefined,
    problem: undefined,
  }
}

let failures = 0
const report = (label: string, why: string | undefined, detail?: unknown) => {
  if (why) failures++
  console.log(`${why ? 'FAIL' : 'PASS'} ${label}${why ? `: ${why}` : ''}`)
  if (detail !== undefined) {
    console.log(`  ${JSON.stringify(detail).slice(0, 400)}`)
  }
}
// The content only if it passed.
const check = async (
  tool: string,
  args: object,
  expect: (content: Item) => string | undefined,
) => {
  const { ms, content, problem } = await call(tool, args)
  const why = problem ?? (content ? expect(content) : 'no result')
  report(`${tool} (${ms} ms)`, why, content)
  return why ? undefined : content
}
const step = async (...args: Parameters<typeof check>) => {
  const content = await check(...args)
  if (!content) {
    throw new Error(
      `${args[0]} failed, so the write steps after it were skipped`,
    )
  }
  return content
}

// Runs OmniJS in OmniFocus directly, outside the server, with `jxa` as the osascript program.
const omnijs = async (
  source: string,
  jxa = "function run(argv) { return Application('OmniFocus').evaluateJavascript(argv[0]) }",
  ...args: Array<string>
) => {
  const proc = Bun.spawn(
    ['/usr/bin/osascript', '-l', 'JavaScript', '-e', jxa, source, ...args],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (stderr.trim()) console.log(`  osascript: ${stderr.trim()}`)
  if (code !== 0) throw new Error(`osascript exited ${code}`)
  return JSON.parse(stdout) as unknown
}

const listed = await check('omnifocus_list_perspectives', {}, (c) =>
  Array.isArray(c.perspectives) &&
  c.perspectives.every(
    (p: Item) => typeof p.name === 'string' && typeof p.supported === 'boolean',
  )
    ? undefined
    : 'perspectives missing name or supported',
)
const supported: Array<Item> = (listed?.perspectives ?? []).filter(
  (p: Item) => p.supported,
)
for (const p of listed?.perspectives ?? []) {
  if (!p.supported)
    console.log(`  unsupported: ${p.name}: ${p.unsupportedReason}`)
}

await check('omnifocus_list_tags', {}, (c) =>
  Array.isArray(c.tags) && c.tags.every((t: Item) => typeof t.path === 'string')
    ? undefined
    : 'tags missing path',
)

await check('omnifocus_list_projects', {}, (c) =>
  Array.isArray(c.projects) &&
  c.projects.every((p: Item) => typeof p.path === 'string')
    ? undefined
    : 'projects missing path',
)

const remaining = await check('omnifocus_find_tasks', {}, (c) =>
  !Array.isArray(c.tasks)
    ? 'no task list'
    : c.tasks.some((t: Item) => ['Completed', 'Dropped'].includes(t.status))
      ? 'found a closed task without includeClosed'
      : undefined,
)
console.log(
  `  ${remaining?.tasks.length} remaining, ${remaining?.omitted} omitted`,
)
await check('omnifocus_find_tasks', { includeClosed: true }, (c) =>
  !Array.isArray(c.tasks)
    ? 'no task list'
    : c.tasks.length + c.omitted <
        (remaining?.tasks.length ?? 0) + (remaining?.omitted ?? 0)
      ? 'includeClosed found fewer than the remaining tasks'
      : undefined,
)
const sample: Item | undefined = remaining?.tasks.find(
  (t: Item) => t.name.length > 3,
)
if (sample) {
  // Uppercasing changes some names (ß becomes SS), so the throwaway task checks case instead
  const part = sample.name.toLowerCase().slice(1, -1)
  await check('omnifocus_find_tasks', { text: part }, (c) =>
    c.tasks?.some((t: Item) => t.id === sample.id)
      ? undefined
      : `"${part}" did not find "${sample.name}"`,
  )
}

const shown = new Map<string, ReadonlyArray<Item>>()
for (const p of supported) {
  const content = await check(
    'omnifocus_perspective_tasks',
    { perspective: p.name },
    (c) => (Array.isArray(c.tasks) ? undefined : 'no task list'),
  )
  shown.set(p.id, content?.tasks ?? [])
  console.log(
    `  ${p.name}: ${(content?.tasks ?? []).map((t: Item) => `${t.name} [${t.status}]`).join('; ')}`,
  )
}

if (write) {
  const name = `swiss-mcp verify (safe to delete) ${new Date().toISOString().slice(0, 19)}`
  // Top-level, so a project's path is its name.
  const project = `${name} project`
  const dropped = `${name} dropped project`
  const tagName = `${name} tag`
  const pad = (n: number) => String(n).padStart(2, '0')
  const now = new Date()
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const later = (a: unknown, b: unknown) =>
    typeof a === 'string' && typeof b === 'string' && a > b
  try {
    await step(
      'omnifocus_create_project',
      { name: project, note: 'made by verify-omnifocus' },
      ({ project: made, created }) =>
        created !== true || made?.path !== project || made.status !== 'Active'
          ? `made ${JSON.stringify(made)}, created ${created}`
          : undefined,
    )
    await step('omnifocus_create_project', { name: project }, ({ created }) =>
      created === false ? undefined : 'a retry made a second project',
    )
    await omnijs(
      `(dropped => {
  new Project(dropped).status = Project.Status.Dropped
  return JSON.stringify(null)
})(${JSON.stringify(dropped)})`,
    )
    await step('omnifocus_create_tag', { name: tagName }, ({ tag, created }) =>
      created !== true || tag?.path !== tagName
        ? `made ${JSON.stringify(tag)}, created ${created}`
        : undefined,
    )
    await step(
      'omnifocus_create_tag',
      { name: 'child', parent: tagName },
      ({ tag, created }) =>
        created !== true || tag?.path !== `${tagName}/child`
          ? `made ${JSON.stringify(tag)}, created ${created}`
          : undefined,
    )
    await step(
      'omnifocus_create_tag',
      { name: 'child', parent: tagName },
      ({ created }) =>
        created === false ? undefined : 'a retry made a second tag',
    )
    const { projects } = await step(
      'omnifocus_list_projects',
      {},
      ({ projects }) => {
        const status = (path: string) =>
          projects?.find((p: Item) => p.path === path)?.status
        return status(project) !== 'Active' || status(dropped) !== 'Dropped'
          ? `the throwaway projects are listed as ${status(project)} and ${status(dropped)}`
          : undefined
      },
    )

    const projectId = projects.find((p: Item) => p.path === project).id

    const created = await step(
      'omnifocus_create_task',
      {
        name,
        project,
        tags: [`${tagName}/child`],
        deferDate: today,
        repeat: {
          rule: 'FREQ=DAILY',
          schedule: 'regularly',
          anchor: 'deferDate',
        },
      },
      ({ task }) =>
        task?.name !== name
          ? 'created with another name'
          : task.project !== project
            ? `created in ${task.project}, not the throwaway project`
            : !String(task.deferDate).startsWith(`${today} `)
              ? `deferDate ${task.deferDate} is not on ${today} at the default start time`
              : task.repeat?.rule !== 'FREQ=DAILY' ||
                  task.repeat?.anchor !== 'deferDate'
                ? `repeat is ${JSON.stringify(task.repeat)}`
                : undefined,
    )
    const id = created.task.id
    const seen = created.task.deferDate

    await step(
      'omnifocus_find_tasks',
      { text: name.toUpperCase(), project: projectId },
      ({ tasks }) =>
        tasks?.some((t: Item) => t.id === id) &&
        tasks.every((t: Item) => t.project === project)
          ? undefined
          : `found ${JSON.stringify(tasks)}, not the throwaway task in its project`,
    )

    await step(
      'omnifocus_update_task',
      { id, note: 'updated by verify-omnifocus', repeat: { catchUp: true } },
      ({ task }) =>
        task?.note !== 'updated by verify-omnifocus'
          ? 'note not updated'
          : JSON.stringify(task.repeat) !==
              JSON.stringify({
                rule: 'FREQ=DAILY',
                schedule: 'regularly',
                anchor: 'deferDate',
                catchUp: true,
              })
            ? `repeat is ${JSON.stringify(task.repeat)}, not the old rule with catchUp`
            : task.deferDate !== seen
              ? 'deferDate changed'
              : undefined,
    )

    const unseen = await call('omnifocus_complete_tasks', { tasks: [{ id }] })
    const unseenWhy =
      unseen.error?.error === 'OmniFocusOccurrenceRequired'
        ? undefined
        : `expected OmniFocusOccurrenceRequired, got ${JSON.stringify(unseen.error ?? unseen.content)}`
    report(
      `omnifocus_complete_tasks on a repeating task without its deferDate (${unseen.ms} ms)`,
      unseenWhy,
      unseen.error,
    )
    if (unseenWhy)
      throw new Error(
        'the complete without a deferDate was not refused, so the write steps after it were skipped',
      )

    const completed = await step(
      'omnifocus_complete_tasks',
      {
        tasks: [{ id, deferDate: seen }],
        returnList: { type: 'project', selector: projectId },
      },
      ({ results: [result], list }) =>
        result?.completed?.status !== 'Completed'
          ? `completed is ${JSON.stringify(result?.completed)}`
          : result.completed.id === id
            ? 'completed the repeating task itself, not an occurrence'
            : result.next?.id !== id || !later(result.next.deferDate, seen)
              ? `next is ${JSON.stringify(result.next)}`
              : list?.kind !== 'success' ||
                  list.source?.type !== 'project' ||
                  list.source.selector !== projectId ||
                  !list.tasks?.some(
                    (t: Item) =>
                      t.id === id && t.deferDate === result.next.deferDate,
                  ) ||
                  list.tasks.some((t: Item) => t.id === result.completed.id)
                ? `returned project list is ${JSON.stringify(list)}`
                : undefined,
    )
    const nextSeen = completed.results[0].next.deferDate

    const stale = await call('omnifocus_complete_tasks', {
      tasks: [{ id, deferDate: seen }],
    })
    const staleWhy =
      stale.error?.error === 'OmniFocusOccurrenceMoved'
        ? undefined
        : `expected OmniFocusOccurrenceMoved, got ${JSON.stringify(stale.error ?? stale.content)}`
    report(
      `omnifocus_complete_tasks again with the stale deferDate (${stale.ms} ms)`,
      staleWhy,
      stale.error,
    )
    if (staleWhy)
      throw new Error(
        'the stale complete was not refused, so the write steps after it were skipped',
      )

    await step(
      'omnifocus_complete_tasks',
      {
        tasks: [{ id, deferDate: nextSeen, skip: true }],
        returnList: { type: 'tag', selector: tagName },
      },
      ({ results: [result], list }) =>
        result?.next?.id !== id || !later(result.next.deferDate, nextSeen)
          ? `next is ${JSON.stringify(result?.next)}`
          : list?.kind !== 'success' ||
              list.source?.type !== 'tag' ||
              list.source.selector !== tagName ||
              !list.tasks?.some(
                (t: Item) =>
                  t.id === id && t.deferDate === result.next.deferDate,
              ) ||
              list.tasks.some((t: Item) =>
                ['Completed', 'Dropped'].includes(t.status),
              )
            ? `returned tag list is ${JSON.stringify(list)}`
            : undefined,
    )

    await step(
      'omnifocus_update_task',
      { id, clear: ['repeat', 'deferDate'] },
      ({ task }) =>
        task?.repeat !== null || task?.deferDate !== null
          ? `repeat ${JSON.stringify(task?.repeat)}, deferDate ${task?.deferDate} after clearing both`
          : task.note !== 'updated by verify-omnifocus'
            ? 'clearing changed the note'
            : undefined,
    )

    await step(
      'omnifocus_update_task',
      { id, clear: ['project'] },
      ({ task }) =>
        task?.project !== null
          ? `project is ${task?.project} after clearing it`
          : undefined,
    )
    await step(
      'omnifocus_update_task',
      { id, project: projectId },
      ({ task }) =>
        task?.project !== project
          ? `project is ${task?.project}, not the throwaway project`
          : undefined,
    )

    const childId = await omnijs(
      `((id, name) => JSON.stringify(new Task(name, Task.byIdentifier(id).ending).id.primaryKey))(${JSON.stringify(id)}, ${JSON.stringify(name)})`,
    )
    const overlap = await call('omnifocus_complete_tasks', {
      tasks: [{ id }, { id: childId }],
    })
    const overlapWhy =
      overlap.error?.error === 'OmniFocusTasksOverlap'
        ? undefined
        : `expected OmniFocusTasksOverlap, got ${JSON.stringify(overlap.error ?? overlap.content)}`
    report(
      `omnifocus_complete_tasks on a group and a task inside it (${overlap.ms} ms)`,
      overlapWhy,
      overlap.error,
    )
    if (overlapWhy)
      throw new Error(
        'the overlapping complete was not refused, so the write steps after it were skipped',
      )

    const plain = await step(
      'omnifocus_create_task',
      { name, project },
      ({ task }) => (task?.repeat === null ? undefined : 'created repeating'),
    )
    await step(
      'omnifocus_complete_tasks',
      { tasks: [{ id }, { id: plain.task.id }] },
      ({ results }) =>
        results?.length !== 2 ||
        results[0].id !== id ||
        results[1].id !== plain.task.id ||
        results.some((r: Item) => r.completed?.status !== 'Completed')
          ? `results are ${JSON.stringify(results)}, not both tasks completed in order`
          : undefined,
    )

    await step(
      'omnifocus_complete_tasks',
      {
        tasks: [{ id: plain.task.id }],
        returnList: { type: 'tag', selector: tagName },
      },
      ({ results, list }) =>
        results?.[0]?.completed?.status === 'Completed' &&
        list?.kind === 'success' &&
        list.tasks?.length === 0 &&
        list.omitted === 0
          ? undefined
          : `repeat completion or empty tag list is wrong: ${JSON.stringify({ results, list })}`,
    )

    if (supported[0]) {
      const selector = supported[0].name
      await step(
        'omnifocus_complete_tasks',
        {
          tasks: [{ id: plain.task.id }],
          returnList: { type: 'perspective', selector },
        },
        ({ results, list }) =>
          results?.[0]?.completed?.status === 'Completed' &&
          list?.kind === 'success' &&
          list.source?.type === 'perspective' &&
          list.source.selector === selector &&
          Array.isArray(list.tasks) &&
          list.tasks.length <= 100 &&
          list.omitted >= 0 &&
          !list.tasks.some((t: Item) =>
            ['Completed', 'Dropped'].includes(t.status),
          )
            ? undefined
            : `returned perspective is wrong: ${JSON.stringify(list)}`,
      )
    } else {
      console.log(
        'SKIP returned perspective: no existing supported custom perspective',
      )
    }

    const [firstId, secondId] = Schema.decodeUnknownSync(
      Schema.Tuple([Schema.String, Schema.String]),
    )(
      await omnijs(
        `((projectId, name) => {
  const p = flattenedProjects.find((p) => p.id.primaryKey === projectId)
  p.sequential = true
  const first = new Task(name, p.ending)
  const second = new Task(name, p.ending)
  return JSON.stringify([first.id.primaryKey, second.id.primaryKey])
})(${JSON.stringify(projectId)}, ${JSON.stringify(name)})`,
      ),
    )
    await step('omnifocus_find_tasks', { project: projectId }, ({ tasks }) =>
      tasks?.some((t: Item) => t.id === secondId && t.status === 'Blocked')
        ? undefined
        : 'second sequential task was not initially blocked',
    )
    await step(
      'omnifocus_complete_tasks',
      {
        tasks: [{ id: firstId }],
        returnList: { type: 'project', selector: projectId },
      },
      ({ results, list }) =>
        results?.[0]?.completed?.status === 'Completed' &&
        list?.kind === 'success' &&
        !list.tasks?.some((t: Item) => t.id === firstId) &&
        list.tasks?.some(
          (t: Item) =>
            t.id === secondId && ['Available', 'Next'].includes(t.status),
        )
          ? undefined
          : `fresh project list did not show the newly available task: ${JSON.stringify(list)}`,
    )
    const missing = `${name} missing perspective`
    await step(
      'omnifocus_complete_tasks',
      {
        tasks: [{ id: secondId }],
        returnList: { type: 'perspective', selector: missing },
      },
      ({ results, list }) =>
        results?.[0]?.completed?.id === secondId &&
        results[0].completed.status === 'Completed' &&
        list?.kind === 'failure' &&
        list.source?.type === 'perspective' &&
        list.source.selector === missing &&
        list.error === 'OmniFocusPerspectiveNotFound' &&
        typeof list.message === 'string'
          ? undefined
          : `completion receipt or nested list failure is wrong: ${JSON.stringify({ results, list })}`,
    )

    const closed = await call('omnifocus_create_task', {
      name,
      project: dropped,
    })
    report(
      `omnifocus_create_task in a dropped project (${closed.ms} ms)`,
      closed.error?.error === 'OmniFocusProjectClosed'
        ? undefined
        : `expected OmniFocusProjectClosed, got ${JSON.stringify(closed.error ?? closed.content)}`,
      closed.error,
    )

    const toDrop = await step(
      'omnifocus_create_task',
      { name, project },
      ({ task }) => (task?.repeat === null ? undefined : 'created repeating'),
    )
    for (const attempt of ['first', 'again']) {
      await step(
        'omnifocus_drop_tasks',
        { ids: [toDrop.task.id] },
        ({ tasks }) =>
          tasks?.length === 1 &&
          tasks[0].id === toDrop.task.id &&
          tasks[0].status === 'Dropped'
            ? undefined
            : `dropping ${attempt} returned ${JSON.stringify(tasks)}, not the plain task dropped`,
      )
    }

    const repeating = await step(
      'omnifocus_create_task',
      {
        name,
        project,
        deferDate: today,
        repeat: { rule: 'FREQ=DAILY' },
      },
      ({ task }) =>
        task?.repeat?.rule === 'FREQ=DAILY'
          ? undefined
          : 'created not repeating',
    )
    const projectTaskIds = async () =>
      (
        await step(
          'omnifocus_find_tasks',
          { project: projectId, includeClosed: true },
          ({ omitted }) =>
            omitted === 0 ? undefined : `${omitted} tasks omitted`,
        )
      ).tasks
        .map((t: Item) => t.id)
        .sort()
        .join()
    const beforeDrop = await projectTaskIds()
    await step(
      'omnifocus_drop_tasks',
      { ids: [repeating.task.id] },
      ({ tasks: [task] }) =>
        task?.id !== repeating.task.id ||
        task.status !== 'Dropped' ||
        task.repeat?.rule !== 'FREQ=DAILY' ||
        task.deferDate !== repeating.task.deferDate
          ? `dropped repeating task is ${JSON.stringify(task)}, not dropped with its repeat and deferDate kept`
          : undefined,
    )
    const afterDrop = await projectTaskIds()
    report(
      'dropping a repeating task adds no task to the project',
      afterDrop === beforeDrop
        ? undefined
        : `task ids went from ${beforeDrop} to ${afterDrop}`,
    )

    const whole = await call('omnifocus_drop_tasks', { ids: [projectId] })
    report(
      `omnifocus_drop_tasks on a project itself (${whole.ms} ms)`,
      whole.error?.error === 'OmniFocusTaskIsProject'
        ? undefined
        : `expected OmniFocusTaskIsProject, got ${JSON.stringify(whole.error ?? whole.content)}`,
      whole.error,
    )
    await step('omnifocus_list_projects', {}, ({ projects }) => {
      const status = projects?.find((p: Item) => p.id === projectId)?.status
      return status === 'Active'
        ? undefined
        : `the throwaway project is ${status} after a refused drop`
    })
  } catch (e) {
    report('write checks', (e as Error).message)
  } finally {
    const cleanup = await omnijs(
      `((name, projects, tag) => {
  const tasks = () => flattenedTasks.filter((t) => t.name === name)
  const mine = () => flattenedProjects.filter((p) => projects.includes(p.name))
  const tagged = () => flattenedTags.filter((t) => t.name === tag)
  const deleted = { tasks: tasks().length, projects: mine().length, tags: tagged().length }
  tasks().filter((t) => t.parent === null || t.parent.name !== name).forEach((t) => deleteObject(t))
  mine().forEach((p) => deleteObject(p))
  tagged().forEach((t) => deleteObject(t))
  return JSON.stringify({ deleted, left: { tasks: tasks().length, projects: mine().length, tags: tagged().length } })
})(${JSON.stringify(name)}, ${JSON.stringify([project, dropped])}, ${JSON.stringify(tagName)})`,
    ).catch((e: Error) => ({ error: e.message }))
    const left = (cleanup as Item).left
    report(
      'cleanup',
      left?.tasks === 0 && left?.projects === 0 && left?.tags === 0
        ? undefined
        : 'tasks, projects or tags left behind',
      cleanup,
    )
  }
}

if (schedule) {
  const name = `swiss-mcp schedule verify (safe to delete) ${new Date().toISOString().slice(0, 19)}`
  const day = 24 * 60 * 60 * 1000
  const minute = (ms: number) =>
    new Date(Math.floor(ms / 60_000) * 60_000).toISOString()
  const dates = {
    soon: minute(Date.now() + 3 * day),
    due: minute(Date.now() + 7 * day),
    yesterday: minute(Date.now() - day),
    planned: minute(Date.now() + day),
  }
  const ids: Record<string, string> = {}
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b)
  // Each failed expectation, or undefined when all hold.
  const expectAll = (pairs: ReadonlyArray<[string, boolean]>) => {
    const failed = pairs.filter(([, ok]) => !ok).map(([label]) => label)
    return failed.length === 0 ? undefined : failed.join('; ')
  }
  const rowsOf = (content: Item) =>
    new Map<string, Item>(content.tasks.map((t: Item) => [t.id, t]))
  try {
    const made = (await omnijs(
      `((n, d) => {
  const seq = new Project(n + ' sequential')
  seq.sequential = true
  const laundry = new Task('Laundry', seq.ending)
  const wash = new Task('Wash', laundry.ending)
  const dry = new Task('Dry', laundry.ending)
  const pack = new Task('Pack', seq.ending)
  pack.estimatedMinutes = 25
  const skip = new Task('Skip me', seq.ending)
  const steps = new Task('Steps', seq.ending)
  steps.sequential = true
  const step1 = new Task('Step 1', steps.ending)
  const step2 = new Task('Step 2', steps.ending)
  skip.drop(true)

  const single = new Project(n + ' single actions')
  single.containsSingletonActions = true
  let setSequential = 'accepted'
  try { single.sequential = true } catch (e) { setSequential = String(e) }
  const loose1 = new Task('Loose 1', single.ending)
  const loose2 = new Task('Loose 2', single.ending)
  const done = new Task('Done', single.ending)
  done.markComplete()
  const gone = new Task('Gone', single.ending)
  gone.drop(true)
  const goneGroup = new Task('Gone group', single.ending)
  const goneChild = new Task('Gone child', goneGroup.ending)
  goneGroup.drop(true)
  const repeat = new Task('Repeat', single.ending)
  repeat.deferDate = new Date(d.yesterday)
  repeat.repetitionRule = new Task.RepetitionRule('FREQ=DAILY', null, Task.RepetitionScheduleType.Regularly, Task.AnchorDateKey.DeferDate, false)

  const hold = new Project(n + ' on hold')
  hold.status = Project.Status.OnHold
  const waiting = new Task('Waiting', hold.ending)

  const dated = new Project(n + ' dated')
  dated.deferDate = new Date(d.soon)
  dated.dueDate = new Date(d.due)
  const inherits = new Task('Inherits', dated.ending)
  inherits.plannedDate = new Date(d.planned)

  const all = { seq, single, hold, dated, laundry, wash, dry, pack, skip, steps, step1, step2, loose1, loose2, done, gone, goneGroup, goneChild, repeat, waiting, inherits }
  return JSON.stringify({
    ids: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.id.primaryKey])),
    single: { sequential: single.sequential, containsSingletonActions: single.containsSingletonActions, setSequential },
  })
})(${JSON.stringify(name)}, ${JSON.stringify(dates)})`,
    )) as Item
    Object.assign(ids, made.ids)
    console.log(
      `  single-actions project after setting sequential: ${JSON.stringify(made.single)}`,
    )

    const tracked = [
      ids.wash,
      ids.done,
      ids.gone,
      ids.goneChild,
      'swiss-mcp-no-such-id',
      ids.repeat,
      ids.wash,
    ]
    const plain = await step('omnifocus_schedule_snapshot', {}, () => undefined)
    const before = await step(
      'omnifocus_schedule_snapshot',
      { trackedTaskIds: tracked },
      (c) => {
        const rows = rowsOf(c)
        const row = (k: string) => rows.get(ids[k] ?? '') ?? {}
        const preds = (k: string) => row(k).predecessorIds
        const reasons = (k: string) => row(k).availability?.reasons
        for (const k of [
          'laundry',
          'wash',
          'pack',
          'steps',
          'step1',
          'loose1',
          'loose2',
          'repeat',
          'waiting',
          'inherits',
        ]) {
          console.log(`  ${k}: ${JSON.stringify(row(k).availability)}`)
        }
        return expectAll([
          [
            'trackedTaskIds narrowed or reordered tasks',
            same(
              c.tasks.map((t: Item) => t.id),
              plain.tasks.map((t: Item) => t.id),
            ),
          ],
          [
            'a project root, a closed task or the dropped sibling is a row',
            [
              'seq',
              'single',
              'hold',
              'dated',
              'skip',
              'done',
              'gone',
              'goneGroup',
              'goneChild',
            ].every((k) => !rows.has(ids[k] ?? '')),
          ],
          [
            'Laundry is not a group waiting for Wash and Dry',
            row('laundry').kind === 'actionGroup' &&
              same(preds('laundry'), [ids.wash, ids.dry]),
          ],
          [
            'Wash or Dry has a predecessor',
            same(preds('wash'), []) && same(preds('dry'), []),
          ],
          [
            'Pack does not wait for Laundry alone',
            same(preds('pack'), [ids.laundry]),
          ],
          [
            'Pack lost its estimate, or Wash got one',
            row('pack').estimatedMinutes === 25 &&
              row('wash').estimatedMinutes === null,
          ],
          [
            'Steps does not skip the dropped sibling to Pack and wait for Step 2',
            same(preds('steps'), [ids.pack, ids.step2]),
          ],
          [
            'Step 1 does not inherit Pack, or Step 2 does not follow Step 1',
            same(preds('step1'), [ids.pack]) &&
              same(preds('step2'), [ids.step1]),
          ],
          [
            'Pack or Step 1 is not blocked by a predecessor',
            reasons('pack')?.includes('predecessor') &&
              reasons('step1')?.includes('predecessor'),
          ],
          [
            'Laundry, blocked by OmniFocus while Wash and Dry remain, is not blocked by them alone',
            same(row('laundry').availability, {
              blocked: true,
              reasons: ['predecessor'],
            }),
          ],
          [
            'the single-actions project orders its tasks, though OmniFocus calls it sequential',
            same(preds('loose1'), []) &&
              same(preds('loose2'), []) &&
              row('loose2').availability?.blocked === false,
          ],
          [
            'the on-hold task is not blocked for onHold alone with no defer date',
            row('waiting').availability?.blocked === true &&
              same(reasons('waiting'), ['onHold']) &&
              row('waiting').effectiveDeferDate === null,
          ],
          [
            'the dated project task did not inherit its dates',
            row('inherits').effectiveDeferDate === dates.soon &&
              row('inherits').effectiveDueDate === dates.due,
          ],
          [
            'the dated project task is not blocked as deferred',
            same(reasons('inherits'), ['deferred']),
          ],
          [
            'the repeating task does not show its defer date',
            row('repeat').effectiveDeferDate === dates.yesterday,
          ],
          [
            'tracked is not open, completed, dropped, dropped, notFound, open',
            same(
              c.tracked.map((t: Item) => t.status),
              ['open', 'completed', 'dropped', 'dropped', 'notFound', 'open'],
            ),
          ],
        ])
      },
    )

    const advanced = (await omnijs(
      `((ids) => {
  Task.byIdentifier(ids.wash).markComplete()
  const repeat = Task.byIdentifier(ids.repeat)
  return JSON.stringify({ clone: repeat.markComplete().id.primaryKey })
})(${JSON.stringify(ids)})`,
    )) as Item
    ids.clone = advanced.clone
    const oldDefer = rowsOf(before).get(ids.repeat ?? '')?.effectiveDeferDate
    await step(
      'omnifocus_schedule_snapshot',
      { trackedTaskIds: [ids.wash, ids.repeat, ids.clone] },
      (c) => {
        const rows = rowsOf(c)
        const row = (k: string) => rows.get(ids[k] ?? '') ?? {}
        return expectAll([
          ['Wash is still a row', !rows.has(ids.wash ?? '')],
          [
            'an edge still names Wash',
            c.tasks.every((t: Item) => !t.predecessorIds.includes(ids.wash)),
          ],
          [
            'Laundry does not wait for Dry alone',
            same(row('laundry').predecessorIds, [ids.dry]),
          ],
          [
            'Pack does not still wait for Laundry',
            same(row('pack').predecessorIds, [ids.laundry]),
          ],
          [
            'the repeating task did not move on under its id',
            ids.clone !== ids.repeat &&
              (row('repeat').effectiveDeferDate ?? '') > (oldDefer ?? ''),
          ],
          ['the completed occurrence is a row', !rows.has(ids.clone ?? '')],
          [
            'tracked is not completed, open, completed',
            same(
              c.tracked.map((t: Item) => t.status),
              ['completed', 'open', 'completed'],
            ),
          ],
        ])
      },
    )
  } catch (e) {
    report('schedule checks', (e as Error).message)
  } finally {
    // Only the projects this run made, by their unique names; their tasks go with them. A deleted object can't be read
    // again in the same call, so a second call checks what is left.
    const mine = `flattenedProjects.filter((p) => p.name.startsWith(${JSON.stringify(`${name} `)}))`
    const cleanup = await omnijs(
      `(() => {
  const deleted = ${mine}.length
  ${mine}.forEach((p) => deleteObject(p))
  return JSON.stringify(deleted)
})()`,
    )
      .then(async (deleted) => ({
        deleted,
        ...((await omnijs(
          `JSON.stringify({ projects: ${mine}.length, ids: ${JSON.stringify(Object.values(ids))}.filter((id) => Task.byIdentifier(id) !== null) })`,
        )) as Item),
      }))
      .catch((e: Error) => ({ error: e.message }))
    report(
      'schedule cleanup',
      (cleanup as Item).projects === 0 && (cleanup as Item).ids?.length === 0
        ? undefined
        : 'projects or tasks left behind',
      cleanup,
    )
  }
}

if (parity && supported.length > 0) {
  // JXA window ids move between tabs when a tab opens, and OmniJS tab.close() leaves the tab open. So the temporary
  // tab ends on a perspective none of the user's windows was showing, and JXA closes the one window showing it.
  const candidates = (listed?.perspectives ?? []).map((p: Item) => p.name)
  const jxa = `function run(argv) {
  const of = Application('OmniFocus')
  const shown = of.windows().map((w) => { try { return w.perspectiveName() } catch (e) { return null } })
  const marker = JSON.parse(argv[1]).find((name) => !shown.includes(name))
  if (marker === undefined) throw new Error('every custom perspective is open in a window, so the temporary tab could not be told apart')
  try {
    return of.evaluateJavascript(argv[0].replace('__MARKER__', () => JSON.stringify(marker)))
  } finally {
    delay(0.3)
    const mine = of.windows().filter((w) => { try { return w.perspectiveName() === marker } catch (e) { return false } })
    if (mine.length === 1) mine[0].close()
    console.log(mine.length === 1 ? 'closed the temporary tab' : 'left ' + mine.length + ' window(s) showing ' + marker + ' open; close the temporary tab by hand')
  }
}`
  const source = `(async (ids, marker) => {
  const tab = await document.newTabOnWindow(document.windows[0])
  const rendered = {}
  try {
    for (const id of ids) {
      tab.perspective = Perspective.Custom.byIdentifier(id)
      const seen = []
      tab.content.rootNode.apply((node) => {
        if (node.object instanceof Task) seen.push(node.object.id.primaryKey)
      })
      rendered[id] = seen
    }
  } finally {
    tab.perspective = Perspective.Custom.byName(marker)
  }
  return JSON.stringify(rendered)
})(${JSON.stringify(supported.map((p) => p.id))}, __MARKER__)`
  try {
    const rendered = (await omnijs(
      source,
      jxa,
      JSON.stringify(candidates),
    )) as Record<string, ReadonlyArray<string>>
    for (const p of supported) {
      const ours = shown.get(p.id) ?? []
      const theirs = new Set(rendered[p.id] ?? [])
      const onlyOurs = ours.filter((t) => !theirs.has(t.id))
      const onlyTheirs = [...theirs].filter(
        (id) => !ours.some((t) => t.id === id),
      )
      report(
        `parity ${p.name} (ours ${ours.length}, OmniFocus ${theirs.size})`,
        onlyOurs.length + onlyTheirs.length === 0
          ? undefined
          : `only ours: ${onlyOurs.map((t) => t.name).join('; ') || 'none'}; only OmniFocus: ${onlyTheirs.join(', ') || 'none'}`,
      )
    }
  } catch (e) {
    report('parity', (e as Error).message)
  }
}

console.log(
  failures === 0 ? 'all checks passed' : `${failures} check(s) failed`,
)
process.exit(failures === 0 ? 0 : 1)
