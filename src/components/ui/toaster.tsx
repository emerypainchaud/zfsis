import { Bell, TriangleAlert } from "lucide-react"

import { useToast } from "@/hooks/use-toast"
import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast"

/**
 * The toast stack.
 *
 * The layout is pigeon's `ToastStack.svelte`: a 34px tinted glyph badge, then
 * a title/body column, then the dismiss in the corner. The badge is what makes
 * the stack scannable - the hue tells you the class of the notice before the
 * words do, which matters when three arrive during a transfer.
 */
export function Toaster() {
  const { toasts } = useToast()

  return (
    <ToastProvider>
      {toasts.map(function ({ id, title, description, action, ...props }) {
        const destructive = props.variant === "destructive"
        const Icon = destructive ? TriangleAlert : Bell

        return (
          <Toast key={id} {...props}>
            <div
              className={
                "grid h-[34px] w-[34px] flex-none place-items-center rounded-[10px] " +
                (destructive ? "tint-destructive" : "tint-info")
              }
              aria-hidden="true"
            >
              <Icon className="h-[17px] w-[17px]" strokeWidth={2} />
            </div>

            <div className="grid min-w-0 flex-1 gap-0.5">
              {title && <ToastTitle>{title}</ToastTitle>}
              {description && (
                <ToastDescription>{description}</ToastDescription>
              )}
              {action && <div className="mt-[9px] flex items-center gap-sp-2">{action}</div>}
            </div>

            <ToastClose />
          </Toast>
        )
      })}
      <ToastViewport />
    </ToastProvider>
  )
}
