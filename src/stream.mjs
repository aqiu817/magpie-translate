// magpie-translate — chat SSE 思维链翻译改写器
//
// 输入：magpie 网关返回的 chat completions 响应（Response 对象）
// 输出：改写后的 Response——delta.reasoning_content / delta.reasoning 里以英文为主的
//       句子被翻译成目标语言后按原顺序下发；content、tool_calls、usage 等其余内容原样透传。
//
// 设计原则（fail-open，翻译永远不能弄坏回答流）：
//   - 非 2xx 响应原样返回（网关的故障切换逻辑照常工作）；
//   - 单段翻译失败/超时 → 该段原样透传；
//   - 解析不了的形状（reasoning 是对象、非 JSON 行）原样透传；
//   - 上游流中断 → 排空已排队内容后把错误传给客户端，不假装成功。
//
// 顺序保证：翻译按"生产即发起、消费按序等待"进行——第 N 段的翻译在后台跑，
// 但只有前面的段都发完才轮到它，翻译慢时最多把 content 的显示推迟一段的耗时。

import { takeSegments, needsTranslation, translateSegment } from "./translate.mjs"

const REASONING_FIELDS = ["reasoning_content", "reasoning"]
const SEG_TIMEOUT = 8000 // 单段翻译的外层超时；超时回退原文

function reasoningOf(delta) {
  for (let i = 0; i < REASONING_FIELDS.length; i++) {
    const f = REASONING_FIELDS[i]
    const v = delta ? delta[f] : undefined
    if (typeof v === "string" && v) return { field: f, text: v }
  }
  return null
}

function stripReasoning(delta) {
  for (let i = 0; i < REASONING_FIELDS.length; i++) delete delta[REASONING_FIELDS[i]]
}

function deltaHasPayload(delta) {
  if (!delta) return false
  for (const k of Object.keys(delta)) {
    const v = delta[k]
    if (v === null || v === undefined) continue
    if (typeof v === "string" && !v) continue
    if (Array.isArray(v) && v.length === 0) continue
    return true
  }
  return false
}

// 复制响应头，去掉会与新流冲突的两个
function outHeaders(headers) {
  const h = new Headers(headers)
  h.delete("content-length")
  h.delete("content-encoding")
  return h
}

// ---------- 入口 ----------

export async function rewriteResponse(upstreamRes, translatorOpts) {
  if (!upstreamRes.ok) return upstreamRes
  const ct = (upstreamRes.headers.get("content-type") || "").toLowerCase()
  if (ct.indexOf("text/event-stream") !== -1) return rewriteSSE(upstreamRes, translatorOpts)
  if (ct.indexOf("json") !== -1 || ct.indexOf("text/plain") !== -1) {
    return rewriteJSON(upstreamRes, translatorOpts)
  }
  return upstreamRes
}

// ---------- 流式 ----------

