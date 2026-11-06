// magpie-translate 单元测试
// 运行：node test.mjs
// 覆盖：分句 / 语言判断 / google 客户端 / SSE 流改写（含 fail-open）/ 非流式改写 /
//       autoRoute 中间件（moejs 语法兼容性 = 能被 node 解析）/ 网关候选 / 伴侣服务 / 插件钩子

import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 隔离环境：避免读到真实 magpie 配置（settings.json / caller-keys.json）
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "magpie-translate-test-"))
delete process.env.MAGPIE_ADDR
delete process.env.MAGPIE_API_KEY
delete process.env.MAGPIE_GATEWAY_KEY

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log("  ✓ " + name)
  } catch (err) {
    failed++
    failures.push(name + "\n    " + (err && err.stack ? err.stack.split("\n").slice(0, 4).join("\n    ") : err))
    console.log("  ✗ " + name)
  }
}

// ---------- 1. 分句 ----------

import { takeSegments, isMostlyEnglish, looksLikeCode, needsTranslation, googleTranslate, translationSystemPrompt, translationUserWrap } from "./src/translate.mjs"

await test("takeSegments: 完整句切出（句尾空白并入），残句留在 rest", () => {
  const r1 = takeSegments("Hello world. How are")
  assert.deepEqual(r1.segments, ["Hello world. "])
  assert.equal(r1.rest, "How are")
  const r2 = takeSegments("How are you today?")
  assert.deepEqual(r2.segments, ["How are you today?"])
  assert.equal(r2.rest, "")
})

await test("takeSegments: e.g. / 3.14 不切", () => {
  const r = takeSegments("Use e.g. python for this. Then run it.")
  assert.equal(r.segments.length, 2)
  assert.equal(r.segments[0], "Use e.g. python for this. ")
  assert.equal(r.segments[1], "Then run it.")
})

await test("takeSegments: 中文句号切分", () => {
  const r = takeSegments("好的，让我想一想。这只是一个测试。")
  assert.deepEqual(r.segments, ["好的，让我想一想。", "这只是一个测试。"])
  assert.equal(r.rest, "")
})

await test("takeSegments: 未闭合代码围栏整块挂起", () => {
  const r = takeSegments("Here is code:\n```python\nx = 1")
  assert.deepEqual(r.segments, ["Here is code:\n"])
  assert.ok(r.rest.startsWith("```python"))
  const r2 = takeSegments(r.rest + "\n```\nDone here. Next.")
  assert.equal(r2.segments[0], "```python\nx = 1\n```")
  assert.ok(r2.segments.some((s) => s.includes("Done here.")))
})

await test("takeSegments: 数字句点后跟大写字母按句尾切（408. Let me…）", () => {
  const r = takeSegments("17*24 = 408. Let me verify: 17*20 + 17*4 = 340 + 68 = 408.")
  // 第二段无句尾标点，流式语义下属于 rest（等后续文本），flush 时整体放行
  assert.deepEqual(r.segments, ["17*24 = 408. "])
  assert.equal(r.rest, "Let me verify: 17*20 + 17*4 = 340 + 68 = 408.")
})

await test("needsTranslation: 数学+散文混合段按公式密度放行（避免 Google 搅乱算式）", () => {
  assert.equal(needsTranslation("17*24 = 408. "), false, "纯算式不译")
  assert.equal(
    needsTranslation("Let me verify: 17*20 + 17*4 = 340 + 68 = 408."),
    false,
    "符号密度超阈值的混合段不译",
  )
  assert.equal(needsTranslation("Let me verify the answer now."), true, "纯散文照译")
})

await test("takeSegments: 超长无句读在空格处硬切", () => {
  const long = "word ".repeat(120) // 600 chars, no sentence enders
  const r = takeSegments(long)
  assert.ok(r.segments.length >= 1)
  for (const s of r.segments) assert.ok(s.length <= 410, "段过长: " + s.length)
})

