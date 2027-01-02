// Magpie calls every function this module exports as a plugin.
import { createPlugin } from "./codez.js"
import { Panel } from "./panel.js"
import { connectMemory } from "./memory.js"
import { serve } from "./service.js"

let plugin

export function CodeZ(input, options) {
  if (plugin) return plugin
  const port = Number(options?.port ?? 3589)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("CodeZ 面板端口必须是 1 至 65535 的整数。")
  const log = (m) => console.error(`[codez] ${m}`)
  const panel = new Panel({ configDir: input.directory, client: input.client, log })
  connectMemory(panel.memory)
  plugin = createPlugin({ configured: () => panel.registered, memory: panel.memory, routes: panel.routes, uploads: panel.uploads })

  // An old host can still be serving a model request long after Magpie's
  // plugin load deadline. Register the models now; the panel owns the wait.
  serve({ port, panel, log }).catch((err) => {
    log(`无法启动 CodeZ 面板 127.0.0.1:${port}：${err.message}`)
  })
  return plugin
}
