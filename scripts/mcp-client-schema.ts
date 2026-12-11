import { Schema } from 'effect'

const Tool = Schema.Struct({
  name: Schema.String,
  inputSchema: Schema.Struct({
    properties: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({ description: Schema.optionalKey(Schema.String) })
      )
    ),
  }),
  annotations: Schema.optionalKey(
    Schema.Struct({
      readOnlyHint: Schema.optionalKey(Schema.Boolean),
      destructiveHint: Schema.optionalKey(Schema.Boolean),
    })
  ),
})

// The tools/call and tools/list fields callers read. Other methods' results carry none of them.
const Result = Schema.Struct({
  content: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String }))
  ),
  structuredContent: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Unknown)
  ),
  isError: Schema.optionalKey(Schema.Boolean),
  tools: Schema.optionalKey(Schema.Array(Tool)),
})

// One JSON-RPC message from the server. A reply to a request carries that request's id and a result or an error.
export const Reply = Schema.Struct({
  id: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))
  ),
  result: Schema.optionalKey(Result),
  error: Schema.optionalKey(
    Schema.Struct({ code: Schema.Number, message: Schema.String })
  ),
})

// What every swiss-mcp tool writes as JSON text when it fails.
export const ToolFailure = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
})