function rewriteSSE(res, opts) {
  let header = null // 首个 chunk 的公共字段，合成 chunk 时复用
  let usedField = null
  let buffer = ""
  const queue = [] // {kind:"raw", text} | {kind:"seg", original, prom?}
  let upstreamDone = false
  let upstreamError = null
  let notify = null
  const wake = () => {
    if (notify) {
      const n = notify
      notify = null
      n()
    }
  }
  const wait = () =>
    new Promise((resolve) => {
      notify = resolve
    })

  // 入队即唤醒消费者（消费者可能在 wait() 上睡着等新数据）
  const push = (item) => {
    queue.push(item)
    wake()
  }

  const rawLine = (data) => push({ kind: "raw", text: "data: " + data + "\n\n" })

  const enqueueSeg = (seg) => {
    if (!needsTranslation(seg)) {
      push({ kind: "seg", original: seg })
      return
    }
    // 翻译失败（resolve null / reject / 超时）一律回退原文，绝不丢段
    const prom = translateSegment(seg, opts).then(
      (t) => (typeof t === "string" && t ? t : seg),
      () => seg,
    )
    push({ kind: "seg", original: seg, prom })
  }

  const flushTail = () => {
    if (buffer.trim()) enqueueSeg(buffer)
    buffer = ""
  }

  const handleData = (data) => {
    if (data === "[DONE]") {
      flushTail()
      rawLine("[DONE]")
      return
    }
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      rawLine(data)
      return
    }
    if (!chunk || typeof chunk !== "object") {
      rawLine(data)
      return
    }
    if (!header) {
      header = {
        id: chunk.id || "magpie-translate",
        object: chunk.object || "chat.completion.chunk",
        created: chunk.created || Math.floor(Date.now() / 1000),
        model: chunk.model || "",
      }
    }
    const choice = Array.isArray(chunk.choices) && chunk.choices[0]
    const delta = choice && choice.delta
    const r = reasoningOf(delta)
    if (r) {
      if (!usedField) usedField = r.field
      buffer += r.text
      const { segments, rest } = takeSegments(buffer)
      buffer = rest
      for (let i = 0; i < segments.length; i++) enqueueSeg(segments[i])
      stripReasoning(delta)
      if (deltaHasPayload(delta)) rawLine(JSON.stringify(chunk))
      if (choice && choice.finish_reason) flushTail()
      return
    }
    // 没有思维链增量：整行原样透传
    rawLine(data)
  }

  async function produce(reader) {
    const decoder = new TextDecoder()
    let lineBuf = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        lineBuf += decoder.decode(value, { stream: true })
        let i
        while ((i = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, i).replace(/\r$/, "")
          lineBuf = lineBuf.slice(i + 1)
          if (!line || line.startsWith(":") || !line.startsWith("data:")) continue
          handleData(line.slice(5).trim())
        }
      }
      flushTail()
    } catch (err) {
      upstreamError = err
    } finally {
      upstreamDone = true
      wake()
    }
  }

  const withTimeout = (prom, original) =>
    Promise.race([
      Promise.resolve(prom).catch(() => original),
      new Promise((resolve) => setTimeout(() => resolve(original), SEG_TIMEOUT)),
    ])

  async function consume(write) {
    for (;;) {
      if (queue.length === 0) {
        if (upstreamDone) break
        await wait()
        continue
      }
      const item = queue.shift()
      if (item.kind === "raw") {
        write(item.text)
        continue
      }
      let text = item.original
      if (item.prom) text = await withTimeout(item.prom, item.original)
      if (typeof text === "string" && text) {
        const delta = {}
        delta[usedField || "reasoning_content"] = text
        write(
          "data: " +
            JSON.stringify({
              id: header ? header.id : "magpie-translate",
              object: header ? header.object : "chat.completion.chunk",
              created: header ? header.created : Math.floor(Date.now() / 1000),
              model: header ? header.model : "",
              choices: [{ index: 0, delta, finish_reason: null }],
            }) +
            "\n\n",
        )
      }
    }
    if (upstreamError) throw upstreamError
  }

  let reader = null
  return new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        const write = (s) => {
          try {
            controller.enqueue(enc.encode(s))
          } catch {
            /* 客户端已断开 */
          }
        }
        reader = res.body ? res.body.getReader() : null
        let producer
        if (reader) {
          producer = produce(reader)
        } else {
          upstreamDone = true
          wake()
          producer = Promise.resolve()
        }
        const consumer = consume(write).catch(() => {
          try {
            controller.error(upstreamError || new Error("magpie-translate stream error"))
          } catch {
            /* 已关闭 */
          }
        })
        Promise.allSettled([producer, consumer]).then(() => {
          try {
            controller.close()
          } catch {
            /* 已被 error 关闭 */
          }
        })
      },
      cancel() {
        if (reader) {
          try {
            reader.cancel()
          } catch {
            /* 已关闭 */
          }
        }
      },
    }),
    { status: res.status, statusText: res.statusText, headers: outHeaders(res.headers) },
  )
}

// ---------- 非流式 ----------

async function rewriteJSON(res, opts) {
  let body
  try {
    body = await res.text()
  } catch {
    return res
  }
  let obj
  try {
    obj = JSON.parse(body)
  } catch {
    return new Response(body, { status: res.status, statusText: res.statusText, headers: outHeaders(res.headers) })
  }
  const msg = obj && obj.choices && obj.choices[0] && obj.choices[0].message
  if (msg) {
    for (let i = 0; i < REASONING_FIELDS.length; i++) {
      const f = REASONING_FIELDS[i]
      const v = msg[f]
      if (typeof v === "string" && v) {
        msg[f] = await translateWhole(v, opts)
        break
      }
    }
  }
  return new Response(JSON.stringify(obj), {
    status: res.status,
    statusText: res.statusText,
    headers: outHeaders(res.headers),
  })
}

// 整段思维链翻译（非流式）：分句 → 逐句译（并发、保序、失败回退原文）
async function translateWhole(text, opts) {
  const { segments, rest } = takeSegments(text)
  const all = rest ? segments.concat([rest]) : segments
  const results = await Promise.all(
    all.map(async (seg) => {
      if (!needsTranslation(seg)) return seg
      try {
        const t = await Promise.race([
          Promise.resolve(translateSegment(seg, opts)).catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), SEG_TIMEOUT)),
        ])
        return typeof t === "string" && t ? t : seg
      } catch {
        return seg
      }
    }),
  )
  return results.join("")
}
