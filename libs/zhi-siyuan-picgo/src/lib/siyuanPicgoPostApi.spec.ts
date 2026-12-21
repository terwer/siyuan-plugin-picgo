import { describe, expect, it, vi } from "vitest"
import type { ConfigDomain, UnifiedConfigMigrationState } from "universal-picgo"
import { SIYUAN_PICGO_FILE_MAP_KEY } from "./constants"
import { ImageItem } from "./models/ImageItem"
import { ImageParser } from "./parser/ImageParser"
import { SiyuanPicgoPostApi } from "./siyuanPicgoPostApi"
import { getFileHash } from "./utils/md5Util"

const INITIAL_DOMAINS: UnifiedConfigMigrationState["domains"] = {
  picgoMain: { status: "not-started", importedSources: [] },
  picgoSettings: { status: "not-started", importedSources: [] },
  siyuanBehavior: { status: "not-started", importedSources: [] },
  siyuanConnection: { status: "not-started", importedSources: [] },
  externalPicList: { status: "not-started", importedSources: [] },
  pluginValues: { status: "not-started", importedSources: [] },
  uploaderConfig: { status: "not-started", importedSources: [] },
  lskyState: { status: "not-started", importedSources: [] },
  pasteBootstrap: { status: "not-started", importedSources: [] },
}

const makeState = (overrides: Partial<UnifiedConfigMigrationState> = {}): UnifiedConfigMigrationState => ({
  version: "v3.0-unified-async-config-source",
  status: "not-started",
  attempts: 0,
  ...overrides,
  domains: {
    ...INITIAL_DOMAINS,
    ...(overrides.domains ?? {}),
  },
})

describe("SiyuanPicgoPostApi v3 migration state bridge", () => {
  it("reads the real v3 facade migration state", () => {
    const failedState = makeState({
      status: "failed",
      error: "global failure",
      domains: {
        ...INITIAL_DOMAINS,
        picgoMain: { status: "imported", importedSources: ["success-source"] },
        siyuanConnection: { status: "failed", importedSources: [], error: "kernel timeout" },
      },
    })
    const facade = {
      getSnapshot: vi.fn(() => ({ migration: failedState })),
    }
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.getConfigFacade = vi.fn(() => facade)

    const state = api.getConfigMigrationState()

    expect(state.status).toBe("failed")
    expect(state.version).toBe("v3.0-unified-async-config-source")
    expect(state.domains.siyuanConnection.error).toBe("kernel timeout")
    expect(state.domains.picgoMain.importedSources).toEqual(["success-source"])
  })

  it("retries through facade.retryMigration and keeps successful domains intact", async () => {
    const retriedState = makeState({
      status: "done",
      attempts: 2,
      domains: {
        ...INITIAL_DOMAINS,
        picgoMain: { status: "imported", importedSources: ["success-source"] },
        siyuanConnection: { status: "imported", importedSources: ["browser:siyuan-cfg"] },
      },
    })
    const facade = {
      retryMigration: vi.fn(async (_domains?: ConfigDomain[]) => retriedState),
      flush: vi.fn(async () => undefined),
      reload: vi.fn(async () => ({ migration: retriedState })),
    }
    const ctx = {
      reloadConfigAsync: vi.fn(async () => undefined),
    }
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.getConfigFacadeAsync = vi.fn(async () => facade)
    api.ctx = vi.fn(() => ctx)

    const result = await api.retryConfigMigration(["siyuanConnection"])

    expect(facade.retryMigration).toHaveBeenCalledWith(["siyuanConnection"])
    expect(facade.flush).toHaveBeenCalled()
    expect(facade.reload).toHaveBeenCalled()
    expect(ctx.reloadConfigAsync).toHaveBeenCalled()
    expect(result.domains.picgoMain.importedSources).toEqual(["success-source"])
    expect(result.domains.siyuanConnection.status).toBe("imported")
  })
})

