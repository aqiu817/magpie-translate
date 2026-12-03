// magpie-translate — 本地伴侣服务
//
// magpie 的页面沙箱完全禁网（connect-src 'none'），所以真正的翻译页由这个
// 本地服务提供（照搬 @magpie-community/page-chat 的伴侣服务模式）：
//   - 插件宿主加载 index.mjs 时自动启动；
//   - magpie 侧栏的「翻译」页把自己导航到这里（带路页不可先探测，只能直跳）；
//   - 也可以直接在浏览器打开 http://127.0.0.1:<port> 使用。
//
// 职责：
//   - 静态托管 web/ 下的翻译页（含设置面板）；
//   - /api/models：代理网关的模型列表（页面永远接触不到网关 key）；
//   - /api/translate：文本/图片翻译，转发到 magpie 网关，结果以 SSE 推给页面；
//   - /api/config、/api/options：读取/保存插件选项（写 plugins.json，宿主自动热重载）；
//   - /api/fonts.css：把 magpie 设置里的界面字体生成 CSS，让页面和窗口同字体。
//
// 端口：从 options.port（默认 3481）起连试 4 个；启动前先 ping，已有实例在跑就
// 让位给调用方，同时后台盯端口——宿主重载时旧实例会消失，端口一空就接管。
//
// 安全（照搬 @magpie-community/page-chat 的守卫，防"任何网页白嫖网关额度"）：
//   - Host 必须是本服务自己的（127.0.0.1:<port> / localhost:<port>）——挡 DNS 重绑定；
//   - Origin 只放行 无 / null / 本服务自己的——外域一律 403；
//   - /api/*（豁免除外）还要带本进程口令 x-magpie-translate-token（timingSafeEqual
//     校验）：口令在服务 HTML 时写进页面 <head>，那份 HTML 不带 CORS 头，别的页面
//     读不到它。Origin: null（沙箱 iframe / data: 页面）不能证明自己，口令补上这层。
//   - CORS 只 echo 允许的 origin，绝不 *。
//   - 豁免（带不了自定义头的 <img>/<link>/启动脚本用，内容不涉密）：/api/ping、
//     /api/fonts.css、图标。

import http from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { chatCompletions, listModels, sseChunks } from "./gateway.mjs"
import { translationSystemPrompt, translationUserWrap, imageTranslationPrompt, splitForTranslation } from "./translate.mjs"

const NAME = "magpie-translate"
const VERSION = "0.2.8"
const BODY_LIMIT = 20 * 1024 * 1024 // 图片走 data URL，放宽到 20MB
// 实例标识：热重载后新实例的 boot 必然不同（页面据此识别"服务确实重启过"）。
// 实测 magpie 热重载宿主时 TOKEN 可能不轮换（模块缓存），ping/version 也判不了新旧。
const BOOT = Date.now()

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web")
// page/ 目录：boot 页经 magpie 页面桥的 asset 通道能读本目录下的文件（CSP 拦不住
// 宿主窗口自己的 fetch）。服务把实际端口写在这里——端口被占顺延时，boot 页照着
// 这个文件跳，就不会出现"页面去 3481 找、服务其实在 3482"的拒绝连接。
const PAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "page")

// 只在端口真的变化时才写：page/ 目录在 magpie 页面服务的监视范围内，
// 每次启动都写 = 文件每次都变 = 宿主重载插件 = 服务重启 = 再写……无限重启循环
// （真机踩过：boot 标识每几秒换一轮，停止写盘后循环平息）。
// 模块级变量挡不住宿主重载（重载会重新 import，内存归零），必须对照磁盘上的旧值。
function writePortHint(port) {
  try {
    const file = join(PAGE_DIR, "port.json")
    try {
      const old = JSON.parse(readFileSync(file, "utf8"))
      if (old && Number(old.port) === port) return // 端口没变：别碰文件，别喂 watch
    } catch {
      /* 没有旧文件/解析不了：照写 */
    }
    const tmp = file + ".tmp"
    writeFileSync(tmp, JSON.stringify({ port, t: Date.now() }))
    renameSync(tmp, file)
  } catch {
    /* 只读安装等写不了就算了：boot 页回落到配置端口 */
  }
}