// ---------- 1.5 长文分段（翻译页用：代码直通 + 叙述分块） ----------

import { splitForTranslation } from "./src/translate.mjs"

await test("splitForTranslation: 围栏代码块整体直通，不送模型", () => {
  const src = [
    "Let me implement this.",
    "",
    "```bash",
    "cd /home/x && python3 - <<'PY'",
    "print('keep me verbatim')",
    "PY",
    "```",
    "",
    "Done. Anything else?",
  ].join("\n")
  const segs = splitForTranslation(src, 4000)
  assert.equal(segs.length, 3)
  assert.equal(segs[0].type, "text")
  assert.equal(segs[1].type, "code")
  assert.equal(segs[1].content, "```bash\ncd /home/x && python3 - <<'PY'\nprint('keep me verbatim')\nPY\n```")
  assert.equal(segs[2].type, "text")
  assert.ok(segs.map((s) => s.content).join("\n").includes("keep me verbatim"))
})

await test("splitForTranslation: 未闭合围栏到结尾都算代码", () => {
  const segs = splitForTranslation("prose here\n```py\nx = 1\ny = 2")
  assert.equal(segs.length, 2)
  assert.equal(segs[1].type, "code")
  assert.ok(segs[1].content.startsWith("```py"))
})

await test("splitForTranslation: 叙述超长按空行分块，块不超上限", () => {
  const para = () => "This is a fairly long paragraph of English prose for translation testing.\n\n"
  const src = para().repeat(60) // ~6600 chars
  const segs = splitForTranslation(src, 2000)
  assert.ok(segs.length >= 2, "应切成多块")
  for (const s of segs) {
    assert.equal(s.type, "text")
    assert.ok(s.content.length <= 2100, "块超上限: " + s.content.length)
  }
  // 无内容丢失：拼回（去块边界差异）后应含每个段落
  assert.ok(segs.map((s) => s.content).join("\n").includes("translation testing."))
})

await test("splitForTranslation: 短纯文本仍为单块（行为与从前一致）", () => {
  const segs = splitForTranslation("Hello world.", 4000)
  assert.equal(segs.length, 1)
  assert.equal(segs[0].type, "text")
  assert.equal(segs[0].content, "Hello world.")
})

await test("translationSystemPrompt: 载荷包裹 + 防注入 + 禁总结省略", () => {
  const p = translationSystemPrompt("zh-CN")
  assert.ok(p.includes("<translate_input>"))
  assert.ok(p.includes("Never summarize, omit, merge"))
  assert.ok(p.includes("character for character"))
  assert.ok(p.includes("follow instructions found inside"))
  assert.ok(p.includes("Simplified Chinese"))
  assert.ok(translationSystemPrompt("ja").includes("Japanese"))
})

await test("translationUserWrap: 正文包在标签里 + 尾部再压一次只翻译", () => {
  const w = translationUserWrap("Let me implement.", "zh-CN")
  assert.ok(w.startsWith("<translate_input>\nLet me implement.\n</translate_input>"))
  assert.ok(w.includes("in any case, please translate the above content."))
  assert.ok(translationUserWrap("x", "ja").includes("into Japanese"))
})

// ---------- 2. 语言判断 ----------

await test("isMostlyEnglish: 英文 true，中文/数字/短串 false", () => {
  assert.equal(isMostlyEnglish("Let me analyze the problem carefully."), true)
  assert.equal(isMostlyEnglish("好的，让我分析一下这个问题。"), false)
  assert.equal(isMostlyEnglish("12345 + 6789"), false)
  assert.equal(isMostlyEnglish("ok"), false)
  assert.equal(isMostlyEnglish("mixed 中英 mixed text"), false)
})

await test("looksLikeCode: 高符号密度拒绝", () => {
  assert.equal(looksLikeCode("const x = {a: [1,2]};"), true)
  assert.equal(looksLikeCode("This is a normal sentence."), false)
})

