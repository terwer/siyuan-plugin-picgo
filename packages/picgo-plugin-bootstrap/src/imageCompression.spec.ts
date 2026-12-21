import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SiyuanPicgoPostApi } from "zhi-siyuan-picgo"
import { compressAndReplaceImage, localizeAndReplaceImage, replaceSelectedImage } from "./imageCompression"

const { compress } = vi.hoisted(() => ({ compress: vi.fn() }))
vi.mock("zhi-siyuan-picgo", () => ({
  compressImageFile: compress,
  PicgoTypeEnum: { Bundled: "bundled" },
}))

const source = "assets/original.gif"
const markdown = `![动画](${source} "标题")`
const resolvedSource = `https://siyuan.example/${source}`

function mockApi() {
  const config = { enabled: false, gif: "medium" }
  const ctx = {
    getConfig: vi.fn().mockReturnValue(config),
    reloadConfigAsync: vi.fn(),
    upload: vi.fn().mockResolvedValue([{ imgUrl: "https://bed.example/compressed.gif" }]),
  }
  const siyuan = {
    getBlockByID: vi.fn().mockResolvedValue({ markdown }),
    uploadAsset: vi.fn().mockResolvedValue({ succMap: { image: "assets/compressed.gif" } }),
    forwardProxy: vi.fn(),
    updateBlock: vi.fn().mockResolvedValue([]),
  }
  const api = {
    ctx: () => ctx,
    siyuanApi: siyuan,
    getConfigFacade: () => ({ getSnapshot: () => ({ externalPicgo: { useBundledPicgo: true, picgoType: "bundled" } }) }),
  } as unknown as SiyuanPicgoPostApi
  return { api, ctx, siyuan, config }
}

