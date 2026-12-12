import {
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import { Tool, Toolkit } from 'effect/ai'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  OmniFocusFailed,
  OmniFocusOutputInvalid,
  OmniFocusPerspectiveAmbiguous,
  OmniFocusPerspectiveNotFound,
  OmniFocusPerspectiveUnsupported,
  OmniFocusTimedOut,
} from './omnifocus-errors.ts'
import type { OmniFocusError } from './omnifocus-errors.ts'
import {
  CompleteResults,
  CompleteScheduledTaskParams,
  ScheduledCompletion,
  CompleteTasksParams,
  CompleteTasksResponse,
  CreatedProject,
  CreatedTag,
  CreateProjectParams,
  CreateTagParams,
  CreateTaskParams,
  DroppedTasks,
  DropTasksParams,
  FindTasksParams,
  FoundTasks,
  PerspectiveInfo,
  PerspectiveList,
  PerspectiveParams,
  ProjectList,
  ScheduleSnapshot,
  ScheduleSnapshotParams,
  ScriptFailure,
  Snapshot,
  TagList,
  Task,
  TaskResult,
  ToolFailure,
  UpdateTaskParams,
} from './omnifocus-schema.ts'
import type { ReturnedList, ReturnListSource } from './omnifocus-schema.ts'
import {
  completeScheduledTask,
  completeTasks,
  createProject,
  createTag,
  createTask,
  dropTasks,
  findTasks,
  listPerspectives,
  listProjects,
  listTags,
  program,
  scheduleSnapshot,
  snapshot,
  updateTask,
} from './omnifocus-scripts.ts'
import { perspectiveFilter } from './perspectives.ts'

const OUTPUT_LIMIT = 4096
const FIND_LIMIT = 100

// Hands one OmniJS program to OmniFocus (Omni Automation, which needs OmniFocus Pro) and prints what it returns.
export const JXA =
  "function run(argv) { return Application('OmniFocus').evaluateJavascript(argv[0]) }"

type JsonCodec = Schema.Codec<unknown, unknown>

export class OmniFocus extends Context.Service<
  OmniFocus,
  {
    // Runs an OmniJS program (see omnifocus-scripts.ts) and decodes the JSON it returns with `output`.
    readonly evaluate: <O extends JsonCodec>(
      operation: string,
      source: string,
      output: O,
      timeout?: Duration.Input
    ) => Effect.Effect<O['Type'], OmniFocusError>
  }
>()('swiss-mcp/OmniFocus') {
  static readonly layer = Layer.effect(
    OmniFocus,
    Effect.gen(function* make() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // Overridable so the whole server can be exercised against a fake osascript on machines without OmniFocus.
      const bin = yield* Config.String('SWISS_OSASCRIPT_BIN').pipe(
        Config.withDefault('/usr/bin/osascript')
      )
      // OmniFocus handles one Apple Event at a time, so calls queue here rather than pile up there.
      const lock = yield* Semaphore.make(1)

      const exec = Effect.fn('OmniFocus.exec')(function* exec(source: string) {
        const handle = yield* spawner.spawn(
          ChildProcess.make(bin, ['-l', 'JavaScript', '-e', JXA, source], {
            stdin: 'ignore',
          })
        )
        const [stdout, stderr, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 'unbounded' }
        )
        return { stdout, stderr, code: Number(code) }
      }, Effect.scoped)

      const evaluate = Effect.fn('OmniFocus.evaluate')(function* evaluate<
        O extends JsonCodec,
      >(
        operation: string,
        source: string,
        output: O,
        timeout: Duration.Input = '30 seconds'
      ): Effect.fn.Return<O['Type'], OmniFocusError> {
        const failed = (exitCode: number, stderr: string, detail: string) =>
          new OmniFocusFailed({
            exitCode,
            stderr,
            message: `OmniFocus ${operation} failed (exit ${exitCode}): ${detail}`,
          })
        const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(timeout))

        const result = yield* lock.withPermit(
          exec(source).pipe(
            Effect.mapError((cause) => failed(-1, '', cause.message)),
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new OmniFocusTimedOut({
                    timeoutMs,
                    message: `OmniFocus ${operation} timed out after ${timeoutMs} ms. It may still have run, so do not retry blindly. A pending macOS Automation permission prompt is the usual cause.`,
                  })
                ),
            })
          )
        )

        if (result.code !== 0) {
          const stderr = result.stderr.trim()
          return yield* failed(
            result.code,
            result.stderr,
            stderr.includes('-1743')
              ? `${stderr} Allow it to control OmniFocus in System Settings > Privacy & Security > Automation.`
              : stderr || 'no stderr'
          )
        }

        const invalid = (cause: { readonly message: string }) =>
          new OmniFocusOutputInvalid({
            output: result.stdout.slice(0, OUTPUT_LIMIT),
            message: `OmniFocus ${operation} ran, but its output is invalid, so any changes it made have already happened: ${cause.message}`,
          })
        const json = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Unknown)
        )(result.stdout).pipe(Effect.mapError(invalid))
        const refusal = Schema.decodeUnknownOption(ScriptFailure)(json)
        if (Option.isSome(refusal)) {
          return yield* refusal.value
        }
        return yield* Schema.decodeUnknownEffect(output)(json).pipe(
          Effect.mapError(invalid)
        )
      })

      return OmniFocus.of({ evaluate })
    })
  )
}