// ---------- 口令与来源守卫 ----------

const TOKEN = randomBytes(32).toString("hex")
export { TOKEN }
export const TOKEN_HEADER = "x-magpie-translate-token"

// 本服务自己的 origin（无协议前缀的是 Host 头集合）。绑定时按实际端口重设。
let OWN = new Set()
let HOSTS = new Set()

function originAllowed(req) {
  const o = req.headers.origin
  return o === undefined || o === "null" || OWN.has(o)
}

function hostAllowed(req) {
  return HOSTS.has(String(req.headers.host || "").toLowerCase())
}

function tokenOK(req) {
  const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ""))
  const want = Buffer.from(TOKEN)
  return got.length === want.length && timingSafeEqual(got, want)
}

// <img>/<link>/独立启动脚本取的东西：带不了自定义头，内容也不涉密
function openPath(url) {
  return (
    url === "/api/ping" ||
    url === "/api/fonts.css" ||
    url === "/icon.svg" ||
    url === "/favicon.ico" ||
    url.startsWith("/icons/models/")
  )
}

// CORS 只 echo 允许的 origin：本服务自己的 → 原样；null → "null"；没有 Origin 头
// 或外域（已在守卫被拒，到这里不会发生）→ 不发。
function applyCors(req, res) {
  const o = req.headers.origin
  const allow = o === "null" ? "null" : o && OWN.has(o) ? o : null
  if (allow !== null) {
    res.setHeader("access-control-allow-origin", allow)
    res.setHeader("access-control-allow-headers", "content-type, " + TOKEN_HEADER)
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS")
    res.setHeader("vary", "Origin")
  }
}

const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/favicon.ico": { file: "icon.svg", type: "image/svg+xml" },
}

// ---------- 配置目录与选项持久化 ----------

function configDirs() {
  const out = []
  if (process.env.XDG_CONFIG_HOME) out.push(join(process.env.XDG_CONFIG_HOME, "magpie"))
  out.push(join(homedir(), ".config", "magpie"))
  return out
}

// 显式指定的配置目录必须唯一可信：只在它里面找，绝不顺延到真实配置
// （沙箱/测试用 MAGPIE_CONFIG_DIR 隔离，否则测试写入会污染真实 plugins.json——踩过）
function optionTargetDirs() {
  const explicit = process.env.MAGPIE_CONFIG_DIR
  if (explicit) return [explicit]
  return configDirs()
}

// 页面设置面板允许改的键（白名单）；gatewayUrl/gatewayKey 属于高级配置，只走 CLI
function sanitizeOptions(patch) {
  const out = {}
  for (const k of ["targetLang", "pageModel"]) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== "string" || patch[k].length > 200) return { error: k + " 必须是短字符串" }
      out[k] = patch[k].trim()
    }
  }
  if (patch.port !== undefined) {
    const p = Number(patch.port)
    if (!Number.isFinite(p) || p < 1024 || p > 65535) return { error: "port 需在 1024-65535 之间" }
    out.port = Math.floor(p)
  }
  if (patch.debug !== undefined) {
    if (typeof patch.debug !== "boolean") return { error: "debug 必须是布尔值" }
    out.debug = patch.debug
  }
  return { value: out }
}

// 把选项写进 plugins.json 里本插件那一项（spec 含 "magpie-translate" 的条目）。
// 原子写（tmp + rename）；宿主监听该文件，保存后自动热重载。
function persistOptions(patch) {
  for (const dir of optionTargetDirs()) {
    const file = join(dir, "plugins.json")
    if (!existsSync(file)) continue
    try {
      const j = JSON.parse(readFileSync(file, "utf8"))
      if (!Array.isArray(j.plugins)) continue
      const entry = j.plugins.find(
        (p) => p && typeof p.spec === "string" && p.spec.toLowerCase().indexOf("magpie-translate") !== -1,
      )
      if (!entry) continue
      entry.options = Object.assign({}, entry.options, patch)
      const tmp = file + ".tmp"
      writeFileSync(tmp, JSON.stringify(j, null, 2))
      renameSync(tmp, file)
      return true
    } catch {
      continue
    }
  }
  return false
}