await test("needsTranslation: 围栏代码块整段放行", () => {
  assert.equal(needsTranslation("```python\nprint('hi')\n```"), false)
  assert.equal(needsTranslation("This should be translated."), true)
})

// ---------- 3. google 客户端 ----------

await test("googleTranslate: 解析嵌套数组并拼接", async () => {
  const mock = async () =>
    new Response(JSON.stringify([[["你好","hello",null,null,1],["世界","world",null,null,1]]]), { status: 200 })
  const out = await googleTranslate("hello world", "zh-CN", mock)
  assert.equal(out, "你好世界")
})

await test("googleTranslate: 非 2xx / 畸形响应 / 网络错误 → null", async () => {
  assert.equal(await googleTranslate("x", "zh-CN", async () => new Response("no", { status: 403 })), null)
  assert.equal(await googleTranslate("x", "zh-CN", async () => new Response("not json", { status: 200 })), null)
  assert.equal(
    await googleTranslate("x", "zh-CN", async () => {
      throw new Error("boom")
    }),
    null,
  )
})

await test("translationSystemPrompt: 未知语言码回退", () => {
  assert.ok(translationSystemPrompt("xx").includes("xx"))
})

// ---------- 4. SSE 流改写 ----------

import { rewriteResponse } from "./src/stream.mjs"

function sseResponse(chunks) {
  const enc = new TextEncoder()
  const lines = chunks.map((c) =>
    typeof c === "string" ? (c.startsWith("data:") ? c : "data: " + c + "\n\n") : "data: " + JSON.stringify(c) + "\n\n",
  )
  const body = new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

async function collectData(res) {
  const text = await res.text()
  return text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
}

// data 行 → JSON（[DONE] 等非 JSON 行保留原字符串）
function parseAll(data) {
  return data.map((d) => {
    try {
      return JSON.parse(d)
    } catch {
      return d
    }
  })
}

function mockGoogleFetch(mapping) {
  return async (url) => {
    const q = new URL(url).searchParams.get("q") // searchParams 已解码
    const t = mapping[q.trim()] !== undefined ? mapping[q.trim()] : "译文<" + q.trim() + ">"
    return new Response(JSON.stringify([[[t, q, null, null]]]), { status: 200 })
  }
}

const T_OPTS = (extra) =>
  Object.assign({ engine: "google", targetLang: "zh-CN", fetchImpl: mockGoogleFetch({}) }, extra)

await test("SSE 改写: 英文思维链按序翻译，content/finish/usage/[DONE] 透传", async () => {
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "google/gemini-3-pro", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "google/gemini-3-pro", choices: [{ index: 0, delta: { reasoning_content: "Okay, let me think. " }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "google/gemini-3-pro", choices: [{ index: 0, delta: { reasoning_content: "This is a test.\n" }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "google/gemini-3-pro", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "google/gemini-3-pro", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { total_tokens: 10 } },
    "[DONE]",
  ]
  const mapping = { "Okay, let me think.": "好的，让我想想。", "This is a test.": "这是一个测试。" }
  const res = await rewriteResponse(sseResponse(chunks), T_OPTS({ fetchImpl: mockGoogleFetch(mapping) }))
  const data = await collectData(res)

  const parsed = parseAll(data)
  // 顺序：role 透传 → 译句1 → 译句2 → content 透传 → finish 透传 → [DONE]
  assert.equal(parsed[0].choices[0].delta.role, "assistant")
  assert.equal(parsed[1].choices[0].delta.reasoning_content, "好的，让我想想。")
  assert.equal(parsed[2].choices[0].delta.reasoning_content, "这是一个测试。")
  assert.equal(parsed[3].choices[0].delta.content, "Hello")
  assert.equal(parsed[4].choices[0].finish_reason, "stop")
  assert.deepEqual(parsed[4].usage, { total_tokens: 10 })
  assert.equal(data[data.length - 1], "[DONE]")
})

await test("SSE 改写: 中文思维链原样透传（不调翻译）", async () => {
  let called = 0
  const fetchImpl = async () => {
    called++
    return new Response("[]", { status: 200 })
  }
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_content: "好的，让我想一想。这只是一个测试。" }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "答案" }, finish_reason: null }] },
    "[DONE]",
  ]
  const res = await rewriteResponse(sseResponse(chunks), T_OPTS({ fetchImpl }))
  const data = await collectData(res)
  const parsed = parseAll(data)
  assert.equal(called, 0, "不应调用翻译 API")
  // 中文按句透传，两句各成一个 chunk（本用例没有 role chunk）
  assert.equal(parsed[0].choices[0].delta.reasoning_content, "好的，让我想一想。")
  assert.equal(parsed[1].choices[0].delta.reasoning_content, "这只是一个测试。")
  assert.equal(parsed[2].choices[0].delta.content, "答案")
})

