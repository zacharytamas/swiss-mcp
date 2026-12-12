import { runInNewContext } from 'node:vm'
import { Schema } from 'effect'
import { program } from './omnifocus-scripts.ts'

// A stand-in for the slice of OmniJS the scripts use, written from Omni's API reference and what was measured on
// OmniFocus 4.9.3: a completed or dropped occurrence of a repeating task is a clone, and the task itself moves on a
// day. The programs run in a fresh VM context, so anything they reference besides these globals fails.
const enumValue = (type: string, name: string) => ({
  toString: () => `[object ${type}: ${name}]`,
})
export const Status = {
  Available: enumValue('Task.Status', 'Available'),
  Next: enumValue('Task.Status', 'Next'),
  Blocked: enumValue('Task.Status', 'Blocked'),
  Completed: enumValue('Task.Status', 'Completed'),
  Dropped: enumValue('Task.Status', 'Dropped'),
}
export const Schedule = {
  Regularly: enumValue('Task.RepetitionScheduleType', 'Regularly'),
  FromCompletion: enumValue('Task.RepetitionScheduleType', 'FromCompletion'),
}
export const Anchor = {
  DeferDate: enumValue('Task.AnchorDateKey', 'DeferDate'),
  DueDate: enumValue('Task.AnchorDateKey', 'DueDate'),
  PlannedDate: enumValue('Task.AnchorDateKey', 'PlannedDate'),
}

export const TagStatus = {
  Active: enumValue('Tag.Status', 'Active'),
  OnHold: enumValue('Tag.Status', 'OnHold'),
  Dropped: enumValue('Tag.Status', 'Dropped'),
}

class FakeTag {
  readonly id: { primaryKey: string }
  name: string
  parent: FakeTag | null
  status: object = TagStatus.Active
  constructor(name: string, parent: FakeTag | null = null, id = newId('tag')) {
    this.id = { primaryKey: id }
    this.name = name
    this.parent = parent
  }
  get children() {
    return tags.filter((t) => t.parent === this)
  }
}
export const tag = (id: string, name: string, parent: FakeTag | null = null) =>
  new FakeTag(name, parent, id)

export const ProjectStatus = {
  Active: enumValue('Project.Status', 'Active'),
  OnHold: enumValue('Project.Status', 'OnHold'),
  Done: enumValue('Project.Status', 'Done'),
  Dropped: enumValue('Project.Status', 'Dropped'),
}

interface FakeFolder {
  id: { primaryKey: string }
  name: string
  parent: FakeFolder | null
}
export const folder = (
  id: string,
  name: string,
  parent: FakeFolder | null = null
) => ({
  id: { primaryKey: id },
  name,
  parent,
})
class FakeProject {
  readonly id: { primaryKey: string }
  readonly ending: string
  name: string
  note = ''
  status: object
  parentFolder: FakeFolder | null
  containsSingletonActions = false
  constructor(
    name: string,
    parentFolder: FakeFolder | null = null,
    status: object = ProjectStatus.Active,
    id = newId('project')
  ) {
    this.id = { primaryKey: id }
    this.ending = `${id}.ending`
    this.name = name
    this.status = status
    this.parentFolder = parentFolder
  }
}
export const project = (
  id: string,
  name: string,
  parentFolder: FakeFolder | null = null,
  status: object = ProjectStatus.Active
) => new FakeProject(name, parentFolder, status, id)

export const tasks: FakeTask[] = []
export const tags: FakeTag[] = []
export const projects: FakeProject[] = []
let folders: FakeFolder[] = []
export const moves: [readonly string[], unknown][] = []
export const ruleCalls: (readonly unknown[])[] = []
let nextId = 1
const newId = (kind: string) => {
  const id = `${kind}-${nextId}`
  nextId += 1
  return id
}

