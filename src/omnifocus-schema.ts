import { Option, Predicate, Schema, SchemaGetter } from 'effect'
import {
  OmniFocusFolderAmbiguous,
  OmniFocusFolderNotFound,
  OmniFocusNotRepeating,
  OmniFocusOccurrenceMoved,
  OmniFocusOccurrenceRequired,
  OmniFocusProjectAmbiguous,
  OmniFocusProjectClosed,
  OmniFocusProjectNotFound,
  OmniFocusRepeatInvalid,
  OmniFocusTagAmbiguous,
  OmniFocusTagNotFound,
  OmniFocusTaskIsProject,
  OmniFocusTasksOverlap,
  OmniFocusTaskNotFound,
  OmniFocusUpdateConflict,
} from './omnifocus-errors.ts'

// Dates are local wall-clock time on this Mac, to the minute. The OmniJS scripts read and write them by their local
// components, so nothing on this side does time-zone math.
const LocalMinute = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u, {
    message: 'must be YYYY-MM-DD HH:mm in local time',
  })
)
// JS Date would roll "2026-02-30" forward to March 2, so the written fields must read back unchanged.
const exists = Schema.makeFilter<string>((s) => {
  const [y, mo, d, h = 0, mi = 0] = s.split(/[- :]/u).map(Number)
  const back = new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, d, h, mi))
  return back.getUTCFullYear() === y &&
    back.getUTCMonth() + 1 === mo &&
    back.getUTCDate() === d &&
    back.getUTCHours() === h &&
    back.getUTCMinutes() === mi
    ? undefined
    : `${s} does not exist`
})
// This Effect version publishes neither `pattern` nor checks after a custom filter in the tool's JSON Schema, so the
// description is what tells an MCP client the format; it is attached before the date-exists filter.
const LocalDate = (defaultTime: string) =>
  Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/u, {
      message: 'must be YYYY-MM-DD or YYYY-MM-DD HH:mm in local time',
    })
  )
    .annotate({
      description: `Local date on this Mac as YYYY-MM-DD HH:mm (e.g. 2026-10-27 09:30), or YYYY-MM-DD for OmniFocus's ${defaultTime} on that day.`,
    })
    .check(exists)

const Status = Schema.Literals([
  'Available',
  'Blocked',
  'Completed',
  'Dropped',
  'DueSoon',
  'Next',
  'Overdue',
]).annotate({ description: "OmniFocus's own task status, as it reports it." })
const Schedule = Schema.Literals(['regularly', 'fromCompletion'])
const Anchor = Schema.Literals(['deferDate', 'dueDate', 'plannedDate'])

export const Repeat = Schema.Struct({
  rule: Schema.String,
  schedule: Schedule,
  anchor: Anchor,
  catchUp: Schema.Boolean,
})

export const Task = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  note: Schema.String,
  status: Status,
  deferDate: Schema.NullOr(LocalMinute),
  dueDate: Schema.NullOr(LocalMinute),
  plannedDate: Schema.NullOr(LocalMinute),
  tags: Schema.Array(Schema.String).annotate({
    description: 'Tag paths, parent first, e.g. "Slot/Morning".',
  }),
  project: Schema.NullOr(Schema.String).annotate({
    description:
      'The containing project as its full path, parent folder first, e.g. "Domestic/Housekeeping"; null for an Inbox task.',
  }),
  repeat: Schema.NullOr(Repeat),
})
export type Task = typeof Task.Type

const RawPerspective = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  rules: Schema.Unknown,
  aggregation: Schema.Unknown,
})

const TagTree = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    parentId: Schema.NullOr(Schema.String),
  })
)

export const PerspectiveList = Schema.Struct({
  tags: TagTree,
  perspectives: Schema.Array(RawPerspective),
})

// Open tasks only (neither Completed nor Dropped), in database order, with what the perspective rules look at.
export const Snapshot = Schema.Struct({
  tags: TagTree,
  tasks: Schema.Array(
    Schema.Struct({
      ...Task.fields,
      tagIds: Schema.Array(Schema.String),
      leaf: Schema.Boolean,
      effectiveDeferDate: Schema.NullOr(LocalMinute),
    })
  ),
  perspectives: Schema.Array(RawPerspective),
})
export type Snapshot = typeof Snapshot.Type

export const PerspectiveInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  supported: Schema.Boolean,
  unsupportedReason: Schema.optional(Schema.String),
})

const TagInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  status: Schema.Literals(['Active', 'OnHold', 'Dropped']),
})

const ProjectInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  status: Schema.Literals(['Active', 'OnHold', 'Done', 'Dropped']),
})

export const TagList = Schema.Struct({ tags: Schema.Array(TagInfo) })