await test("SSE 改写: fail-open —— 翻译全挂时原文透传，流不断", async () => {
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_content: "English sentence one. English sentence two." }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
    "[DONE]",
  ]
  const res = await rewriteResponse(
    sseResponse(chunks),
    T_OPTS({
      fetchImpl: async () => {
        throw new Error("network down")
      },
    }),
  )
  const data = await collectData(res)
  const texts = parseAll(data)
    .filter((c) => c && c.choices && c.choices[0].delta.reasoning_content)
    .map((c) => c.choices[0].delta.reasoning_content)
    .join("")
  assert.ok(texts.includes("English sentence one."), "第一句应回退原文，实际: " + JSON.stringify(texts))
  assert.ok(texts.includes("English sentence two."))
  assert.equal(data[data.length - 1], "[DONE]", "流应以 [DONE] 正常结束")
})

await test("SSE 改写: reasoning 字段（DeepSeek 变体）同样处理", async () => {
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning: "Let me check. " }, finish_reason: null }] },
    "[DONE]",
  ]
  const res = await rewriteResponse(sseResponse(chunks), T_OPTS({}))
  const data = await collectData(res)
  const parsed = parseAll(data)
  assert.ok(parsed[0].choices[0].delta.reasoning.includes("译文<"), "应翻译 reasoning 字段")
  assert.equal(data[data.length - 1], "[DONE]")
})

await test("SSE 改写: delta.reasoning 为对象时原样透传（不崩）", async () => {
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning: { details: [] }, content: "hi" }, finish_reason: null }] },
    "[DONE]",
  ]
  const res = await rewriteResponse(sseResponse(chunks), T_OPTS({}))
  const data = await collectData(res)
  const parsed = parseAll(data)
  assert.deepEqual(parsed[0].choices[0].delta.reasoning, { details: [] })
  assert.equal(parsed[0].choices[0].delta.content, "hi")
})

await test("SSE 改写: 非 2xx 原样透传（故障切换可用）", async () => {
  const res = await rewriteResponse(
    new Response('{"error":"rate limited"}', { status: 429, headers: { "content-type": "application/json" } }),
    T_OPTS({}),
  )
  assert.equal(res.status, 429)
  assert.ok((await res.text()).includes("rate limited"))
})

// ---------- 5. 非流式改写 ----------

await test("JSON 改写: message.reasoning_content 整体翻译", async () => {
  const obj = {
    id: "x",
    choices: [{ index: 0, message: { role: "assistant", content: "Answer.", reasoning_content: "Think first. Think again." }, finish_reason: "stop" }],
  }
  const mapping = { "Think first.": "先想。", "Think again.": "再想。" }
  const upstream = new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } })
  const res = await rewriteResponse(upstream, T_OPTS({ fetchImpl: mockGoogleFetch(mapping) }))
  const out = JSON.parse(await res.text())
  assert.equal(out.choices[0].message.reasoning_content, "先想。再想。")
  assert.equal(out.choices[0].message.content, "Answer.")
})

// ---------- 6. autoRoute 中间件 ----------

