// magpie-translate — 在 magpie 窗口里加一个「翻译」页。
//
// 宿主加载本模块时起一个本地伴侣服务（src/server.mjs），托管真正的翻译页；
// magpie 侧栏的「翻译」页只是带路页（page/boot.js），把自己导航过去。
// 页面之外（浏览器直接开 http://127.0.0.1:<端口>）同样可用。

import { startServer } from "./src/server.mjs"

function normalizeOptions(options) {
  const o = options && typeof options === "object" ? options : {}
  const str = (v, dflt) => (typeof v === "string" && v.trim() ? v.trim() : dflt)
  const port = Number(o.port)
  return {
    gatewayUrl: str(o.gatewayUrl, ""),
    gatewayKey: str(o.gatewayKey, ""),
    targetLang: str(o.targetLang, "zh-CN"),
    pageModel: str(o.pageModel, ""),
    port: Number.isFinite(port) && port > 0 ? port : 3481,
    debug: o.debug === true,
  }
}

// ---------- 伴侣服务（只起一次，不挡宿主加载的致命错误） ----------

let started = null
let startedInfo = null
const _servers = [] // 测试清理用
function ensureServer(o) {
  if (!started) {
    started = startServer({ options: o })
      .then((info) => {
        startedInfo = info
        if (info.listening) {
          console.log("[magpie-translate] 翻译页就绪: http://127.0.0.1:" + info.port)
          _servers.push(info)
        } else if (info.already) console.log("[magpie-translate] 翻译页已在运行: http://127.0.0.1:" + info.port)
        else console.error("[magpie-translate] 翻译服务未能启动（3481-3484 都被占用？）")
        return info
      })
      .catch((err) => {
        console.error("[magpie-translate] 翻译服务启动失败:", (err && err.message) || err)
        return null
      })
  }
  return started
}

// 测试用：关掉本进程内起的所有服务
export function _closeAllServers() {
  for (const s of _servers) {
    try {
      s.close()
    } catch {
      /* 已关闭 */
    }
  }
  _servers.length = 0
}

// 测试用：最近一次伴侣服务的信息（实际端口/token——端口被占时服务会顺延，
// 测试 URL 必须跟实际端口走，不能写死请求端口）
export function _lastInfo() {
  return startedInfo
}

// ---------- 插件 ----------

export default {
  id: "magpie-translate",
  server: async (input, options) => {
    const o = normalizeOptions(options)
    await ensureServer(o)
    return {}
  },
}