describe("SiyuanPicgoPostApi.parsePostLocalImages", () => {
  const createPostApi = (imageBlocks: any[] = []) => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.siyuanApi = {
      getImageBlocksByID: vi.fn(async () => imageBlocks),
    }
    api.imageParser = new ImageParser()
    return api
  }

  it("binds each local image to the image block that contains it", async () => {
    const api = createPostApi([
      { id: "block-a", markdown: "![a](assets/a.png)" },
      { id: "block-b", markdown: "![b](assets/b.png)" },
    ])

    const images = await api.parsePostLocalImages("page-1", "![a](assets/a.png)\n![b](assets/b.png)")

    expect(images).toEqual([
      { url: "assets/a.png", alt: "a", title: "", isLocal: true, blockId: "block-a" },
      { url: "assets/b.png", alt: "b", title: "", isLocal: true, blockId: "block-b" },
    ])
  })

  it("returns database-table images from the markdown even when there is no image block", async () => {
    const api = createPostApi([])
    const markdown = "|图片|主键|\n| --- | --- |\n|![cat](assets/cat.png)|图片行|"

    const images = await api.parsePostLocalImages("page-1", markdown)

    expect(api.siyuanApi.getImageBlocksByID).toHaveBeenCalledWith("page-1")
    expect(images).toEqual([{ url: "assets/cat.png", alt: "cat", title: "", isLocal: true, blockId: "" }])
  })

  it("returns an empty array when the document has no local images", async () => {
    const api = createPostApi([])

    const images = await api.parsePostLocalImages("page-1", "plain text")

    expect(images).toEqual([])
  })

  it("keeps parsing the markdown when the image-block query fails", async () => {
    const api = createPostApi([])
    api.siyuanApi.getImageBlocksByID = vi.fn(async () => {
      throw new Error("database is busy")
    })

    const images = await api.parsePostLocalImages("page-1", "![a](assets/a.png)")

    expect(images).toEqual([{ url: "assets/a.png", alt: "a", title: "", isLocal: true, blockId: "" }])
    expect(api.logger.warn).toHaveBeenCalled()
  })

  it("includes remote images and skips the image-block query when only remote images exist", async () => {
    const api = createPostApi([])
    const markdown = "![cat](https://cdn.example.com/cat.png?x=1)"

    const images = await api.parsePostImages("page-1", markdown, true)

    expect(images).toEqual([
      { url: "https://cdn.example.com/cat.png?x=1", alt: "cat", title: "", isLocal: false, blockId: "" },
    ])
    expect(api.siyuanApi.getImageBlocksByID).not.toHaveBeenCalled()
  })
})