describe("右键压缩并替换", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    compress.mockClear()
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("1234567890", {
      headers: { "Content-Type": "image/gif" },
    }))
    compress.mockResolvedValue(new File(["123"], "test.gif", { type: "image/gif" }))
  })

  const proxyImage = (contentType: string, text: string) => ({
    status: 200,
    contentType,
    bodyEncoding: "base64",
    body: Buffer.from(text).toString("base64"),
  })

  it("自动压缩关闭时也可手动压缩，并保存成新附件", async () => {
    const { api, ctx, siyuan, config } = mockApi()
    expect(await compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).toEqual({
      originalSize: 10,
      compressedSize: 3,
    })
    expect(compress).toHaveBeenCalledWith(expect.any(File), config)
    expect(siyuan.uploadAsset).toHaveBeenCalledOnce()
    expect(ctx.upload).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](assets/compressed.gif "标题")', "markdown")
  })

  it("图床入口上传压缩文件且跳过二次压缩", async () => {
    const { api, ctx, siyuan } = mockApi()
    await compressAndReplaceImage(api, "block", source, resolvedSource, "picgo")
    expect(ctx.upload).toHaveBeenCalledWith([expect.objectContaining({ size: 3 })], { skipCompression: true })
    expect(siyuan.uploadAsset).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](https://bed.example/compressed.gif "标题")', "markdown")
  })

  it("无更小结果时不上传、不替换", async () => {
    const { api, ctx, siyuan } = mockApi()
    compress.mockResolvedValueOnce(undefined)
    expect(await compressAndReplaceImage(api, "block", source, resolvedSource, "picgo")).toBeUndefined()
    expect(ctx.upload).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("图片块处理期间被编辑时不覆盖新内容", async () => {
    const { api, siyuan } = mockApi()
    siyuan.getBlockByID.mockResolvedValueOnce({ markdown }).mockResolvedValueOnce({ markdown: "edited" })
    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).rejects.toThrow("发生变化")
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("只匹配图片地址，不改相似链接或普通链接", () => {
    expect(replaceSelectedImage(`${markdown} ![另一个](assets/original.gif.bak) [链接](${source})`, source, "assets/new.gif"))
      .toBe(`![动画](assets/new.gif "标题") ![另一个](assets/original.gif.bak) [链接](${source})`)
    expect(() => replaceSelectedImage(`${markdown} ${markdown}`, source, "assets/new.gif")).toThrow("唯一定位")
  })

  it("destination 含空白或括号时用尖括号包裹，含尖括号或换行时拒绝", () => {
    expect(replaceSelectedImage(markdown, source, "assets/new image (1).gif"))
      .toBe('![动画](<assets/new image (1).gif> "标题")')
    expect(replaceSelectedImage(`![动画](<${source}> "标题")`, source, "assets/new image.gif"))
      .toBe('![动画](<assets/new image.gif> "标题")')
    expect(replaceSelectedImage(`![动画](<${source}> "标题")`, source, "assets/new.gif"))
      .toBe('![动画](<assets/new.gif> "标题")')
    expect(() => replaceSelectedImage(markdown, source, "assets/new<1>.gif")).toThrow("无法写入 Markdown 链接")
    expect(() => replaceSelectedImage(markdown, source, "assets/new\n1.gif")).toThrow("无法写入 Markdown 链接")
  })

  it("fetch 失败时回退思源代理读取原图并继续压缩替换", async () => {
    const { api, siyuan } = mockApi()
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    siyuan.forwardProxy.mockResolvedValueOnce(proxyImage("image/gif", "1234567890"))

    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).resolves.toEqual({
      originalSize: 10,
      compressedSize: 3,
    })
    expect(siyuan.forwardProxy).toHaveBeenCalledWith(resolvedSource, [], "", "GET", undefined, "text", "base64", 30_000)
    expect(siyuan.uploadAsset).toHaveBeenCalledOnce()
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](assets/compressed.gif "标题")', "markdown")
  })

  it("fetch 返回非 2xx 时回退思源代理读取原图并继续压缩替换", async () => {
    const { api, siyuan } = mockApi()
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
    siyuan.forwardProxy.mockResolvedValueOnce(proxyImage("image/gif", "1234567890"))

    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "picgo")).resolves.toEqual({
      originalSize: 10,
      compressedSize: 3,
    })
    expect(siyuan.forwardProxy).toHaveBeenCalledOnce()
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](https://bed.example/compressed.gif "标题")', "markdown")
  })

  it("fetch 与思源代理都失败时给出含 HTTP 状态码的清晰错误", async () => {
    const { api, ctx, siyuan } = mockApi()
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    siyuan.forwardProxy.mockResolvedValueOnce({ status: 502, contentType: "text/plain", bodyEncoding: "base64", body: "" })
    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).rejects.toThrow("HTTP 502")

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("not found", { status: 404 }))
    siyuan.forwardProxy.mockResolvedValueOnce(undefined)
    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).rejects.toThrow("HTTP 404")

    expect(ctx.upload).not.toHaveBeenCalled()
    expect(siyuan.uploadAsset).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("图床返回空响应体时明确报错且不继续压缩或替换", async () => {
    const { api, siyuan } = mockApi()
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("", {
      headers: { "Content-Type": "image/gif" },
    }))

    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).rejects.toThrow("图床未返回图片数据")
    expect(compress).not.toHaveBeenCalled()
    expect(siyuan.uploadAsset).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("无扩展名且图片类型不支持时明确报错", async () => {
    const { api, siyuan } = mockApi()
    const remote = "https://siyuan.example/no-extension"
    siyuan.getBlockByID.mockResolvedValue({ markdown: `![动画](${remote})` })
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("RIFF", {
      headers: { "Content-Type": "image/webp" },
    }))

    await expect(compressAndReplaceImage(api, "block", remote, remote, "assets")).rejects.toThrow("不支持的图片类型")
    expect(compress).not.toHaveBeenCalled()
    expect(siyuan.uploadAsset).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("带参数的 Content-Type 归一化后能正常压缩替换", async () => {
    const { api, siyuan } = mockApi()
    const remote = "https://siyuan.example/no-extension"
    siyuan.getBlockByID.mockResolvedValue({ markdown: `![动画](${remote})` })
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("1234567890", {
      headers: { "Content-Type": "image/gif; charset=binary" },
    }))

    await expect(compressAndReplaceImage(api, "block", remote, remote, "picgo")).resolves.toEqual({
      originalSize: 10,
      compressedSize: 3,
    })
    const input = compress.mock.calls[0][0] as File
    expect(input.name).toBe("image.gif")
    expect(input.type).toBe("image/gif")
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", "![动画](https://bed.example/compressed.gif)", "markdown")
  })

  it("附件地址含特殊字符时以尖括号形式写入 Markdown", async () => {
    const { api, siyuan } = mockApi()
    siyuan.uploadAsset.mockResolvedValueOnce({ succMap: { image: "assets/compressed image (1).gif" } })

    await expect(compressAndReplaceImage(api, "block", source, resolvedSource, "assets")).resolves.toEqual({
      originalSize: 10,
      compressedSize: 3,
    })
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](<assets/compressed image (1).gif> "标题")', "markdown")
  })
})