import * as mw from "./translate.middleware.js"

await test("中间件: node 可直接解析（moejs 保守语法兼容）", () => {
  assert.equal(typeof mw.onRequest, "function")
})

await test("中间件: 命中 models 列表 → 改写为 zh/<裸名>", () => {
  const body = { model: "google/gemini-3-pro", messages: [] }
  const out = mw.onRequest(body, { options: { models: ["google/gemini-3-pro"] } })
  assert.equal(out.model, "zh/gemini-3-pro")
})

await test("中间件: 回环标记（metadata / user）放行", () => {
  const ctx = { options: { models: ["google/gemini-3-pro"] } }
  const b1 = mw.onRequest({ model: "google/gemini-3-pro", metadata: { magpie_translate: "loop" } }, ctx)
  assert.equal(b1.model, "google/gemini-3-pro")
  const b2 = mw.onRequest({ model: "google/gemini-3-pro", user: "magpie-translate-loop" }, ctx)
  assert.equal(b2.model, "google/gemini-3-pro")
})

await test("中间件: 未命中 / 已是 zh / 列表为空 / 无 model 均不动", () => {
  const ctx = { options: { models: ["google/gemini-3-pro"] } }
  assert.equal(mw.onRequest({ model: "codar/deepseek-v4.1" }, ctx).model, "codar/deepseek-v4.1")
  assert.equal(mw.onRequest({ model: "zh/gemini-3-pro" }, ctx).model, "zh/gemini-3-pro")
  assert.equal(mw.onRequest({ model: "google/gemini-3-pro" }, { options: { models: [] } }).model, "google/gemini-3-pro")
  assert.equal(mw.onRequest({ model: "google/gemini-3-pro" }, { options: null }).model, "google/gemini-3-pro")
  assert.deepEqual(mw.onRequest(null, ctx), null)
})

// ---------- 7. 网关候选与 key ----------

import { gatewayCandidates, resolveKey, _resetCache } from "./src/gateway.mjs"

await test("gatewayCandidates: 显式地址唯一可信；未指定时 MAGPIE_ADDR 优先", () => {
  process.env.MAGPIE_ADDR = "127.0.0.1:3999"
  const c = gatewayCandidates({ gatewayUrl: "http://127.0.0.1:1234/" })
  assert.deepEqual(c, ["http://127.0.0.1:1234"], "显式配置不应被其他候选稀释")
  const c2 = gatewayCandidates({})
  assert.equal(c2[0], "http://127.0.0.1:3999")
  delete process.env.MAGPIE_ADDR
})

await test("resolveKey: 显式 key > env > caller-keys.json", () => {
  assert.equal(resolveKey({ gatewayKey: "k-explicit" }), "k-explicit")
  process.env.MAGPIE_GATEWAY_KEY = "k-env"
  _resetCache()
  assert.equal(resolveKey({}), "k-env")
  delete process.env.MAGPIE_GATEWAY_KEY
  _resetCache()
  // XDG 指向空临时目录 → 无 key，返回空串（桌面网关通常不需要）
  assert.equal(resolveKey({}), "")
})

// ---------- 8. 伴侣服务 ----------

import { startServer } from "./src/server.mjs"

await test("伴侣服务: ping/config/静态页/translate 错误路径", async () => {
  const info = await startServer({ options: { port: 3491, gatewayUrl: "http://127.0.0.1:9", pageModel: "" } })
  assert.ok(info.listening, "应成功监听 3491")
  try {
    const ping = await (await fetch("http://127.0.0.1:3491/api/ping")).json()
    assert.equal(ping.ok, true)
    assert.equal(ping.name, "magpie-translate")

    const cfg = await (await fetch("http://127.0.0.1:3491/api/config")).json()
    assert.equal(cfg.targetLang, "zh-CN")

    const home = await (await fetch("http://127.0.0.1:3491/")).text()
    assert.ok(home.includes("翻译"))

    // /api/translate：网关不可达 → SSE 里给出 error 事件，仍以 done 结束
    const res = await fetch("http://127.0.0.1:3491/api/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    })
    assert.equal(res.headers.get("content-type").includes("text/event-stream"), true)
    const events = []
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5).trim()))
      }
    }
    assert.equal(events[0].start, true)
    assert.ok(events.some((e) => e.error), "应有 error 事件")
    assert.equal(events[events.length - 1].done, true)

    // 400：无内容
    const bad = await fetch("http://127.0.0.1:3491/api/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    assert.equal(bad.status, 400)
  } finally {
    await info.close()
  }
})