// ---------- 字体（与 magpie 窗口同字体） ----------

async function fontCss() {
  const UI_FALLBACK =
    '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif'
  const CODE_FALLBACK = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'
  const quote = (s) => '"' + String(s).replace(/["\\\x00-\x1f]/g, "") + '"'
  const parts = []
  try {
    for (const dir of configDirs()) {
      const file = join(dir, "settings.json")
      if (!existsSync(file)) continue
      const s = JSON.parse(readFileSync(file, "utf8"))
      const has = (f) => f && typeof f.family === "string" && f.family.trim()
      if (has(s.uiFont)) {
        const f = s.uiFont
        parts.push(`--font: ${quote(f.family)}, ${UI_FALLBACK};`)
        if (Number.isFinite(f.weight) && f.weight >= 1 && f.weight <= 1000) parts.push(`--font-weight: ${f.weight};`)
        if (["normal", "italic", "oblique"].includes(f.style)) parts.push(`--font-style: ${f.style};`)
      }
      if (has(s.codeFont)) parts.push(`--code: ${quote(s.codeFont.family)}, ${CODE_FALLBACK};`)
      break
    }
  } catch {
    return "" // 读不到设置就用页面自己的兜底
  }
  return parts.length ? `:root { ${parts.join(" ")} }` : ""
}

// ---------- magpie 主题（独立打开页面时也能跟随 magpie 的深浅色设定） ----------

// settings.json 的 theme 字段："light" | "dark" | 其他（system/缺省 = 跟系统）。
// 返回 null 表示"没有明确设定"，页面自己按系统偏好兜底。
function magpieDark() {
  try {
    for (const dir of configDirs()) {
      const file = join(dir, "settings.json")
      if (!existsSync(file)) continue
      const s = JSON.parse(readFileSync(file, "utf8"))
      if (s && s.theme === "dark") return true
      if (s && s.theme === "light") return false
      return null
    }
  } catch {
    /* 读不到就让页面走系统偏好 */
  }
  return null
}

// ---------- 服务启动 ----------

function defaultPorts(options) {
  const p = Number(options && options.port)
  if (Number.isFinite(p) && p > 0 && p < 65536) return [p, p + 1, p + 2, p + 3]
  return [3481, 3482, 3483, 3484]
}

async function ping(port) {
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/api/ping", {
      signal: AbortSignal.timeout(700),
    })
    if (!res.ok) return false
    const j = await res.json().catch(() => null)
    return Boolean(j && j.ok && j.name === NAME)
  } catch {
    return false
  }
}