describe("图床图片保存为本地附件", () => {
  const remote = "https://bed.example/animation.gif?download=1"
  const originalMarkdown = `![动画](${remote} "标题")`
  const bytes = Uint8Array.of(71, 73, 70, 255, 0)

  function setup() {
    vi.restoreAllMocks()
    compress.mockClear()
    const { api, siyuan } = mockApi()
    siyuan.getBlockByID.mockResolvedValue({ markdown: originalMarkdown })
    siyuan.uploadAsset.mockResolvedValue({ succMap: { image: "assets/local.gif" } })
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(bytes, {
      headers: { "Content-Type": "image/gif" },
    }))
    return { api: api.siyuanApi, siyuan, fetch }
  }

  it.each([false, true])("原样保存 GIF 后只替换当前图片（代理：%s）", async useProxy => {
    const { api, siyuan, fetch } = setup()
    if (useProxy) {
      fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      siyuan.forwardProxy.mockResolvedValue({ status: 200, contentType: "image/gif", bodyEncoding: "base64", body: "R0lG/wA=" })
    }
    await localizeAndReplaceImage(api, "block", remote)
    expect(siyuan.forwardProxy).toHaveBeenCalledTimes(useProxy ? 1 : 0)
    if (useProxy) expect(siyuan.forwardProxy).toHaveBeenCalledWith(remote, [], "", "GET", undefined, "text", "base64", 30_000)
    const form = siyuan.uploadAsset.mock.calls[0][0] as FormData
    const file = form.get("file[]") as File
    expect(file.name).toMatch(/^remote-image-.*\.gif$/)
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes)
    expect(compress).not.toHaveBeenCalled()
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](assets/local.gif "标题")', "markdown")
  })

  it("下载返回非图片或保存失败时不替换文档", async () => {
    const { api, siyuan, fetch } = setup()
    fetch.mockResolvedValueOnce(new Response("<html>error</html>", { headers: { "Content-Type": "text/html" } }))
    await expect(localizeAndReplaceImage(api, "block", remote)).rejects.toThrow("未返回支持的图片")
    expect(siyuan.uploadAsset).not.toHaveBeenCalled()
    siyuan.uploadAsset.mockResolvedValueOnce({ succMap: {} })
    await expect(localizeAndReplaceImage(api, "block", remote)).rejects.toThrow("未返回新附件路径")
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("处理期间不覆盖修改后的文档，也不接收本地地址", async () => {
    const { api, siyuan, fetch } = setup()
    await expect(localizeAndReplaceImage(api, "block", source)).rejects.toThrow("仅支持")
    expect(fetch).not.toHaveBeenCalled()
    siyuan.getBlockByID.mockResolvedValueOnce({ markdown: originalMarkdown }).mockResolvedValueOnce({ markdown: "edited" })
    await expect(localizeAndReplaceImage(api, "block", remote)).rejects.toThrow("发生变化")
    expect(siyuan.updateBlock).not.toHaveBeenCalled()
  })

  it("fetch 返回非 2xx 时回退思源代理并归一化 MIME", async () => {
    const { api, siyuan, fetch } = setup()
    fetch.mockResolvedValueOnce(new Response("missing", { status: 404 }))
    siyuan.forwardProxy.mockResolvedValue({
      status: 200,
      contentType: "image/gif; charset=binary",
      bodyEncoding: "base64",
      body: "R0lG/wA=",
    })

    await localizeAndReplaceImage(api, "block", remote)
    expect(siyuan.forwardProxy).toHaveBeenCalledOnce()
    const form = siyuan.uploadAsset.mock.calls[0][0] as FormData
    expect((form.get("file[]") as File).name).toMatch(/^remote-image-.*\.gif$/)
    expect(siyuan.updateBlock).toHaveBeenCalledWith("block", '![动画](assets/local.gif "标题")', "markdown")
  })

  it("思源未确认更新时不会报告替换成功", async () => {
    const { api, siyuan } = setup()
    siyuan.updateBlock.mockResolvedValueOnce(null)
    await expect(localizeAndReplaceImage(api, "block", remote)).rejects.toThrow("未确认图片块更新")
  })
})
