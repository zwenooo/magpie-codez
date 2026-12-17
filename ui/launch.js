// magpie's page for a plugin can reach nothing, so this one goes on to the
// panel's local service (service.js): magpie.service in magpie web, else
// 127.0.0.1 at the plugin's port. The theme goes with it in the address.
;(async () => {
  const say = document.getElementById("say")
  try {
    await magpie.ready
    const port = Number((await magpie.options.get())?.port ?? 3589)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("插件选项 port 必须是 1 至 65535 的整数。")
    let base = magpie.service || `http://127.0.0.1:${port}/`
    if (!base.endsWith("/")) base += "/"
    const t = magpie.theme || {}
    const theme = encodeURIComponent(JSON.stringify({ dark: !!t.dark, tokens: t.tokens || {} }))
    setTimeout(() => {
      say.textContent = `CodeZ 面板没有回应。请查看插件启动日志；如果端口 ${port} 持续被占用，请在插件选项中更改 port。`
    }, 15000)
    location.replace(base + "#theme=" + theme)
  } catch (err) {
    say.textContent = `无法打开 CodeZ 面板：${err.message}`
  }
})()
