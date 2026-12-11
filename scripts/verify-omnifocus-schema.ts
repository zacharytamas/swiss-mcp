import { Schema } from 'effect'

// What scripts/mcp-call.ts prints for one tools/call: the JSON-RPC reply, with only the fields read here.
export const Reply = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Boolean),
      content: Schema.optionalKey(
        Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) }))
      ),
      structuredContent: Schema.optionalKey(Schema.Unknown),
    })
  ),
  error: Schema.optionalKey(Schema.Unknown),
})

// The cleanup's report when no task, project or tag with the throwaway names is left.
export const NothingLeft = Schema.Struct({
  left: Schema.Struct({
    tasks: Schema.Literal(0),
    projects: Schema.Literal(0),
    tags: Schema.Literal(0),
  }),
})

// What the --schedule setup script returns: the id of each throwaway object, and how the single-actions project took
// being set sequential.
export const ScheduleMade = Schema.Struct({
  ids: Schema.Record(Schema.String, Schema.String),
  single: Schema.Unknown,
})

// The id of the clone that completing the repeating task left.
export const ScheduleAdvanced = Schema.Struct({ clone: Schema.String })

// The --schedule cleanup's report when no throwaway project or task is left.
export const NothingScheduledLeft = Schema.Struct({
  projects: Schema.Literal(0),
  ids: Schema.Tuple([]),
})