export function startServer({ options } = {}) {
  const opts = options || {}
  const server = http.createServer((req, res) => {
    handle(req, res, opts).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" })
      }
      try {
        res.end(JSON.stringify({ error: String((err && err.message) || err) }))
      } catch {
        /* 已断开 */
      }
    })
  })

  let bound = false
  const doClose = () => {
    try {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections()
    } catch {
      /* 旧版 Node 没有 */
    }
    server.close()
  }

  return new Promise((resolve) => {
    const candidates = defaultPorts(opts)
    let idx = 0

    const resolveFailure = () =>
      resolve({ port: candidates[0], already: false, listening: false, close: doClose, token: TOKEN })

    const own = (port) => {
      OWN = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
      HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
    }

    const bind = (port) => {
      const onErr = () => {
        server.removeListener("error", onErr)
        if (bound) return
        idx++
        if (idx < candidates.length) setTimeout(() => tryNext(), 400)
        else resolveFailure()
      }
      server.once("error", onErr)
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onErr)
        if (bound) return
        bound = true
        // 以 server.address() 为准（Windows 上同一 server 连续 listen 两个端口
        // 时，先试端口的成功回调可能乱序到达，闭包 port 不一定是真绑定的那个）
        const addr = server.address()
        const real = (addr && addr.port) || port
        own(real)
        writePortHint(real)
        resolve({ port: real, already: false, listening: true, close: doClose, token: TOKEN })
      })
    }

    // 宿主重载时旧实例会随旧宿主消失。已有实例先让位，但后台盯住端口：
    // 一旦 ping 不通（旧实例死了）就接管绑定，保证保存选项触发重载后服务仍在。
    function watchAndTakeOver(port) {
      let attempts = 0
      const tick = async () => {
        if (bound) return
        attempts++
        if (!(await ping(port))) {
          try {
            await new Promise((res, rej) => {
              const onErr = (e) => {
                server.removeListener("error", onErr)
                rej(e)
              }
              server.once("error", onErr)
              server.listen(port, "127.0.0.1", () => {
                server.removeListener("error", onErr)
                own(port)
                writePortHint(port)
                res()
              })
            })
            bound = true
            console.log("[magpie-translate] 接管翻译服务: http://127.0.0.1:" + port)
            return
          } catch {
            /* 端口又被占：继续等 */
          }
        }
        if (!bound && attempts < 90) setTimeout(tick, 2000)
      }
      setTimeout(tick, 2000)
    }

    const tryNext = async () => {
      if (bound) return
      if (idx >= candidates.length) return resolveFailure()
      const port = candidates[idx]
      // 已有本插件的实例在跑（靠 /api/ping 的 name 区分）：让位 + 后台接管
      if (await ping(port)) {
        resolve({ port, already: true, listening: false, close: doClose, token: TOKEN })
        watchAndTakeOver(port)
        return
      }
      bind(port)
    }
    tryNext()
  })
}

// ---------- 请求处理 ----------

async function handle(req, res, opts) {
  const url = (req.url || "/").split("?")[0]
  const open = openPath(url)
  // 守卫：Host 与 Origin 先于一切（DNS 重绑定的页面与本服务同源，Origin 挡不住它，
  // 那类请求会在下面的口令检查被拒；这里先挡掉外域 Host/Origin 的全部请求）。
  // 豁免路径（ping/fonts/icons）内容公开，跳过 Origin 校验——保存触发热重载后，
  // 页面从旧端口跨源轮询 /api/ping 等新服务回来，靠的就是它们。
  if (!hostAllowed(req) || (!open && !originAllowed(req))) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: "只服务于本机翻译页" }))
    return
  }
  applyCors(req, res)
  // 豁免路径带 ACAO:*（跨源轮询/取字体图标都能读）；API 与静态照 echo 规则。
  if (open) {
    res.setHeader("access-control-allow-origin", "*")
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204)
    res.end()
    return
  }

  // /api/*（豁免除外）必须带本进程口令；豁免路径带不了自定义头（<img>/<link>/启动脚本）
  if (url.startsWith("/api/") && !openPath(url) && !tokenOK(req)) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: "缺少口令" }))
    return
  }

  if (req.method === "GET" && url === "/api/ping") {
    return json(res, { ok: true, name: NAME, version: VERSION, boot: BOOT })
  }
  if (req.method === "GET" && url === "/api/fonts.css") {
    const css = await fontCss()
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" })
    return res.end(css)
  }
  if (req.method === "GET" && url === "/api/config") {
    return json(res, {
      targetLang: opts.targetLang || "zh-CN",
      pageModel: opts.pageModel || "",
      port: Number(opts.port) || 3481,
      debug: opts.debug === true,
      dark: magpieDark(),
    })
  }
  if (req.method === "POST" && url === "/api/options") {
    const parsed = sanitizeOptions(await readJson(req))
    if (parsed.error) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
      return res.end(JSON.stringify({ saved: false, error: parsed.error }))
    }
    if (Object.keys(parsed.value).length === 0) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
      return res.end(JSON.stringify({ saved: false, error: "没有可保存的更改" }))
    }
    const ok = persistOptions(parsed.value)
    return json(res, ok ? { saved: true } : { saved: false, error: "在 plugins.json 里没找到本插件条目" })
  }
  if (req.method === "GET" && url === "/api/models") {
    try {
      const models = await listModels(opts)
      return json(res, {
        models: models.map((m) => ({ id: m.id, name: m.name, images: m.images, reasoning: m.reasoning })),
      })
    } catch (err) {
      return json(res, { models: [], error: String((err && err.message) || err) })
    }
  }
  if (req.method === "POST" && url === "/api/translate") {
    return handleTranslate(req, res, opts)
  }

  const staticFile = STATIC_FILES[url]
  if (req.method === "GET" && staticFile) {
    try {
      const body = readFileSync(join(WEB_DIR, staticFile.file))
      // 页面 HTML 里有口令：绝不带 CORS 头（applyCors 的 setHeader 会被 writeHead
      // 合并进响应——Origin: null 的沙箱 iframe 就能读到口令，必须显式摘掉），
      // 别的页面（任何 origin，含 null）都读不到它；其余静态文件带 CORS（同 page-chat）
      if (staticFile.type.startsWith("text/html")) {
        const html = body
          .toString("utf8")
          .replace("<head>", `<head>\n<meta name="magpie-translate-token" content="${TOKEN}">`)
        for (const h of ["access-control-allow-origin", "access-control-allow-headers", "access-control-allow-methods"]) {
          res.removeHeader(h)
        }
        res.writeHead(200, { "content-type": staticFile.type, "cache-control": "no-store" })
        res.end(html)
        return
      }
      res.writeHead(200, { "content-type": staticFile.type, "cache-control": "no-cache" })
      res.end(body)
      return
    } catch {
      /* 文件缺失：落到 404 */
    }
  }
  // 模型品牌图标（web/icons/models/*.svg，单色 mask 用）；文件名白名单，防目录穿越
  if (req.method === "GET") {
    const m = /^\/icons\/models\/([A-Za-z0-9-]+\.svg)$/.exec(url)
    if (m) {
      try {
        const body = readFileSync(join(WEB_DIR, "icons", "models", m[1]))
        res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" })
        res.end(body)
        return
      } catch {
        /* 没有这个品牌图标：404，页面会退回无图标 */
      }
    }
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
  res.end("not found")
}