describe("SiyuanPicgoPostApi.uploadPostImagesToBed", () => {
  it("replaces every database image when one cell has multiple local images", async () => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.imageParser = new ImageParser()
    api.parsePostImages = vi.fn(async () => [
      { url: "assets/a.png", alt: "a", title: "", isLocal: true, blockId: "" },
      { url: "assets/b.png", alt: "b", title: "", isLocal: true, blockId: "" },
    ])
    const imageItems = [
      new ImageItem("assets/a.png", "http://kernel/assets/a.png", true, "a", ""),
      new ImageItem("assets/b.png", "http://kernel/assets/b.png", true, "b", ""),
    ]
    api.doConvertImagesToImagesItemArray = vi.fn(async () => imageItems)
    const fileMap: Record<string, ImageItem> = {}
    for (const item of imageItems) {
      const uploaded = new ImageItem(item.originUrl, "https://bed/" + item.name, false, item.alt, item.title)
      fileMap[uploaded.hash] = uploaded
    }
    api.siyuanApi = {
      getBlockAttrs: vi.fn(async () => ({ [SIYUAN_PICGO_FILE_MAP_KEY]: JSON.stringify(fileMap) })),
    }
    api.uploadSingleImageToBed = vi.fn(async () => undefined)

    const result = await api.uploadPostImagesToBed(
      "page-1",
      {},
      "|图片|主键|\n| --- | --- |\n|![a](assets/a.png) ![b](assets/b.png)|x|"
    )

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(2)
    expect(result.hasImages).toBe(true)
    expect(result.flag).toBe(true)
    expect(result.mdContent).toContain("![a](https://bed/a.png)")
    expect(result.mdContent).toContain("![b](https://bed/b.png)")
    expect(result.mdContent).not.toContain("assets/")
  })

  it("uploads and replaces remote images when includeRemoteImages is enabled", async () => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.imageParser = new ImageParser()
    const remoteUrl = "https://cdn.example.com/photo.png?x=1"
    const uploadedUrl = "https://bed.example.com/photo.png"
    const uploadedHash = getFileHash(remoteUrl)
    const remoteItem = new ImageItem(remoteUrl, remoteUrl, false, "photo", "")
    remoteItem.hash = uploadedHash
    api.parsePostImages = vi.fn(async () => [
      { url: remoteUrl, alt: "photo", title: "", isLocal: false, blockId: "" },
    ])
    api.doConvertImagesToImagesItemArray = vi.fn(async () => [remoteItem])
    const uploadedItem = new ImageItem(remoteUrl, uploadedUrl, false, "photo", "")
    api.siyuanApi = {
      getBlockAttrs: vi.fn(async () => ({
        [SIYUAN_PICGO_FILE_MAP_KEY]: JSON.stringify({ [uploadedHash]: uploadedItem }),
      })),
    }
    api.uploadSingleImageToBed = vi.fn(async () => undefined)
    const markdown = `![photo](${remoteUrl})`

    const result = await api.uploadPostImagesToBed("page-1", {}, markdown, { includeRemoteImages: true })

    expect(api.parsePostImages).toHaveBeenCalledWith("page-1", markdown, true)
    expect(api.uploadSingleImageToBed).toHaveBeenCalledWith("page-1", {}, remoteItem, true)
    expect(result.hasImages).toBe(true)
    expect(result.flag).toBe(true)
    expect(result.mdContent).toContain(`![photo](${uploadedUrl})`)
    expect(result.mdContent).not.toContain(remoteUrl)
  })

  it("keeps remote images untouched by default", async () => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.imageParser = new ImageParser()
    const remoteUrl = "https://cdn.example.com/photo.png"
    const remoteItem = new ImageItem(remoteUrl, remoteUrl, false, "photo", "")
    api.parsePostImages = vi.fn(async () => [
      { url: remoteUrl, alt: "photo", title: "", isLocal: false, blockId: "" },
    ])
    api.doConvertImagesToImagesItemArray = vi.fn(async () => [remoteItem])
    api.siyuanApi = { getBlockAttrs: vi.fn(async () => ({})) }
    api.uploadSingleImageToBed = vi.fn(async () => undefined)
    const markdown = `![photo](${remoteUrl})`

    const result = await api.uploadPostImagesToBed("page-1", {}, markdown)

    expect(api.parsePostImages).toHaveBeenCalledWith("page-1", markdown, false)
    expect(api.uploadSingleImageToBed).not.toHaveBeenCalled()
    expect(result.mdContent).toBe(markdown)
  })

  const createUploadingApi = (
    uploadImpl: (api: any, pageId: string, attrs: any, imageItem: ImageItem) => Promise<void>
  ) => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.imageParser = new ImageParser()
    api.siyuanConfig = { apiUrl: "http://kernel" }
    const blockAttrs: Record<string, any> = {}
    api.blockAttrs = blockAttrs
    api.siyuanApi = {
      getImageBlocksByID: vi.fn(async () => []),
      getBlockAttrs: vi.fn(async () => ({ ...blockAttrs })),
      setBlockAttrs: vi.fn(async (_pageId: string, attrs: Record<string, any>) => {
        Object.assign(blockAttrs, attrs)
      }),
    }
    api.uploadSingleImageToBed = vi.fn(async (pageId: string, attrs: any, imageItem: ImageItem) => {
      await uploadImpl(api, pageId, attrs, imageItem)
    })
    return api
  }

  const persistUploadedImage = async (
    api: any,
    pageId: string,
    attrs: any,
    imageItem: ImageItem,
    uploadedUrl: string
  ) => {
    const fileMap = JSON.parse(attrs?.[SIYUAN_PICGO_FILE_MAP_KEY] ?? "{}")
    const uploaded = new ImageItem(imageItem.originUrl, uploadedUrl, false, imageItem.alt, imageItem.title)
    uploaded.hash = imageItem.hash
    fileMap[imageItem.hash] = uploaded
    await api.siyuanApi.setBlockAttrs(pageId, {
      [SIYUAN_PICGO_FILE_MAP_KEY]: JSON.stringify(fileMap),
    })
  }

  it("persists every file-map entry when uploading multiple local images", async () => {
    const api = createUploadingApi(async (currentApi, pageId, attrs, imageItem) => {
      await persistUploadedImage(currentApi, pageId, attrs, imageItem, `https://bed/${imageItem.name}`)
    })
    api.parsePostImages = vi.fn(async () => [
      { url: "assets/a.png", alt: "a", title: "", isLocal: true, blockId: "" },
      { url: "assets/b.png", alt: "b", title: "", isLocal: true, blockId: "" },
      { url: "assets/c.png", alt: "c", title: "", isLocal: true, blockId: "" },
    ])
    const markdown = "![a](assets/a.png)\n![b](assets/b.png)\n![c](assets/c.png)"

    const result = await api.uploadPostImagesToBed("page-1", {}, markdown)

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(3)
    const persistedMap = JSON.parse(api.blockAttrs[SIYUAN_PICGO_FILE_MAP_KEY] ?? "{}")
    expect(Object.keys(persistedMap)).toHaveLength(3)
    expect(result.hasImages).toBe(true)
    expect(result.flag).toBe(true)
    expect(result.errmsg).toBe("")
    expect(result.mdContent).toBe(
      "![a](https://bed/a.png)\n![b](https://bed/b.png)\n![c](https://bed/c.png)"
    )

    // 第二张、第三张上传时传入的 attrs 必须包含此前已保存的全部映射
    const secondMap = JSON.parse(api.uploadSingleImageToBed.mock.calls[1][1][SIYUAN_PICGO_FILE_MAP_KEY])
    const thirdMap = JSON.parse(api.uploadSingleImageToBed.mock.calls[2][1][SIYUAN_PICGO_FILE_MAP_KEY])
    expect(Object.keys(secondMap)).toHaveLength(1)
    expect(Object.keys(thirdMap)).toHaveLength(2)
  })

  it("does not upload again when publishing multiple local images repeatedly", async () => {
    const api = createUploadingApi(async (currentApi, pageId, attrs, imageItem) => {
      await persistUploadedImage(currentApi, pageId, attrs, imageItem, `https://bed/${imageItem.name}`)
    })
    api.parsePostImages = vi.fn(async () => [
      { url: "assets/a.png", alt: "a", title: "", isLocal: true, blockId: "" },
      { url: "assets/b.png", alt: "b", title: "", isLocal: true, blockId: "" },
    ])
    const markdown = "![a](assets/a.png)\n![b](assets/b.png)"

    const first = await api.uploadPostImagesToBed("page-1", {}, markdown)
    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(2)

    const second = await api.uploadPostImagesToBed("page-1", { ...api.blockAttrs }, markdown)

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(2)
    expect(second.flag).toBe(true)
    expect(second.errmsg).toBe("")
    expect(second.mdContent).toBe(first.mdContent)
  })

  it("uploads angle-bracket, protocol-relative and HTML remote images and reuses cache on repeat publish", async () => {
    const api = createUploadingApi(async (currentApi, pageId, attrs, imageItem) => {
      await persistUploadedImage(
        currentApi,
        pageId,
        attrs,
        imageItem,
        `https://bed.example.com/${imageItem.alt || "image"}.png`
      )
    })
    const markdown = [
      "![angle](<https://cdn.example.com/angle.png>)",
      "![proto](//cdn.example.com/proto.png?x=1)",
      '<img src="https://cdn.example.com/html.png" alt="html">',
    ].join("\n")

    const first = await api.uploadPostImagesToBed("page-1", {}, markdown, { includeRemoteImages: true })

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(3)
    expect(api.uploadSingleImageToBed.mock.calls.map((call: any[]) => call[2].originUrl)).toEqual([
      "https://cdn.example.com/angle.png",
      "//cdn.example.com/proto.png?x=1",
      "https://cdn.example.com/html.png",
    ])
    expect(api.uploadSingleImageToBed.mock.calls.every((call: any[]) => call[3] === true)).toBe(true)
    expect(Object.keys(JSON.parse(api.blockAttrs[SIYUAN_PICGO_FILE_MAP_KEY] ?? "{}"))).toHaveLength(3)
    expect(first.flag).toBe(true)
    expect(first.errmsg).toBe("")
    expect(first.mdContent).toContain("![angle](<https://bed.example.com/angle.png>)")
    expect(first.mdContent).toContain("![proto](https://bed.example.com/proto.png)")
    expect(first.mdContent).toContain('<img src="https://bed.example.com/html.png" alt="html">')

    const second = await api.uploadPostImagesToBed("page-1", { ...api.blockAttrs }, markdown, {
      includeRemoteImages: true,
    })

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(3)
    expect(second.flag).toBe(true)
    expect(second.errmsg).toBe("")
    expect(second.mdContent).toBe(first.mdContent)
  })

  it("aggregates all failures and keeps flag=true when some images fail", async () => {
    const api = createUploadingApi(async (currentApi, pageId, attrs, imageItem) => {
      if (imageItem.originUrl.endsWith("/bad-a.png")) {
        throw new Error("download failed: a")
      }
      if (imageItem.originUrl.endsWith("/bad-b.png")) {
        throw new Error("download failed: b")
      }
      await persistUploadedImage(currentApi, pageId, attrs, imageItem, "https://bed.example.com/ok.png")
    })
    const markdown = [
      "![a](https://cdn.example.com/bad-a.png)",
      "![ok](https://cdn.example.com/ok.png)",
      "![b](https://cdn.example.com/bad-b.png)",
    ].join("\n")

    const result = await api.uploadPostImagesToBed("page-1", {}, markdown, { includeRemoteImages: true })

    expect(api.uploadSingleImageToBed).toHaveBeenCalledTimes(3)
    expect(result.hasImages).toBe(true)
    expect(result.flag).toBe(true)
    expect(result.errmsg).toContain("https://cdn.example.com/bad-a.png")
    expect(result.errmsg).toContain("download failed: a")
    expect(result.errmsg).toContain("https://cdn.example.com/bad-b.png")
    expect(result.errmsg).toContain("download failed: b")
    expect(result.errmsg).not.toContain("https://cdn.example.com/ok.png")
    expect(result.mdContent).toContain("![a](https://cdn.example.com/bad-a.png)")
    expect(result.mdContent).toContain("![ok](https://bed.example.com/ok.png)")
    expect(result.mdContent).toContain("![b](https://cdn.example.com/bad-b.png)")

    // 失败图片不写入 fileMap，也不污染后续上传使用的 attrs
    expect(Object.keys(JSON.parse(api.blockAttrs[SIYUAN_PICGO_FILE_MAP_KEY] ?? "{}"))).toHaveLength(1)
    expect(api.uploadSingleImageToBed.mock.calls[1][1]).toEqual({})
    const thirdCallAttrsMap = JSON.parse(
      api.uploadSingleImageToBed.mock.calls[2][1][SIYUAN_PICGO_FILE_MAP_KEY] ?? "{}"
    )
    expect(Object.keys(thirdCallAttrsMap)).toHaveLength(1)
  })

  it("returns flag=false with every failure aggregated when all images fail", async () => {
    const api = createUploadingApi(async () => {
      throw new Error("uploader unavailable")
    })
    const markdown = [
      "![a](https://cdn.example.com/a.png)",
      "![b](https://cdn.example.com/b.png)",
    ].join("\n")

    const result = await api.uploadPostImagesToBed("page-1", {}, markdown, { includeRemoteImages: true })

    expect(result.hasImages).toBe(true)
    expect(result.flag).toBe(false)
    expect(result.errmsg).toContain("https://cdn.example.com/a.png")
    expect(result.errmsg).toContain("https://cdn.example.com/b.png")
    expect(result.errmsg.match(/uploader unavailable/g)).toHaveLength(2)
    expect(result.mdContent).toBe(markdown)
  })
})

