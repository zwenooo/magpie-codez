// Magpie calls every function this module exports as a plugin.
import { createPlugin } from "./codez.js"
import { Panel } from "./panel.js"
import { serve } from "./service.js"

let starting

async function start(input, options) {
  const port = Number(options?.port ?? 3589)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("CodeZ 面板端口必须是 1 至 65535 的整数。")
  const log = (m) => console.error(`[codez] ${m}`)
  const panel = new Panel({ configDir: input.directory, client: input.client, log })
  const plugin = createPlugin({ configured: () => panel.registered })
  try {
    // Don't report a ready panel before it owns the configured port.
    await serve({ port, panel, log })
  } catch (err) {
    // A broken panel must not disable existing models or other plugins.
    const reason = err.code === "EADDRINUSE" ? "端口持续被占用，请在插件选项中更改 port" : err.message
    log(`无法启动 CodeZ 面板 127.0.0.1:${port}：${reason}`)
    if (err.code !== "EADDRINUSE" || !panel.accounts().length) throw err
    starting = undefined
  }
  return plugin
}

export const CodeZ = (input, options) => {
  starting ??= start(input, options).catch((err) => {
    starting = undefined
    throw err
  })
  return starting
}