export const ProjectList = Schema.Struct({
  projects: Schema.Array(ProjectInfo),
})

const Created = Schema.Boolean.annotate({
  description:
    'false when one by that name was already there, which is returned as it is.',
})

export const CreatedTag = Schema.Struct({ tag: TagInfo, created: Created })

export const CreatedProject = Schema.Struct({
  project: ProjectInfo,
  created: Created,
})

export const TaskResult = Schema.Struct({ task: Task })

export const CompleteResults = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      completed: Schema.NullOr(Task).annotate({
        description:
          'The occurrence that was completed. With skip, the dropped occurrence, or null if OmniFocus kept no record of it.',
      }),
      next: Schema.NullOr(Task).annotate({
        description:
          'The task again with its next occurrence, or null when it does not repeat (any more).',
      }),
    })
  ).annotate({ description: 'One per task, in the order given.' }),
})

// What an OmniJS script answers instead of its result when it refuses to act: one of these errors, encoded as
// { _tag, message }.
export const ScriptFailure = Schema.Union([
  OmniFocusTaskNotFound,
  OmniFocusTagNotFound,
  OmniFocusTagAmbiguous,
  OmniFocusProjectNotFound,
  OmniFocusProjectAmbiguous,
  OmniFocusProjectClosed,
  OmniFocusTaskIsProject,
  OmniFocusRepeatInvalid,
  OmniFocusNotRepeating,
  OmniFocusUpdateConflict,
  OmniFocusOccurrenceMoved,
  OmniFocusOccurrenceRequired,
  OmniFocusTasksOverlap,
  OmniFocusFolderNotFound,
  OmniFocusFolderAmbiguous,
])
export type ScriptFailure = typeof ScriptFailure.Encoded

const NonEmpty = Schema.String.check(Schema.isNonEmpty())

// An optional tool parameter. The tool's JSON Schema lets a client send null for it, so null reads as left out.
// Removing a value is only ever asked for through `clear`.
const Omittable = <S extends Schema.Top>(s: S) =>
  Schema.optionalKey(Schema.NullOr(Schema.toEncoded(s))).pipe(
    Schema.decodeTo(Schema.optionalKey(s), {
      decode: SchemaGetter.transformOptional(
        Option.filter(Predicate.isNotNull)
      ),
      encode: SchemaGetter.passthroughSupertype(),
    })
  )

const TaskName = NonEmpty
const TaskId = NonEmpty.annotate({
  description: "The task's id, as an OmniFocus tool returned it.",
})
const TagRefs = Schema.Array(NonEmpty).annotate({
  description:
    'Tags by id, by full path such as "Slot/Morning", or by a name only one tag has. An unknown or ambiguous tag is an error; omnifocus_create_tag makes a new one.',
})
const ProjectRef = NonEmpty.annotate({
  description:
    'A project by id, by full path such as "Domestic/Housekeeping", or by a name only one project has. An unknown or ambiguous project is an error, and so is a completed or dropped one; omnifocus_create_project makes a new one.',
})
const DeferDate = LocalDate('default start time (Settings > Dates & Times)')
const DueDate = LocalDate('default due time (Settings > Dates & Times)')

const RepeatOptions = {
  schedule: Omittable(
    Schedule.annotate({
      description:
        "regularly: the next occurrence follows the assigned dates. fromCompletion: it is counted from when this one is completed or dropped. Omit for OmniFocus's default.",
    })
  ),
  anchor: Omittable(
    Anchor.annotate({
      description:
        "The date OmniFocus uses to work out the next occurrence. Omit for OmniFocus's default.",
    })
  ),
  catchUp: Omittable(
    Schema.Boolean.annotate({
      description:
        "Whether completing or dropping skips any occurrences already in the past (schedule regularly only). Omit for OmniFocus's default.",
    })
  ),
}
const Rule = NonEmpty.annotate({
  description:
    'An RFC 5545 RRULE body without the "RRULE:" prefix, e.g. FREQ=DAILY.',
})

export const PerspectiveParams = Schema.Struct({
  perspective: TaskName.annotate({
    description:
      "The custom perspective's exact name, as omnifocus_list_perspectives lists it.",
  }),
})

export const CreateTaskParams = Schema.Struct({
  name: TaskName,
  note: Omittable(Schema.String),
  project: Omittable(ProjectRef),
  tags: Omittable(TagRefs),
  deferDate: Omittable(DeferDate),
  dueDate: Omittable(DueDate),
  repeat: Omittable(Schema.Struct({ rule: Rule, ...RepeatOptions })),
})
export type CreateTaskParams = typeof CreateTaskParams.Type

