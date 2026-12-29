import assert from "node:assert/strict"
import test from "node:test"
import { parseDynamicItem } from "../lib/dynamics.js"
import { detectGridPattern, resolveDynamicImages } from "../lib/image-grid.js"

function opus(count) {
  const pics = Array.from({ length: count }, (_, i) => ({ url: `//example.test/${i}`, width: 80, height: 80 }))
  return { id_str: "1", modules: { module_dynamic: { major: { type: "MAJOR_TYPE_OPUS", opus: { pics } } } } }
}

function blockSizeCheck(dynamic) {
  return {
    ...dynamic,
    get imageSizes() {
      assert.fail("不应读取图片尺寸")
    },
  }
}

test("只有原图恰好 9 张才判断宫格，转发和二次转发保留截取前的总数", async () => {
  for (const count of [0, 1, 6, 8, 10, 18]) {
    let item = opus(count)
    for (let depth = 0; depth <= 2; depth++) {
      const dynamic = parseDynamicItem(item)
      assert.equal(dynamic.imageCount, count)
      assert.equal(dynamic.images.length, Math.min(count, 9))
      assert.deepEqual(await resolveDynamicImages(blockSizeCheck(dynamic), { push: { imageLimit: 3 } }), dynamic.images.slice(0, 3))
      item = { id_str: String(depth + 2), orig: item }
    }
  }
})

test("10 张去重后剩 9 张、直接传入超过 9 张的列表都跳过宫格判断", async () => {
  const source = opus(10)
  const pics = source.modules.module_dynamic.major.opus.pics
  pics[1].url = pics[0].url
  const dynamic = parseDynamicItem(source)
  assert.equal(dynamic.images.length, 9)
  assert.equal(dynamic.imageCount, 10)
  const raw = { images: pics.map(pic => pic.url) }
  for (const item of [dynamic, raw]) {
    assert.deepEqual(await resolveDynamicImages(blockSizeCheck(item), { push: { imageLimit: 9 } }), item.images.slice(0, 9))
  }
})

test("关闭开关或禁发图片时，9 张方图也不读取尺寸", async () => {
  const dynamic = blockSizeCheck(parseDynamicItem(opus(9)))
  for (const imageGrid of [false, 0, "off", "false"]) {
    assert.deepEqual(await resolveDynamicImages(dynamic, { push: { imageGrid, imageLimit: 2 } }), dynamic.images.slice(0, 2))
  }
  assert.deepEqual(await resolveDynamicImages(dynamic, { push: { imageGrid: true, imageLimit: 0 } }), [])
})

test("9 张中仅前 6 张是方图才拼六宫格，混合排列按原图发送", async () => {
  const dynamic = parseDynamicItem(opus(9))
  assert.equal(detectGridPattern(dynamic.imageSizes).type, "grid9")
  assert.equal(detectGridPattern(dynamic.imageSizes.slice(0, 6)), null)
  dynamic.imageSizes[8].height = 120
  assert.deepEqual(await resolveDynamicImages(dynamic, { push: { imageLimit: 2 } }), dynamic.images.slice(0, 2))
  dynamic.imageSizes[6].height = dynamic.imageSizes[7].height = 120
  assert.equal(detectGridPattern(dynamic.imageSizes).type, "grid6")
})

test("图片下载失败或响应超限时，取消同组请求并按上限回退原图", async t => {
  const dynamic = parseDynamicItem(opus(9))
  const logger = globalThis.logger
  globalThis.logger = { warn() {} }
  t.after(() => {
    if (logger) globalThis.logger = logger
    else delete globalThis.logger
  })
  const download = t.mock.method(globalThis, "fetch")
  const chunk = Buffer.alloc(1024 * 1024)
  let cancelled = false
  const oversized = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 22; i++) controller.enqueue(chunk)
      controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  for (const response of [new Response(null, { status: 403 }), new Response(chunk, { headers: { "content-length": 21 * chunk.length } }), new Response(oversized)]) {
    let signal
    download.mock.mockImplementation(async (url, options) => {
      signal = options.signal
      return url === dynamic.images[0] ? response : new Response("test")
    })
    const result = await resolveDynamicImages(dynamic, { push: { imageLimit: 3 } })
    assert.deepEqual(result, dynamic.images.slice(0, 3))
    assert.equal(signal.aborted, true)
  }
  assert.equal(cancelled, true)
})

test("拼图按 1 张计入上限，六宫格保留后续原图顺序，缺少尺寸时可探测", async t => {
  const sharp = await import("sharp").then(
    mod => mod.default,
    () => null,
  )
  if (!sharp) return t.skip("需要宿主的 sharp")
  const tile = await sharp({ create: { width: 80, height: 80, channels: 3, background: "red" } })
    .png()
    .toBuffer()
  const download = t.mock.method(globalThis, "fetch", async () => new Response(tile))
  const dynamic = parseDynamicItem({ id_str: "2", orig: opus(9) })
  for (const count of [9, 6]) {
    download.mock.resetCalls()
    dynamic.imageSizes = count === 9 ? [] : dynamic.images.map((_, i) => ({ width: 80, height: i < 6 ? 80 : 120 }))
    const [grid, ...rest] = await resolveDynamicImages(dynamic, { push: { imageLimit: 3 } })
    assert.equal(download.mock.callCount(), count)
    const { width, height } = await sharp(grid).metadata()
    assert.deepEqual([width, height], [240, count === 9 ? 240 : 160])
    assert.deepEqual(rest, dynamic.images.slice(count, count + 2))
  }
})