const omnifocusTool = <
  const N extends string,
  P extends Schema.Top,
  S extends Schema.Top,
>(
  name: N,
  description: string,
  parameters: P,
  success: S,
  effect: 'reads' | 'adds' | 'changes'
) =>
  Tool.make(name, {
    description,
    parameters,
    success,
    failure: ToolFailure,
    failureMode: 'return',
  })
    .annotate(Tool.Strict, true)
    .annotate(Tool.Readonly, effect === 'reads')
    .annotate(Tool.Destructive, effect === 'changes')
    .annotate(Tool.OpenWorld, false)

const dates =
  "Dates are this Mac's local time; a date without a time gets OmniFocus's default start time (deferDate) or default due time (dueDate)."
const repeats =
  'repeat.rule is an RFC 5545 RRULE body, e.g. FREQ=DAILY (every day), FREQ=DAILY;INTERVAL=3 (every 3 days), FREQ=WEEKLY (every week), FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR (weekdays), FREQ=WEEKLY;BYDAY=SA,SU (weekends), FREQ=MONTHLY (every month).'
const stored = 'Returns the task as OmniFocus stored it.'

export const OmniFocusToolkit = Toolkit.make(
  omnifocusTool(
    'omnifocus_list_perspectives',
    "List your OmniFocus custom perspectives. supported says whether omnifocus_perspective_tasks can work out a perspective's tasks; unsupportedReason says why not. Built-in perspectives such as Inbox and Forecast are not listed.",
    Tool.EmptyParams,
    Schema.Struct({ perspectives: Schema.Array(PerspectiveInfo) }),
    'reads'
  ),
  omnifocusTool(
    'omnifocus_perspective_tasks',
    "The tasks an OmniFocus custom perspective shows, worked out from the perspective's own filter rules over every remaining task. They come in OmniFocus database order (Inbox first), not the perspective's sort order, and without its grouping. A project the perspective matches is listed as a task whose project is itself. A perspective with a rule this server can't evaluate fails, naming the rule; omnifocus_list_perspectives shows which are supported.",
    PerspectiveParams,
    Schema.Struct({ perspective: Schema.String, tasks: Schema.Array(Task) }),
    'reads'
  ),
  omnifocusTool(
    'omnifocus_find_tasks',
    `Find OmniFocus tasks anywhere in the database, not just in one perspective: by part of the name, by project, by tag, or any mix of them. With none of them, every remaining task. Only remaining tasks (neither completed nor dropped) unless includeClosed. They come in OmniFocus database order (Inbox first), at most ${FIND_LIMIT}; omitted counts the rest. A project is listed as a task whose project is itself.`,
    FindTasksParams,
    FoundTasks,
    'reads'
  ),
  omnifocusTool(
    'omnifocus_schedule_snapshot',
    "Every remaining OmniFocus action, for planning when to do what: Inbox, deferred, blocked and on-hold ones included, each once, in database order, with no cap. Projects themselves are not listed. tagIds are direct. tags lists every tag by id and parentId (null at roots), even unused ones. Check the configured ID exists, then follow parentId from each direct tag to match nested tags. projectId is null in the Inbox. flagged, plannedDate and repeat are direct. effectiveFlagged includes inherited flags. plannedDate is a preference only. Dates are UTC ISO 8601 instants. Unset dates, repeat and estimatedMinutes are null. effectiveDeferDate and effectiveDueDate include dates inherited from the action group or project. Never use effectiveDeferDate for completion. For conditional completion, keep completionToken with the displayed action and send it to omnifocus_complete_scheduled_task. Null means unavailable. predecessorIds are direct edges from the structure of sequential projects and action groups only: a task waits for the remaining task just before it, or, when it is first, for whatever its group waits for, and an action group waits for the tasks inside it that finish it. availability is OmniFocus's current Blocked status, with reasons: deferred, predecessor (an action group is blocked while tasks inside it remain), onHold, or unknown when none of those explains it. trackedTaskIds are looked up in tracked as open, completed, dropped or notFound and do not narrow tasks. The snapshot is whole or the call fails.",
    ScheduleSnapshotParams,
    ScheduleSnapshot,
    'reads'
  ),
  omnifocusTool(
    'omnifocus_list_tags',
    'List your OmniFocus tags in OmniFocus order, each with its full path (parent first, e.g. Slot/Morning) and status. The OmniFocus task tools take a tag by id, by path, or by a name only one tag has.',
    Tool.EmptyParams,
    TagList,
    'reads'
  ),
  omnifocusTool(
    'omnifocus_list_projects',
    'List your OmniFocus projects in OmniFocus order, whatever their status, each with its full path (parent folder first, e.g. Domestic/Housekeeping) and status. The OmniFocus task tools take a project by id, by path, or by a name only one project has.',
    Tool.EmptyParams,
    ProjectList,
    'reads'
  ),
  omnifocusTool(
    'omnifocus_create_tag',
    'Make an OmniFocus tag, at the end of the top-level tags or of the tags inside parent. If a tag with that name is already in that place, it is returned as it is with created false, so a retry makes no second one. Returns the tag with its full path, as omnifocus_list_tags lists it.',
    CreateTagParams,
    CreatedTag,
    'adds'
  ),
  omnifocusTool(
    'omnifocus_create_project',
    "Make an active OmniFocus project at the end of the top level or of a folder that already exists, with OmniFocus's defaults for everything else. If an active or on-hold project with that name is already in that place, it is returned as it is with created false, so a retry makes no second one; a completed or dropped one doesn't count. Returns the project with its full path, as omnifocus_list_projects lists it.",
    CreateProjectParams,
    CreatedProject,
    'adds'
  ),
  omnifocusTool(
    'omnifocus_create_task',
    `Add a task to the end of an OmniFocus project, or to the Inbox when no project is given, as Quick Entry does. ${dates} Tags and projects must already exist; omnifocus_create_tag and omnifocus_create_project make them. A completed or dropped project is refused, since adding to it would reopen it or drop the task. ${repeats} ${stored}`,
    CreateTaskParams,
    TaskResult,
    'adds'
  ),
  omnifocusTool(
    'omnifocus_update_task',
    `Change one OmniFocus task. Fields you leave out stay as they are; to remove deferDate, dueDate or repeat, name it in clear. project moves the task to the end of that project, and naming project in clear moves it to the Inbox; a task already there is not moved. A project itself, as omnifocus_perspective_tasks may list it, can't be moved. tags replaces all of the task's tags ([] removes them). repeat changes only the fields you give and keeps the rest of the existing rule; for a task that does not repeat yet it needs a rule. ${dates} ${repeats} ${stored}`,
    UpdateTaskParams,
    TaskResult,
    'changes'
  ),
  omnifocusTool(
    'omnifocus_complete_scheduled_task',
    'Complete one open action only if it still matches the schedule snapshot the user saw. Send its id and completionToken. A changed outcome made no write. Refresh the schedule and ask the user to check it. Never automatically retry an uncertain completion.',
    CompleteScheduledTaskParams,
    ScheduledCompletion,
    'changes'
  ),
  omnifocusTool(
    'omnifocus_complete_tasks',
    "Complete one or more OmniFocus tasks, or with skip drop just the current occurrence of a repeating one. Every task is checked before any changes: if one can't be completed, nothing changes and the error names each one that can't. For a repeating task, supply its direct deferDate (including null), never the snapshot's effectiveDeferDate. A mismatch refuses the batch. The same id and date can match a later occurrence, so never automatically retry completion or skip. If you need to verify a specific occurrence, open the task in OmniFocus. A task that does not repeat needs no deferDate, and completing it again changes nothing. Don't list a task twice, or with a group or project it is inside, since completing it can complete that too. Optional returnList reads a perspective, project or tag after completion, at most 100 tasks with omitted counting the rest. The read is separate, not atomic with completion. A list failure retains the completion results; retry only the read.",
    CompleteTasksParams,
    CompleteTasksResponse,
    'changes'
  ),
  omnifocusTool(
    'omnifocus_drop_tasks',
    "Drop one or more OmniFocus tasks, every occurrence of a repeating one; to drop just the current occurrence, use omnifocus_complete_tasks with skip. Every task is checked before any changes: if one can't be dropped, nothing changes and the error names each one that can't. A dropped task stays dropped on a retry, and a completed one is left completed. Dropping a task also drops the tasks inside it. A project itself, as omnifocus_perspective_tasks or omnifocus_find_tasks may list it, can't be dropped here. Returns each task as OmniFocus stored it.",
    DropTasksParams,
    DroppedTasks,
    'changes'
  )
)