export const UpdateTaskParams = Schema.Struct({
  id: TaskId,
  name: Omittable(TaskName),
  note: Omittable(Schema.String),
  project: Omittable(ProjectRef),
  tags: Omittable(TagRefs),
  deferDate: Omittable(DeferDate),
  dueDate: Omittable(DueDate),
  repeat: Omittable(Schema.Struct({ rule: Omittable(Rule), ...RepeatOptions })),
  clear: Omittable(
    Schema.Array(
      Schema.Literals(['deferDate', 'dueDate', 'repeat', 'project'])
    ).annotate({
      description:
        'Fields to remove from the task; project moves it to the Inbox. A field named here must not also be given a value.',
    })
  ),
})
export type UpdateTaskParams = typeof UpdateTaskParams.Type

export const CreateTagParams = Schema.Struct({
  name: NonEmpty,
  parent: Omittable(
    NonEmpty.annotate({
      description:
        'The tag to put it in, by id, by full path such as "Slot", or by a name only one tag has. Left out, the new tag is top-level.',
    })
  ),
})
export type CreateTagParams = typeof CreateTagParams.Type

export const CreateProjectParams = Schema.Struct({
  name: NonEmpty,
  folder: Omittable(
    NonEmpty.annotate({
      description:
        'The folder to put it in, by id, by full path such as "Domestic", or by a name only one folder has. Folders are never created. Left out, the project is top-level.',
    })
  ),
  note: Omittable(Schema.String),
})
export type CreateProjectParams = typeof CreateProjectParams.Type

export const FindTasksParams = Schema.Struct({
  text: Omittable(
    NonEmpty.annotate({
      description: 'Part of the task name, in any case.',
    })
  ),
  project: Omittable(
    NonEmpty.annotate({
      description:
        'A project by id, by full path such as "Domestic/Housekeeping", or by name. Every project it could name counts, closed ones included.',
    })
  ),
  tag: Omittable(
    NonEmpty.annotate({
      description:
        'A tag by id, by full path such as "Slot/Morning", or by name. Every tag it could name counts, and so do the tags nested under them.',
    })
  ),
  includeClosed: Omittable(
    Schema.Boolean.annotate({
      description:
        'true also finds completed and dropped tasks. Left out, only remaining ones.',
    })
  ),
})
export type FindTasksParams = typeof FindTasksParams.Type

export const FoundTasks = Schema.Struct({
  tasks: Schema.Array(Task),
  omitted: Schema.Finite.annotate({
    description:
      'How many more tasks matched than are listed. When it is not 0, narrow the search.',
  }),
})

const ReturnListSource = Schema.Struct({
  type: Schema.Literals(['perspective', 'project', 'tag']),
  selector: NonEmpty.annotate({
    description:
      'An exact custom perspective name, or a project or tag id, full path or name using omnifocus_find_tasks matching.',
  }),
})
export type ReturnListSource = typeof ReturnListSource.Type

const ReturnedList = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('success'),
    source: ReturnListSource,
    ...FoundTasks.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal('failure'),
    source: ReturnListSource,
    error: Schema.String,
    message: Schema.String,
  }),
])

export type ReturnedList = typeof ReturnedList.Type

export const CompleteTasksResponse = Schema.Struct({
  ...CompleteResults.fields,
  list: Schema.optionalKey(ReturnedList),
})

export const CompleteTasksParams = Schema.Struct({
  returnList: Omittable(ReturnListSource),
  tasks: Schema.Array(
    Schema.Struct({
      id: TaskId,
      deferDate: Schema.optionalKey(
        Schema.NullOr(LocalMinute).annotate({
          description:
            "The task's direct deferDate (YYYY-MM-DD HH:mm, or null if unset). Required for repeats. Never substitute effectiveDeferDate. Equal values can recur across occurrences.",
        })
      ),
      skip: Omittable(
        Schema.Boolean.annotate({
          description:
            'true drops just this occurrence of a repeating task instead of completing it, so the task moves on to its next occurrence. Only for a task that repeats.',
        })
      ),
    })
  ).check(Schema.isMinLength(1)),
})
export type CompleteTasksParams = typeof CompleteTasksParams.Type

export const DropTasksParams = Schema.Struct({
  ids: Schema.Array(TaskId).check(Schema.isMinLength(1)),
})
export type DropTasksParams = typeof DropTasksParams.Type

export const DroppedTasks = Schema.Struct({
  tasks: Schema.Array(Task).annotate({
    description: 'One per id, in the order given, as OmniFocus stored it.',
  }),
})

export const ScheduleSnapshotParams = Schema.Struct({
  trackedTaskIds: Omittable(
    Schema.Array(TaskId).annotate({
      description:
        'Tasks to report in tracked as open, completed, dropped or notFound. They do not narrow tasks, which always lists every remaining action.',
    })
  ),
})
export type ScheduleSnapshotParams = typeof ScheduleSnapshotParams.Type