describe("SiyuanPicgoPostApi.uploadSingleImageToBed", () => {
  it("uploads protocol-relative remote images via https and keeps the original URL as cache key", async () => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.isSiyuanOrSiyuanNewWin = false
    const ctx = {
      reloadConfigAsync: vi.fn(async () => undefined),
      getConfig: vi.fn(() => false),
    }
    api.ctx = vi.fn(() => ctx)
    api.originalUpload = vi.fn(async () => [{ imgUrl: "https://bed.example.com/proto.png" }])
    api.siyuanApi = {
      setBlockAttrs: vi.fn(async () => undefined),
    }
    const originUrl = "//cdn.example.com/proto.png?x=1"
    const remoteItem = new ImageItem(originUrl, originUrl, false, "proto", "")

    await api.uploadSingleImageToBed("page-1", {}, remoteItem, true)

    expect(api.originalUpload).toHaveBeenCalledWith(["https://cdn.example.com/proto.png?x=1"])
    expect(api.siyuanApi.setBlockAttrs).toHaveBeenCalledWith(
      "page-1",
      expect.objectContaining({ [SIYUAN_PICGO_FILE_MAP_KEY]: expect.any(String) })
    )
    const savedMap = JSON.parse(api.siyuanApi.setBlockAttrs.mock.calls[0][1][SIYUAN_PICGO_FILE_MAP_KEY])
    expect(savedMap[getFileHash(originUrl)]).toMatchObject({
      originUrl,
      url: "https://bed.example.com/proto.png",
      isLocal: false,
    })
  })
})

