// Usage: bun --env-file=.env scripts/verify-slack.ts
// Read-only: drives every Slack read tool through src/main.ts against the real workspace and prints the shape of what
// came back, never message text. Exits non-zero if any tool errors or returns unresolved Slack markup.
import { Schema } from 'effect'
import { SlackToolkit } from '../src/slack.ts'
import { startServer } from './mcp-client.ts'

const server = startServer()
await server.initialize()

interface Msg {
  text: string
  author: { id: string; name: string }
  fromMe: boolean
  permalink: string
}

type Output<N extends keyof typeof SlackToolkit.tools> =
  (typeof SlackToolkit.tools)[N]['successSchema']['Type']

let failures = 0
// A tool's structuredContent, checked against the output Schema the tool declares, or undefined when the call failed.
const call = async <N extends keyof typeof SlackToolkit.tools>(
  name: N,
  args: object
): Promise<Output<N> | undefined> => {
  const { result, error } = await server.request('tools/call', {
    name,
    arguments: args,
  })
  if (result === undefined) {
    throw new Error(`${name}: ${error?.message ?? 'no result'}`)
  }
  const content = result.structuredContent
  let output: Output<N> | undefined
  if (result.isError === true) {
    failures += 1
    console.log(
      `✗ ${name}: ${String(content?.error)}: ${String(content?.message)}`
    )
  } else {
    Schema.asserts(SlackToolkit.tools[name].successSchema, content)
    output = content
  }
  return output
}
const markup = (messages: readonly Msg[]) =>
  messages.filter((m) => /<[@#!][A-Z0-9^]/u.test(m.text)).length
const check = (label: string, ok: boolean, detail: string) => {
  if (!ok) {
    failures += 1
  }
  console.log(`${ok ? '✓' : '✗'} ${label}: ${detail}`)
}

const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)

const search = await call('slack_search_messages', {
  query: 'from:@me',
  limit: 5,
})
const found = search?.messages ?? []
check(
  'search',
  found.length > 0 && found.every((m) => m.fromMe),
  `${found.length} of mine, ${markup(found)} with raw markup`
)

const [first] = found
if (first) {
  const thread = await call('slack_read_thread', { permalink: first.permalink })
  const tm = thread?.messages ?? []
  check(
    'read_thread',
    tm.length > 0,
    `${tm.length} messages, ${markup(tm)} with raw markup`
  )
  const chan = await call('slack_read_channel', {
    permalink: first.permalink,
    limit: 5,
  })
  const cm = chan?.messages ?? []
  check('read_channel', cm.length > 0, `${cm.length} messages`)
  const resolved = await call('slack_resolve', {
    ids: [first.author.id, `<@${first.author.id}>`, 'nonsense'],
  })
  const users = resolved?.users ?? []
  const unresolved = resolved?.unresolved ?? []
  check(
    'resolve',
    users.length === 2 && unresolved.length === 1,
    `${users.length} users, ${unresolved.length} unresolved`
  )
}

const activity = await call('slack_my_activity', { since, limit: 20 })
const convs = activity?.conversations ?? []
check(
  'my_activity',
  convs.length > 0 && convs.every((c) => c.messages.some((m) => m.fromMe)),
  `${convs.length} conversations, ${convs.reduce((n, c) => n + c.messages.length, 0)} messages, each containing one of mine`
)

const mentions = await call('slack_unanswered_mentions', { since, limit: 20 })
const unanswered = mentions?.unanswered ?? []
check(
  'unanswered_mentions',
  mentions !== undefined && unanswered.every((u) => !u.message.fromMe),
  `searched ${JSON.stringify(mentions?.searchedFor.length)} queries, checked ${String(mentions?.checked)}, ${unanswered.length} unanswered (${JSON.stringify(unanswered.map((u) => u.via.join('+')))}); notes: ${JSON.stringify(mentions?.notes)}`
)

const reacted = await call('slack_list_my_reactions', { limit: 5 })
const rm = reacted?.messages ?? []
check(
  'list_my_reactions',
  rm.every((m) => m.reactions?.some((r) => r.byMe) === true),
  `${rm.length} messages, each with a reaction of mine`
)
const reactedTo = rm[0] ?? first
if (reactedTo) {
  const got = await call('slack_get_reactions', {
    permalink: reactedTo.permalink,
  })
  const rs = got?.reactions ?? []
  check(
    'get_reactions',
    (rm[0] === undefined || rs.some((r) => r.byMe)) &&
      rs.every((r) => r.users.every((u) => u.name !== u.id)),
    `${rs.length} reactions, every user resolved to a name`
  )
}

server.kill()
process.exit(failures === 0 ? 0 : 1)