const Instant = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u,
    { message: 'must be an ISO 8601 instant such as 2026-10-27T05:00:00.000Z' }
  )
)

export const CompleteScheduledTaskParams = Schema.Struct({
  id: TaskId,
  completionToken: NonEmpty.annotate({
    description:
      'Opaque value from this action in the schedule snapshot the user saw.',
  }),
})
export type CompleteScheduledTaskParams =
  typeof CompleteScheduledTaskParams.Type

export const ScheduledCompletion = Schema.Struct({
  id: NonEmpty,
  outcome: Schema.Literals(['completed', 'changed']),
})

const ScheduledTask = Schema.Struct({
  completionToken: Schema.NullOr(NonEmpty).annotate({
    description:
      'Pass unchanged to omnifocus_complete_scheduled_task. Null when unavailable.',
  }),
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(['action', 'actionGroup']),
  tagIds: Schema.Array(NonEmpty).annotate({
    description: 'Direct tag IDs. Follow tags.parentId to include ancestors.',
  }),
  projectId: Schema.NullOr(NonEmpty).annotate({
    description: 'Containing project ID, null in the Inbox.',
  }),
  flagged: Schema.Boolean.annotate({
    description: 'Flag set directly on this task.',
  }),
  effectiveFlagged: Schema.Boolean.annotate({
    description: 'Includes flags inherited from a group or project.',
  }),
  plannedDate: Schema.NullOr(Instant).annotate({
    description:
      'Direct planning preference in UTC, null when unset. Does not constrain availability or deadlines.',
  }),
  repeat: Schema.NullOr(Repeat).annotate({
    description: 'Direct repetition rule, null when unset.',
  }),
  estimatedMinutes: Schema.NullOr(Schema.Finite),
  effectiveDeferDate: Schema.NullOr(Instant),
  effectiveDueDate: Schema.NullOr(Instant),
  predecessorIds: Schema.Array(Schema.String).annotate({
    description:
      'The remaining tasks this one waits for by its place in a sequential project or action group, as direct edges. An action group also waits for the tasks inside it that finish it: its last remaining one if it is sequential, every remaining one if not.',
  }),
  availability: Schema.Struct({
    blocked: Schema.Boolean,
    reasons: Schema.Array(
      Schema.Literals(['deferred', 'predecessor', 'onHold', 'unknown'])
    ),
  }).annotate({
    description:
      "blocked is OmniFocus's own Blocked status. reasons, empty when not blocked, says why: a defer date still ahead, a predecessor (for an action group, also a task inside it that remains), an on-hold project or tag, or unknown when none of those applies.",
  }),
})

export const ScheduleSnapshot = Schema.Struct({
  tags: Schema.Array(
    Schema.Struct({ id: NonEmpty, parentId: Schema.NullOr(NonEmpty) })
  ).annotate({
    description:
      'All tags, including unused ones. Roots have null parentId. An absent ID is missing.',
  }),
  tasks: Schema.Array(ScheduledTask),
  tracked: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.Literals([
        'open',
        'completed',
        'dropped',
        'notFound',
      ]).annotate({
        description:
          'open includes blocked and deferred tasks, and a repeating task that moved on to its next occurrence. A task inside a completed or dropped action group or project is completed or dropped too.',
      }),
    })
  ).annotate({
    description: 'One per distinct trackedTaskIds entry, in the order given.',
  }),
}).check(
  Schema.makeFilter(({ tasks, tags }) => {
    const parents = new Map(tags.map(({ id, parentId }) => [id, parentId]))
    if (parents.size !== tags.length) {
      return 'a tag is listed more than once'
    }
    for (const { id } of tags) {
      const seen = new Set<string>()
      let at: string | null = id
      while (at !== null) {
        if (seen.has(at)) {
          return 'the tag hierarchy contains a cycle'
        }
        seen.add(at)
        const parent = parents.get(at)
        if (parent === undefined) {
          return 'a parent tag is missing'
        }
        at = parent
      }
    }
    return tasks.some((task) => task.tagIds.some((id) => !parents.has(id)))
      ? 'a task references a missing tag'
      : undefined
  }),
  Schema.makeFilter(({ tasks }) => {
    const ids = new Set(tasks.map((t) => t.id))
    if (ids.size !== tasks.length) {
      return 'a task is listed more than once'
    }
    const missing = tasks.flatMap((t) =>
      t.predecessorIds.filter((id) => !ids.has(id))
    )
    return missing.length === 0
      ? undefined
      : `predecessorIds name tasks that are not listed: ${missing.join(', ')}`
  })
)

export const ToolFailure = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
})