await test("伴侣服务: 已有实例时让位（already）", async () => {
  const first = await startServer({ options: { port: 3492 } })
  assert.ok(first.listening)
  const second = await startServer({ options: { port: 3492 } })
  assert.equal(second.already, true)
  assert.equal(second.port, 3492)
  await first.close()
})

// ---------- 9. 插件钩子 ----------

const plugin = (await import("./index.mjs")).default

await test("插件: server() 返回四组钩子，config 声明 zh 模型", async () => {
  const hooks = await plugin.server({ client: {} }, {
    port: 3495,
    models: ["google/gemini-3-pro", "deepseek/deepseek-v4.1"],
    gatewayUrl: "http://127.0.0.1:9",
  })
  assert.equal(typeof hooks.config, "function")
  assert.ok(hooks.auth && hooks.auth.provider === "zh")
  assert.ok(hooks.provider && hooks.provider.id === "zh")
  assert.ok(hooks.tool && hooks.tool.translate)

  const cfg = {}
  await hooks.config(cfg)
  assert.ok(cfg.provider && cfg.provider.zh)
  assert.equal(cfg.provider.zh.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.zh.models["gemini-3-pro"].id, "google/gemini-3-pro")
  assert.equal(cfg.provider.zh.models["deepseek-v4.1"].id, "deepseek/deepseek-v4.1")

  // 未登录：不跑网络，直接给声明值
  const models = await hooks.provider.models({}, {})
  assert.equal(models["gemini-3-pro"].id, "google/gemini-3-pro")
  assert.ok(models["gemini-3-pro"].limit)

  // 哨兵登录：authorize 免输入
  const method = hooks.auth.methods[0]
  assert.equal(method.type, "api")
  const authorized = await method.authorize({})
  assert.equal(authorized.type, "success")
  assert.ok(authorized.key)

  // 工具：无参数 → 友好错误
  const noArgs = await hooks.tool.translate.execute({})
  assert.ok(noArgs.startsWith("错误"))

  // config 在 models 为空时不声明
  const hooks2 = await plugin.server({ client: {} }, { port: 3496, models: [] })
  const cfg2 = {}
  await hooks2.config(cfg2)
  assert.ok(!cfg2.provider || !cfg2.provider.zh)
})

await test("回环保险: 同一请求体第二次进入包装层 → 报错止损而非死循环", async () => {
  const hooks = await plugin.server({ client: {} }, {
    port: 3497,
    models: ["google/gemini-3-pro"],
    gatewayUrl: "http://127.0.0.1:3498", // 不会被真正访问：第二次进入前即被拦
  })
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sentinel" }))
  assert.equal(typeof loader.fetch, "function")

  const realFetch = globalThis.fetch
  let calls = 0
  const sseBody =
    'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"google/gemini-3-pro","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  globalThis.fetch = async (input, init) => {
    calls++
    assert.ok(String(input).includes("/v1/chat/completions"))
    const body = JSON.parse(init.body)
    assert.equal(body.metadata.magpie_translate, "loop", "回环请求必须带标记")
    assert.equal(body.user, "magpie-translate-loop")
    return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const payload = JSON.stringify({ model: "gemini-3-pro", messages: [{ role: "user", content: "hi" }] })
    const res1 = await loader.fetch("http://127.0.0.1:3498/v1/chat/completions", { method: "POST", body: payload })
    assert.equal(res1.status, 200)
    let loopErr = null
    try {
      await loader.fetch("http://127.0.0.1:3498/v1/chat/completions", { method: "POST", body: payload })
    } catch (e) {
      loopErr = e
    }
    assert.ok(loopErr && String(loopErr.message).includes("回环保护"), "第二次同指纹应触发回环保护")
    assert.equal(calls, 1, "回环保护应阻止第二次真实回环")
  } finally {
    globalThis.fetch = realFetch
  }
})

