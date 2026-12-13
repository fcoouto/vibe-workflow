// The Desktop loader accepts one CommonJS file. Share its JSON RPC contract with the server.
const ticket = { type: "string" }
const fields = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false })
const contract = {
  id: "vibe-workflow.agent",
  events: { ready: { schema: fields({ ticket }) } },
  methods: {
    claim: { input: fields({ ticket, directory: { type: "string" } }),
      output: { type: "object", properties: { snapshot: { type: "object" } }, additionalProperties: false } },
    finish: { input: fields({ ticket, ok: { type: "boolean" } }), output: fields({}) },
  },
}

async function receive(client, rpc, event, signal) {
  const directory = event.location?.directory
  const ticket = event.data?.ticket
  if (!directory || !ticket || signal.aborted) return
  const options = { location: { directory }, signal }
  const { snapshot } = await rpc.claim({ ticket, directory }, options)
  if (!snapshot || signal.aborted) return
  let ok = false
  try {
    await client.experimental.session.import(snapshot, { signal })
    ok = true
  } finally {
    await rpc.finish({ ticket, ok }, options)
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