function json(res, obj) {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(obj))
}

async function readJson(req) {
  const raw = await readBody(req)
  try {
    const j = JSON.parse(raw)
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > BODY_LIMIT) {
        reject(new Error("请求体过大（上限 20MB）"))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

// ---------- 翻译 ----------

async function handleTranslate(req, res, opts) {
  let body
  try {
    body = await readJson(req)
  } catch (err) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: "请求体不是合法 JSON：" + String((err && err.message) || err) }))
    return
  }

  const text = typeof body.text === "string" ? body.text : ""
  const imageDataUrl = typeof body.imageDataUrl === "string" ? body.imageDataUrl : ""
  const targetLang = typeof body.targetLang === "string" && body.targetLang ? body.targetLang : opts.targetLang || "zh-CN"
  if (!text.trim() && !imageDataUrl) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ error: "text 与 imageDataUrl 至少提供一个" }))
    return
  }

  // 选模型：请求指定 > options.pageModel > （图片时）第一个支持视觉的 > 第一个。
  // 钉的模型不支持图片时落到视觉模型；文本请求不管 images 标记，钉了就用。
  let model = typeof body.model === "string" ? body.model.trim() : ""
  let modelHint = ""
  if (!model && opts.pageModel) {
    if (imageDataUrl) {
      try {
        const pinned = (await listModels(opts)).find((m) => m.id === opts.pageModel)
        if (pinned && pinned.images) model = opts.pageModel
      } catch {
        /* 列表拉不到：钉的模型照用，让请求给出真实错误 */
      }
    } else {
      model = opts.pageModel
    }
    if (model) modelHint = model
  }
  if (!model) {
    try {
      const models = await listModels(opts)
      if (imageDataUrl) {
        const vision = models.find((m) => m.images)
        if (vision) {
          model = vision.id
          modelHint = vision.id
        }
      }
      if (!model && models.length) {
        model = models[0].id
        modelHint = models[0].id
      }
    } catch {
      /* 网关连不上：让下面的请求给出真实错误 */
    }
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  // 页面"停止"会断开连接：置位后停止发后续上游请求，并中止在飞的那一个
  let closed = false
  const abort = new AbortController()
  const onGone = () => {
    closed = true
    abort.abort()
  }
  req.on("close", onGone)
  res.on("close", onGone)
  res.on("error", () => {
    closed = true
  })
  const send = (obj) => {
    if (closed) return
    try {
      res.write("data: " + JSON.stringify(obj) + "\n\n")
    } catch {
      closed = true
    }
  }

  if (imageDataUrl) {
    // 图片路径不用 <translate_input> 系统提示词（那是给文本载荷用的）；
    // imageTranslationPrompt 自带完整指令
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: imageTranslationPrompt(targetLang) },
          { type: "image_url", image_url: { url: imageDataUrl } },
        ],
      },
    ]
    send({ start: true, model, modelHint })
    let upstream
    try {
      upstream = await chatCompletions({ model, messages, max_tokens: 4096 }, { stream: true, signal: abort.signal }, opts)
      if (!upstream.ok) {
        const t = await upstream.text().catch(() => "")
        send({ error: "网关返回 " + upstream.status + "：" + t.slice(0, 300) })
      } else {
        for await (const chunk of sseChunks(upstream)) {
          if (closed) break
          const choice = chunk && chunk.choices && chunk.choices[0]
          const delta = choice && choice.delta
          const piece = delta && delta.content
          if (typeof piece === "string" && piece) send({ delta: piece })
          if (choice && choice.finish_reason) break
        }
      }
    } catch (err) {
      send({ error: String((err && err.message) || err) })
    } finally {
      try {
        if (upstream && upstream.body && typeof upstream.body.cancel === "function") upstream.body.cancel()
      } catch {
        /* 已结束 */
      }
    }
    send({ done: true })
    res.end()
    return
  }

  // 文本翻译：围栏代码块直通（零额度、零搅动），叙述按段落分块送模型。
  // 每块都设足 max_tokens（约 2 字符 1 token，上限 16k），避免上游按默认值截断——
  // 长文被截断后模型要么只翻一小段、要么自行压缩，正是"译文对不上原文"的主因。
  const segments = splitForTranslation(text, 4000)
  const proseTotal = segments.filter((s) => s.type === "text").length
  let proseDone = 0
  send({ start: true, model, modelHint })

  for (const seg of segments) {
    if (closed) break
    if (seg.type === "code") {
      for (let i = 0; i < seg.content.length && !closed; i += 1200) {
        send({ delta: seg.content.slice(i, i + 1200) })
      }
      continue
    }
    proseDone++
    if (proseTotal > 1) send({ progress: proseDone + "/" + proseTotal })
    let upstream
    try {
      upstream = await chatCompletions(
        {
          model,
          messages: [
            { role: "system", content: translationSystemPrompt(targetLang) },
            { role: "user", content: translationUserWrap(seg.content, targetLang) },
          ],
          max_tokens: Math.min(16384, Math.max(2048, Math.ceil(seg.content.length * 2))),
        },
        { stream: true, signal: abort.signal },
        opts,
      )
      if (!upstream.ok) {
        const t = await upstream.text().catch(() => "")
        send({ delta: seg.content }) // fail-open：这段原文直出，不吞内容
        send({ error: "网关返回 " + upstream.status + "：" + t.slice(0, 300) })
        continue
      }
      for await (const chunk of sseChunks(upstream)) {
        if (closed) break
        const choice = chunk && chunk.choices && chunk.choices[0]
        const delta = choice && choice.delta
        const piece = delta && delta.content
        if (typeof piece === "string" && piece) send({ delta: piece })
        if (choice && choice.finish_reason) break
      }
    } catch (err) {
      if (closed) break // 用户中止：不发 fail-open 也不报错
      send({ delta: seg.content })
      send({ error: String((err && err.message) || err) })
    } finally {
      try {
        if (upstream && upstream.body && typeof upstream.body.cancel === "function") upstream.body.cancel()
      } catch {
        /* 已结束 */
      }
    }
  }
  send({ done: true })
  res.end()
}
