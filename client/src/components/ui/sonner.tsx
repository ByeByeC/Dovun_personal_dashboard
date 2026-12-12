"use client"

import { useSyncExternalStore } from "react"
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

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()
  const phone = useMediaQuery("(max-width: 639px)")
  const hash = useSyncExternalStore(subscribeToHash, hashSnapshot, hashServerSnapshot)
  // 顶部横幅在手机上占满整行，会压住排期页头的「添加任务 / 更多规划操作」和它们打开的菜单，
  // 横幅里的「撤销」也正好落在「更多」按钮上。排期页把它放到浮动按钮行上方，页头、菜单和撤销都可点；
  // 桌面和其余页面保持顶部居中。
  const planBanner = phone && hashRouteHead(hash) === "plan"
  const bottomOffset = "var(--dovun-float-clearance, calc(76px + env(safe-area-inset-bottom)))"

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      position={planBanner ? "bottom-center" : "top-center"}
      offset={{ bottom: bottomOffset }}
      mobileOffset={{ bottom: bottomOffset }}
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
