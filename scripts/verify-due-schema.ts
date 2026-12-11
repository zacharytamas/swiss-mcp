import { Schema } from 'effect'

const Items = Schema.Array(Schema.Record(Schema.String, Schema.Unknown))

// What scripts/mcp-call.ts prints for one tools/call: the JSON-RPC reply, with only the fields read here.
export const Reply = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Boolean),
      content: Schema.optionalKey(
        Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) }))
      ),
      structuredContent: Schema.optionalKey(
        Schema.Struct({
          reminders: Schema.optionalKey(Items),
          timers: Schema.optionalKey(Items),
        })
      ),
    })
  ),
  error: Schema.optionalKey(Schema.Unknown),
})
