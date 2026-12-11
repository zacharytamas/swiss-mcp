import { Schema } from 'effect'

// The fields of GitHub's pull request review comments read here.
export const ReviewComments = Schema.Array(
  Schema.Struct({
    path: Schema.String,
    body: Schema.String,
    in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    created_at: Schema.String,
  })
)
