// The Desktop loader accepts one CommonJS file. Share its JSON RPC contract with the server.
const string = { type: "string" }
const fields = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false })
const contract = {
  id: "vibe-workflow.agent",
  events: { ready: { schema: fields({ ticket: string }) } },
  methods: {
    claim: { input: fields({ ticket: string, directory: string }),
      output: { type: "object", properties: { snapshot: { type: "object" }, receipt: string }, additionalProperties: false } },
    finish: { input: fields({ ticket: string, directory: string, receipt: string, ok: { type: "boolean" } }), output: fields({}) },
  },
}

async function receive(client, rpc, event, signal) {
  const directory = event.location?.directory
  const ticket = event.data?.ticket
  if (!directory || !ticket || signal.aborted) return
  const options = { location: { directory }, signal }
  const { snapshot, receipt } = await rpc.claim({ ticket, directory }, options)
  if (!snapshot || !receipt || signal.aborted) return
  let ok = false
  try {
    await client.experimental.session.import(snapshot, { signal })
    ok = true
  } finally {
    await rpc.finish({ ticket, directory, receipt, ok }, options)
  }
}

exports.contract = contract
exports.default = {
  setup(ctx) {
    const client = ctx.client
    if (!client?.rpc || !client.experimental?.session?.import) return
    const rpc = client.rpc(contract)
    const controller = new AbortController()
    const off = rpc.events.on("ready", event => {
      // A stalled import must not hold up the next event or outlive this window.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])
      void receive(client, rpc, event, signal).catch(() => {})
    })
    return () => { controller.abort(); off() }
  },
}