export class FakeRule {
  readonly ruleString: string
  readonly scheduleType: object
  readonly anchorDateKey: object
  readonly catchUpAutomatically: boolean
  constructor(
    ruleString: string,
    method: null,
    scheduleType: object | null,
    anchorDateKey: object | null,
    catchUp: boolean | null
  ) {
    ruleCalls.push([ruleString, method, scheduleType, anchorDateKey, catchUp])
    if (!ruleString.startsWith('FREQ=')) {
      throw new Error('Unknown rule')
    }
    this.ruleString = ruleString
    this.scheduleType = scheduleType ?? Schedule.Regularly
    this.anchorDateKey = anchorDateKey ?? Anchor.DueDate
    this.catchUpAutomatically = catchUp ?? false
  }
}

const nextDay = (date: Date | null) =>
  date && new Date(date.getTime() + 24 * 60 * 60 * 1000)

class FakeTask {
  name: string
  position: unknown
  id = { primaryKey: newId('task') }
  note = ''
  modified: Date | null = new Date(1)
  taskStatus = Status.Available
  completed = false
  deferDate: Date | null = null
  dueDate: Date | null = null
  flagged = false
  get effectiveFlagged(): boolean {
    return this.flagged || this.parent?.effectiveFlagged === true
  }
  plannedDate: Date | null = null
  tags: FakeTag[] = []
  parent: FakeTask | null = null
  sequential = false
  estimatedMinutes: number | null = null
  containingProject: FakeProject | null = null
  project: FakeProject | null = null
  repetitionRule: FakeRule | null = null
  constructor(name: string, position?: unknown) {
    this.name = name
    this.position = position
    this.containingProject = projects.find((p) => p.ending === position) ?? null
    tasks.push(this)
  }
  get children() {
    return tasks.filter((t) => t.parent === this)
  }
  get effectiveDeferDate(): Date | null {
    return this.deferDate ?? this.parent?.effectiveDeferDate ?? null
  }
  get effectiveDueDate(): Date | null {
    return this.dueDate ?? this.parent?.effectiveDueDate ?? null
  }
  get effectiveCompletedDate(): Date | null {
    return this.taskStatus === Status.Completed
      ? new Date()
      : (this.parent?.effectiveCompletedDate ?? null)
  }
  get effectiveDropDate(): Date | null {
    return this.taskStatus === Status.Dropped
      ? new Date()
      : (this.parent?.effectiveDropDate ?? null)
  }
  addTags(more: readonly FakeTag[]) {
    this.tags = [...this.tags, ...more.filter((t) => !this.tags.includes(t))]
  }
  removeTags(less: readonly FakeTag[]) {
    this.tags = this.tags.filter((t) => !less.includes(t))
  }
  private resolve(status: object, completed: boolean) {
    if (this.repetitionRule === null) {
      this.taskStatus = status
      this.completed = completed
      return this
    }
    const clone = Object.assign(new FakeTask(this.name), {
      note: this.note,
      deferDate: this.deferDate,
      dueDate: this.dueDate,
      tags: this.tags,
      repetitionRule: this.repetitionRule,
      taskStatus: status,
      completed,
    })
    this.deferDate = nextDay(this.deferDate)
    this.dueDate = nextDay(this.dueDate)
    return clone
  }
  markComplete() {
    return this.resolve(Status.Completed, true)
  }
  // Measured: drop(true) drops the task itself, keeps its rule, and drops the open tasks inside it; a completed one
  // inside stays completed. drop(false) drops just this occurrence.
  drop(allOccurrences: boolean) {
    if (allOccurrences) {
      this.taskStatus = Status.Dropped
      this.completed = false
      for (const t of tasks) {
        if (t.parent === this && !t.completed) {
          t.drop(true)
        }
      }
    } else {
      this.resolve(Status.Dropped, false)
    }
  }
}