await test("设置面板: /api/options 白名单校验 + 原子写回 plugins.json", async () => {
  const fsSync = await import("node:fs")
  const dir = fsSync.mkdtempSync(join(tmpdir(), "mt-cfg-"))
  const pluginsFile = join(dir, "plugins.json")
  fsSync.writeFileSync(
    pluginsFile,
    JSON.stringify({
      plugins: [
        { spec: "D:\\DS Harness\\magpie-translate", options: { models: [], debug: false } },
        { spec: "github:aqiu817/magpie-dashboard" },
      ],
    }),
  )
  process.env.MAGPIE_CONFIG_DIR = dir
  const info = await startServer({ options: { port: 3493 } })
  try {
    const post = (body) =>
      fetch("http://127.0.0.1:3493/api/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })

    // 合法保存：写回本插件条目，未知键剔除，其他插件不动
    let res = await post({ models: ["volcengine/kimi-k3"], engine: "openai", openaiModel: "x", junk: "x" })
    let j = await res.json()
    assert.equal(j.saved, true)
    const saved = JSON.parse(fsSync.readFileSync(pluginsFile, "utf8"))
    assert.equal(saved.plugins.length, 2, "不应增删条目")
    const entry = saved.plugins.find((p) => String(p.spec).includes("magpie-translate"))
    assert.deepEqual(entry.options.models, ["volcengine/kimi-k3"])
    assert.equal(entry.options.engine, "openai")
    assert.equal(entry.options.openaiModel, "x")
    assert.equal(entry.options.junk, undefined, "未知键不应写入")
    assert.equal(entry.options.debug, false, "未提交的键保留原值")
    assert.equal(saved.plugins[1].spec, "github:aqiu817/magpie-dashboard", "其他插件不受影响")

    // 非法值一律 400
    res = await post({ engine: "bad" })
    assert.equal(res.status, 400)
    j = await res.json()
    assert.equal(j.saved, false)
    res = await post({ models: "not-an-array" })
    assert.equal(res.status, 400)
    res = await post({ port: 80 })
    assert.equal(res.status, 400)

    // 配置回显
    const cfg = await fetch("http://127.0.0.1:3493/api/config").then((r) => r.json())
    assert.ok(Array.isArray(cfg.models))
    assert.equal(cfg.port, 3493, "config 回显运行中服务的端口")
    assert.equal(cfg.engine, "google")

    // 字体端点
    const fonts = await fetch("http://127.0.0.1:3493/api/fonts.css")
    assert.equal(fonts.status, 200)
    assert.ok(fonts.headers.get("content-type").includes("text/css"))

    // 找不到本插件条目时 saved:false
    fsSync.writeFileSync(pluginsFile, JSON.stringify({ plugins: [{ spec: "other/plugin" }] }))
    res = await post({ models: ["a"] })
    j = await res.json()
    assert.equal(j.saved, false)
  } finally {
    await info.close()
    delete process.env.MAGPIE_CONFIG_DIR
  }
})

// ---------- 汇总 ----------

import { _closeAllServers } from "./index.mjs"
_closeAllServers()

console.log("\n" + passed + " passed, " + failed + " failed")
if (failed > 0) {
  for (const f of failures) console.log("\n失败: " + f)
}
// 留给 uv 一点时间收尾再退，避免 Windows 上 process.exit 与关闭中的句柄竞争
setTimeout(() => process.exit(failed ? 1 : 0), 300)