const toTask = (t: Snapshot['tasks'][number]): Task => ({
  id: t.id,
  name: t.name,
  note: t.note,
  status: t.status,
  deferDate: t.deferDate,
  dueDate: t.dueDate,
  plannedDate: t.plannedDate,
  tags: t.tags,
  project: t.project,
  repeat: t.repeat,
})

export const OmniFocusToolkitLive = OmniFocusToolkit.toLayer(
  Effect.gen(function* OmniFocusToolkitLive() {
    const omnifocus = yield* OmniFocus
    const toFailure = Effect.mapError((e: OmniFocusError) => ({
      error: e._tag,
      message: e.message,
    }))

    const perspectiveTasks = Effect.fn('OmniFocus.perspectiveTasks')(
      function* perspectiveTasks(name: string) {
        const { tags, tasks, perspectives } = yield* omnifocus.evaluate(
          'snapshot',
          program(snapshot, {}),
          Snapshot
        )
        const [perspective, ...others] = perspectives.filter(
          (p) => p.name === name
        )
        if (perspective === undefined) {
          return yield* new OmniFocusPerspectiveNotFound({
            perspective: name,
            message: `No OmniFocus custom perspective is named "${name}". Built-in perspectives such as Forecast are not supported; omnifocus_list_perspectives lists the custom ones.`,
          })
        }
        if (others.length > 0) {
          return yield* new OmniFocusPerspectiveAmbiguous({
            perspective: name,
            message: `${others.length + 1} OmniFocus custom perspectives are named "${name}"; rename the extras in OmniFocus so the right one is used.`,
          })
        }
        const filter = perspectiveFilter(
          perspective.rules,
          perspective.aggregation,
          tags
        )
        if (Result.isFailure(filter)) {
          return yield* new OmniFocusPerspectiveUnsupported({
            perspective: name,
            reason: filter.failure,
            message: `The tasks of the OmniFocus perspective "${name}" can't be worked out here: ${filter.failure}.`,
          })
        }
        return {
          perspective: name,
          tasks: tasks.filter(filter.success).map(toTask),
        }
      }
    )

    const find = (p: FindTasksParams) =>
      omnifocus.evaluate(
        'find tasks',
        program(findTasks, { ...p, limit: FIND_LIMIT }),
        FoundTasks
      )

    const readReturnedList = (source: ReturnListSource) => {
      switch (source.type) {
        case 'perspective': {
          return perspectiveTasks(source.selector).pipe(
            Effect.map(({ tasks }) => ({
              tasks: tasks.slice(0, FIND_LIMIT),
              omitted: Math.max(0, tasks.length - FIND_LIMIT),
            }))
          )
        }
        case 'project': {
          return find({ project: source.selector })
        }
        case 'tag': {
          return find({ tag: source.selector })
        }
        default: {
          const exhaustive: never = source.type
          return exhaustive
        }
      }
    }

    return {
      omnifocus_list_perspectives: () =>
        omnifocus
          .evaluate(
            'list perspectives',
            program(listPerspectives, {}),
            PerspectiveList
          )
          .pipe(
            Effect.map(({ tags, perspectives }) => ({
              perspectives: perspectives.map(
                ({ id, name, rules, aggregation }) =>
                  Result.match(perspectiveFilter(rules, aggregation, tags), {
                    onSuccess: () => ({ id, name, supported: true }),
                    onFailure: (reason) => ({
                      id,
                      name,
                      supported: false,
                      unsupportedReason: reason,
                    }),
                  })
              ),
            })),
            toFailure
          ),
      omnifocus_perspective_tasks: ({ perspective }) =>
        perspectiveTasks(perspective).pipe(toFailure),
      omnifocus_find_tasks: (p) => find(p).pipe(toFailure),
      omnifocus_schedule_snapshot: (p) =>
        omnifocus
          .evaluate(
            'schedule snapshot',
            program(scheduleSnapshot, p),
            ScheduleSnapshot
          )
          .pipe(toFailure),
      omnifocus_list_tags: () =>
        omnifocus
          .evaluate('list tags', program(listTags, {}), TagList)
          .pipe(toFailure),
      omnifocus_list_projects: () =>
        omnifocus
          .evaluate('list projects', program(listProjects, {}), ProjectList)
          .pipe(toFailure),
      omnifocus_create_tag: (p) =>
        omnifocus
          .evaluate('create tag', program(createTag, p), CreatedTag)
          .pipe(toFailure),
      omnifocus_create_project: (p) =>
        omnifocus
          .evaluate('create project', program(createProject, p), CreatedProject)
          .pipe(toFailure),
      omnifocus_create_task: (p) =>
        omnifocus
          .evaluate('create task', program(createTask, p), TaskResult)
          .pipe(toFailure),
      omnifocus_update_task: (p) =>
        omnifocus
          .evaluate('update task', program(updateTask, p), TaskResult)
          .pipe(toFailure),
      omnifocus_complete_scheduled_task: (p) =>
        omnifocus
          .evaluate(
            'complete scheduled task',
            program(completeScheduledTask, p),
            ScheduledCompletion
          )
          .pipe(toFailure),
      omnifocus_complete_tasks: (p) =>
        Effect.gen(function* omnifocus_complete_tasks() {
          const receipt = yield* omnifocus.evaluate(
            'complete tasks',
            program(completeTasks, { tasks: p.tasks }),
            CompleteResults
          )
          const source = p.returnList
          if (source === undefined) {
            return receipt
          }
          const list = yield* readReturnedList(source).pipe(
            Effect.match({
              onSuccess: (found) =>
                ({ kind: 'success', source, ...found }) satisfies ReturnedList,
              onFailure: (e) =>
                ({
                  kind: 'failure',
                  source,
                  error: e._tag,
                  message: e.message,
                }) satisfies ReturnedList,
            })
          )
          return { ...receipt, list }
        }).pipe(toFailure),
      omnifocus_drop_tasks: (p) =>
        omnifocus
          .evaluate('drop tasks', program(dropTasks, p), DroppedTasks)
          .pipe(toFailure),
    }
  })
)