// The scripts call these with `new`, as OmniJS does, so each must stay a class.
const globals = () => ({
  Task: class extends FakeTask {
    static byIdentifier = (id: string) =>
      tasks.find((t) => t.id.primaryKey === id) ?? null
    static Status = Status
    static RepetitionRule = FakeRule
    static RepetitionScheduleType = Schedule
    static AnchorDateKey = Anchor
  },
  Tag: class extends FakeTag {
    constructor(name: string, parent: FakeTag | null) {
      super(name, parent)
      tags.push(this)
    }
  },
  Project: class extends FakeProject {
    static Status = ProjectStatus
    constructor(name: string, parentFolder: FakeFolder | null) {
      super(name, parentFolder)
      projects.push(this)
    }
  },
  Perspective: { Custom: { all: [] } },
  get flattenedTasks() {
    return [...tasks]
  },
  get flattenedTags() {
    return [...tags]
  },
  get flattenedProjects() {
    return [...projects]
  },
  get flattenedFolders() {
    return [...folders]
  },
  get tags() {
    return tags.filter((t) => t.parent === null)
  },
  inbox: { ending: 'inbox.ending' },
  moveTasks: (moved: readonly FakeTask[], position: unknown) => {
    moves.push([moved.map((t) => t.id.primaryKey), position])
    for (const t of moved) {
      t.containingProject = projects.find((p) => p.ending === position) ?? null
    }
  },
  settings: {
    objectForKey: (key: string) =>
      ({ DefaultStartTime: '06:00:00', DefaultDueTime: '17:00' })[key],
  },
})

// Checks the answer against the JSON form of output (a result, or ScriptFailure) and returns it as is, extra fields kept.
export const evaluate = <A, S extends Schema.Top>(
  script: Parameters<typeof program<A>>[0],
  args: A,
  output: S
) => {
  const reply: unknown = JSON.parse(
    String(runInNewContext(program(script, args), globals()))
  )
  Schema.asserts(Schema.toEncoded(output), reply)
  return reply
}

export const local = (
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number
) => new Date(y, mo - 1, d, h, mi)

const byId = <T extends { id: { primaryKey: string } }>(
  list: readonly T[],
  id: string
): T => {
  const found = list.find((x) => x.id.primaryKey === id)
  if (found === undefined) {
    throw new Error(`The fake database has no ${id}; call reset() first.`)
  }
  return found
}
// Looked up on each call because reset() builds fresh objects.
export const slot = () => byId(tags, 'slot')
export const morning = () => byId(tags, 'morning')
export const housekeeping = () => byId(projects, 'housekeeping')
// Every test starts from this database.
export const reset = () => {
  nextId = 1
  tasks.length = 0
  ruleCalls.length = 0
  moves.length = 0
  const workTag = tag('work', 'Work')
  const slotTag = tag('slot', 'Slot')
  const morningTag = tag('morning', 'Morning', slotTag)
  // Two tags named Errands: the top-level one is also a full path.
  tags.splice(
    0,
    tags.length,
    slotTag,
    morningTag,
    tag('home', 'Home'),
    tag('errands', 'Errands'),
    tag('slotTag-errands', 'Errands', slotTag),
    tag('evening', 'Evening', slotTag),
    workTag,
    tag('evening2', 'Evening', workTag)
  )
  const domestic = folder('domestic', 'Domestic')
  const home = folder('home', 'Home')
  const work = folder('work', 'Work')
  // Two folders named Lists.
  folders = [
    domestic,
    home,
    work,
    folder('home-lists', 'Lists', home),
    folder('work-lists', 'Lists', work),
  ]
  const housekeepingProject = project('housekeeping', 'Housekeeping', domestic)
  // Two projects named Garden: the top-level one is also a full path.
  projects.splice(
    0,
    projects.length,
    housekeepingProject,
    project('garden', 'Garden'),
    project('domestic-garden', 'Garden', domestic),
    project('home-shopping', 'Shopping', home),
    project('work-shopping', 'Shopping', work),
    project('bikes', 'Bikes', null, ProjectStatus.OnHold),
    project('taxes', 'Taxes', null, ProjectStatus.Done),
    project('cello', 'Cello', null, ProjectStatus.Dropped),
    // An old completed Reading and the open one share a path.
    project('reading-2025', 'Reading', null, ProjectStatus.Done),
    project('reading', 'Reading'),
    project('old-cello', 'Cello', null, ProjectStatus.Done)
  )
}

export const existing = (fields: Partial<FakeTask> = {}) =>
  Object.assign(new FakeTask('Existing'), fields)
