"use client"

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { useMediaQuery } from "@/hooks/useMediaQuery.js"
import { hashRouteHead } from "@/lib/focus-presentation.js"

/** 手机上排期页用底部横幅（见下）；随 hash 路由切换即时生效。 */
const subscribeToHash = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange)
  return () => window.removeEventListener("hashchange", onChange)
}
const hashSnapshot = () => window.location.hash
const hashServerSnapshot = () => ""

/** 横幅与它让开的底部区域之间留出的空隙。 */
const BANNER_GAP = 8
/** 还没有横幅时按一行估算，用来判断上方是否放得下。 */
const BANNER_HEIGHT = 56
/** Sonner 默认的相邻横幅间距。 */
const BANNER_STACK_GAP = 14

type BannerPlacement = {
  position: "top-center" | "bottom-center"
  top?: string
  bottom?: string
}

const defaultPlacement: BannerPlacement = {
  position: "bottom-center",
  bottom: "var(--dovun-float-clearance, calc(76px + env(safe-area-inset-bottom)))",
}

function px(value: number) {
  return `${Math.max(0, Math.round(value))}px`
}

function visibleRect(node: Element) {
  const rect = node.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= window.innerHeight) return null
  const style = getComputedStyle(node)
  if (style.display === "none" || style.visibility === "hidden") return null
  return rect
}

/** 当前横幅整体高度。位置变化不影响它，因此可以用来判断上方空间够不够。 */
function bannerStackHeight() {
  const heights = [...document.querySelectorAll<HTMLElement>("[data-sonner-toast]")]
    .map((node) => node.getBoundingClientRect().height)
    .filter((height) => height > 0)
  if (!heights.length) return BANNER_HEIGHT
  return heights.reduce((sum, height) => sum + height, 0) + (heights.length - 1) * BANNER_STACK_GAP
}

/**
 * 手机排期页横幅的落点：
 * - 暂存栏展开时，整条横幅抬到暂存栏上方，最后一行仍可拖动，栏头按钮也不被盖。
 * - 任务详情 / AI 助手 / 待安排抽屉打开时，抬到抽屉顶边之上；抽屉接近全屏、上方放不下时，
 *   落在抽屉页头下方，避开页头按钮、输入框和发送。
 * - 其余情况保持在浮动导航 / 助手按钮上方（--dovun-float-clearance）。
 */
function measurePlanPlacement(): BannerPlacement {
  const viewport = window.innerHeight
  let sheet: HTMLElement | null = null
  let sheetTop = Number.POSITIVE_INFINITY
  for (const node of document.querySelectorAll<HTMLElement>(".dovun-mobile-sheet")) {
    const rect = visibleRect(node)
    if (!rect || rect.top >= sheetTop) continue
    sheet = node
    sheetTop = rect.top
  }
  if (sheet) {
    const stack = bannerStackHeight()
    if (sheetTop >= stack + BANNER_GAP * 2) {
      return { position: "bottom-center", bottom: px(viewport - sheetTop + BANNER_GAP) }
    }
    // 抽屉已经接近全屏：上方没有整条横幅的空间，放到抽屉页头下方，避免盖住页头、输入框和发送。
    let top = sheetTop + BANNER_GAP
    for (const node of sheet.querySelectorAll<HTMLElement>(".dovun-sheet-grip, .dovun-rail-header, .assistant-header, .dovun-detail-tabs, .plan-mobile-tray-header")) {
      const rect = visibleRect(node)
      if (rect) top = Math.max(top, rect.bottom + BANNER_GAP)
    }
    return { position: "top-center", top: px(top) }
  }
  const floatClearance = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dovun-float-clearance"))
  let bottom = Number.isFinite(floatClearance) && floatClearance > 0 ? floatClearance : 76
  const dock = document.querySelector<HTMLElement>(".plan-mobile-dock")
  const dockRect = dock ? visibleRect(dock) : null
  if (dockRect) bottom = Math.max(bottom, viewport - dockRect.top + BANNER_GAP)
  return { position: "bottom-center", bottom: px(bottom) }
}