describe("SiyuanPicgoPostApi.getImageBlocksInScope", () => {
  const ROOT_ID = "20261120122056-w4d5tyy"
  const FOCUS_ID = "20261120122056-sf4l9x9"
  const CHILD_ID = "20261120122056-y0dv20c"

  const createPostApi = (overrides: { headingChildren?: string[] | null; headingError?: Error } = {}) => {
    const api = Object.create(SiyuanPicgoPostApi.prototype) as any
    api.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    api.siyuanApi = {
      getImageBlocksByID: vi.fn(async () => [{ id: "doc-block" }]),
      sql: vi.fn(async () => [{ id: "scoped-block" }]),
      siyuanRequest: vi.fn(async () => {
        if (overrides.headingError) {
          throw overrides.headingError
        }
        return overrides.headingChildren ?? []
      }),
    }
    return api
  }

  it("keeps the whole-document query when no focus block is given", async () => {
    const api = createPostApi()

    const blocks = await api.getImageBlocksInScope(ROOT_ID)
    const blocksForRoot = await api.getImageBlocksInScope(ROOT_ID, "")

    expect(blocks).toEqual([{ id: "doc-block" }])
    expect(blocksForRoot).toEqual([{ id: "doc-block" }])
    expect(api.siyuanApi.getImageBlocksByID).toHaveBeenCalledTimes(2)
    expect(api.siyuanApi.sql).not.toHaveBeenCalled()
  })

  it("keeps the whole-document query when the focus block is the document itself", async () => {
    const api = createPostApi()

    await api.getImageBlocksInScope(ROOT_ID, ROOT_ID)

    expect(api.siyuanApi.getImageBlocksByID).toHaveBeenCalledWith(ROOT_ID)
    expect(api.siyuanApi.sql).not.toHaveBeenCalled()
  })

  it("queries the heading subtree including nested heading children", async () => {
    const api = createPostApi({ headingChildren: [CHILD_ID, "20261120122056-nd7mpfq"] })

    const blocks = await api.getImageBlocksInScope(ROOT_ID, FOCUS_ID)

    expect(api.siyuanApi.siyuanRequest).toHaveBeenCalledWith("/api/block/getHeadingChildrenIDs", { id: FOCUS_ID })
    const sql = api.siyuanApi.sql.mock.calls[0][0] as string
    expect(sql).toContain(`'${FOCUS_ID}'`)
    expect(sql).toContain(`'${CHILD_ID}'`)
    expect(sql).toContain(`b.root_id = '${ROOT_ID}'`)
    expect(sql).toContain("ORDER BY d.depth DESC")
    expect(sql).toContain("LIMIT 10000")
    expect(blocks).toEqual([{ id: "scoped-block" }])
  })

  it("falls back to the focus block when heading children are unavailable", async () => {
    const api = createPostApi({ headingError: new Error("not found") })

    await api.getImageBlocksInScope(ROOT_ID, FOCUS_ID)

    expect(api.logger.warn).toHaveBeenCalled()
    const sql = api.siyuanApi.sql.mock.calls[0][0] as string
    expect(sql).toContain(`'${FOCUS_ID}'`)
    expect(api.siyuanApi.sql).toHaveBeenCalledTimes(1)
  })

  it("skips the scoped query for an invalid document id", async () => {
    const api = createPostApi({ headingChildren: [CHILD_ID] })

    const blocks = await api.getImageBlocksInScope("invalid-doc", FOCUS_ID)

    expect(blocks).toEqual([])
    expect(api.siyuanApi.sql).not.toHaveBeenCalled()
  })
})
