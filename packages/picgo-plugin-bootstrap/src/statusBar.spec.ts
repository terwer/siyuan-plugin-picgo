// @vitest-environment jsdom

import { describe, expect, it } from "vitest"
import type PicgoPlugin from "./index"
import { updateStatusBar } from "./statusBar"

describe("updateStatusBar", () => {
  it("以文本内容写入状态，不解析其中的 HTML", () => {
    const container = document.createElement("div")
    const plugin = { statusBarElement: container } as unknown as PicgoPlugin

    updateStatusBar(plugin, '<img src=x onerror="alert(1)">已压缩')
    const item = container.firstElementChild as HTMLElement
    expect(item.className).toBe("toolbar__item b3-tooltips b3-tooltips__w")
    expect(item.getAttribute("aria-label")).toBe("update image status")
    expect(item.style.fontSize).toBe("12px")
    expect(item.textContent).toBe('<img src=x onerror="alert(1)">已压缩')
    expect(item.querySelector("img")).toBeNull()
  })

  it("状态栏元素不存在时不抛错", () => {
    const plugin = { statusBarElement: undefined } as unknown as PicgoPlugin
    expect(() => updateStatusBar(plugin, "完成")).not.toThrow()
  })
})