function samePlacement(a: BannerPlacement, b: BannerPlacement) {
  return a.position === b.position && a.top === b.top && a.bottom === b.bottom
}

function usePlanBannerPlacement(active: boolean) {
  const [placement, setPlacement] = useState<BannerPlacement>(defaultPlacement)
  const placementRef = useRef(placement)
  placementRef.current = placement
  useLayoutEffect(() => {
    if (!active) return
    let frame = 0
    let framesLeft = 0
    let disposed = false
    const update = () => {
      frame = 0
      if (disposed) return
      const next = measurePlanPlacement()
      if (!samePlacement(placementRef.current, next)) {
        placementRef.current = next
        setPlacement(next)
      }
      // 抽屉的入场和吸附是 transform 动画，几何在变但不会触发 mutation；在事件之后跟一段帧。
      if (framesLeft > 0) {
        framesLeft -= 1
        frame = requestAnimationFrame(update)
      }
    }
    const schedule = (frames = 60) => {
      if (disposed) return
      framesLeft = Math.max(framesLeft, frames)
      if (!frame) frame = requestAnimationFrame(update)
    }
    schedule()
    // 动画结束时补一次直接测量：即使动画期间掉帧，最终位置也不会停在中间档。
    const settle = () => { framesLeft = 0; update() }
    const onEnvironmentChange = () => schedule()
    window.addEventListener("resize", onEnvironmentChange)
    window.addEventListener("scroll", onEnvironmentChange, true)
    window.visualViewport?.addEventListener("resize", onEnvironmentChange)
    window.visualViewport?.addEventListener("scroll", onEnvironmentChange)
    document.addEventListener("animationend", settle, true)
    document.addEventListener("transitionend", settle, true)
    // 抽屉换档、暂存栏出现和消失都直接改 DOM 属性或样式；观察这些变化比轮询更省。
    const observer = new MutationObserver(() => schedule())
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "data-sheet-snap", "data-chat", "data-task", "data-under-sheet", "data-staging", "data-state"],
    })
    return () => {
      disposed = true
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener("resize", onEnvironmentChange)
      window.removeEventListener("scroll", onEnvironmentChange, true)
      window.visualViewport?.removeEventListener("resize", onEnvironmentChange)
      window.visualViewport?.removeEventListener("scroll", onEnvironmentChange)
      document.removeEventListener("animationend", settle, true)
      document.removeEventListener("transitionend", settle, true)
      observer.disconnect()
    }
  }, [active])
  return placement
}

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()
  const phone = useMediaQuery("(max-width: 639px)")
  const hash = useSyncExternalStore(subscribeToHash, hashSnapshot, hashServerSnapshot)
  // 顶部横幅在手机上占满整行，会压住排期页头的「添加任务 / 更多规划操作」和它们打开的菜单，
  // 横幅里的「撤销」也正好落在「更多」按钮上。排期页按当前暂存栏和抽屉的实际位置把横幅抬到它们上方；
  // 桌面和其余页面保持顶部居中。
  const planBanner = phone && hashRouteHead(hash) === "plan"
  const placement = usePlanBannerPlacement(planBanner)
  const offset = planBanner ? { top: placement.top, bottom: placement.bottom } : {}

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      position={planBanner ? placement.position : "top-center"}
      offset={offset}
      mobileOffset={offset}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      toastOptions={{
        classNames: {
          toast: "dovun-toast",
          title: "dovun-toast-title",
          description: "dovun-toast-description",
          actionButton: "dovun-toast-action",
          cancelButton: "dovun-toast-cancel",
        },
      }}
      style={
        {
          "--width": "352px",
          "--normal-bg": "var(--glass-bg-strong)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--glass-border)",
          "--border-radius": "var(--surface-overlay-radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
