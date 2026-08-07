import * as React from "react"
import * as ToastPrimitives from "@radix-ui/react-toast"
import { cva, type VariantProps } from "class-variance-authority"
import { X } from "lucide-react"

import { cn } from "@/lib/utils"

const ToastProvider = ToastPrimitives.Provider

const ToastViewport = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Viewport>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Viewport>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Viewport
    ref={ref}
    className={cn(
      // Pigeon's `.stack`, verbatim: bottom-right, 22px off both edges, 372px
      // wide, 10px between toasts. Not top-on-mobile - this is a desktop app in
      // a fixed window, and the top edge is where the header and the status
      // strip live. 372px is wide enough for two lines of a dataset path and
      // narrow enough not to cover a file pane.
      "fixed bottom-[22px] right-[22px] z-[500] flex max-h-screen w-full max-w-[372px] flex-col gap-[10px]",
      className
    )}
    {...props}
  />
))
ToastViewport.displayName = ToastPrimitives.Viewport.displayName

const toastVariants = cva(
  // Pigeon's `.toast`: a plane one step DARKER than the mantle (so it reads as
  // lifted off everything, including a modal), a surface1 hairline, 12px
  // radius, 14/15/13 padding, and the deep two-part shadow. Entry is their
  // overshoot curve rather than a slide, because the toast is arriving from
  // nowhere - it was not off-screen a moment ago.
  //
  // The second toast in the stack is staggered 120ms, which is what makes two
  // arriving at once read as a sequence instead of a jump.
  //
  // The global `@media (prefers-reduced-motion: reduce)` block in index.css
  // collapses every animation-duration to ~0, so this appears instantly there
  // without needing a per-variant opt-out here.
  "group pointer-events-auto relative flex w-full items-start justify-between gap-sp-3 rounded-lg border border-surface1 bg-[color-mix(in_srgb,hsl(var(--mantle))_92%,black)] px-[15px] pb-[13px] pt-[14px] pr-8 text-foreground shadow-soft-lg transition-all [&:nth-child(2)]:[animation-delay:0.12s] data-[swipe=cancel]:translate-x-0 data-[swipe=end]:translate-x-[var(--radix-toast-swipe-end-x)] data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)] data-[swipe=move]:transition-none data-[state=open]:animate-toast-in data-[state=closed]:animate-out data-[swipe=end]:animate-out data-[state=closed]:fade-out-80 data-[state=closed]:slide-out-to-right-full",
  {
    variants: {
      variant: {
        default: "",
        // The actionable toast carries a tinted edge plus the soft breathing
        // ring pigeon uses to mark "this one wants something from you". The
        // ring is a ::before inset overlay so it never affects layout.
        destructive:
          "destructive group border-[color:color-mix(in_srgb,hsl(var(--destructive))_38%,hsl(var(--surface1)))] before:pointer-events-none before:absolute before:-inset-px before:rounded-[inherit] before:border before:border-[color:color-mix(in_srgb,hsl(var(--destructive))_55%,transparent)] before:opacity-0 before:animate-toast-breathe before:content-['']",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

const Toast = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Root> &
    VariantProps<typeof toastVariants>
>(({ className, variant, ...props }, ref) => {
  return (
    <ToastPrimitives.Root
      ref={ref}
      className={cn(toastVariants({ variant }), className)}
      {...props}
    />
  )
})
Toast.displayName = ToastPrimitives.Root.displayName

const ToastAction = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Action>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Action>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Action
    ref={ref}
    className={cn(
      "inline-flex h-7 shrink-0 items-center justify-center rounded-sm border border-surface1 bg-transparent px-sp-2 text-fs-sm font-semibold text-subtext0 transition-colors duration-token hover:border-surface2 hover:bg-surface0 hover:text-foreground focus:outline-none focus:shadow-focus disabled:pointer-events-none disabled:opacity-50 group-[.destructive]:border-[color:color-mix(in_srgb,hsl(var(--destructive))_45%,transparent)] group-[.destructive]:text-destructive group-[.destructive]:hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_20%,transparent)]",
      className
    )}
    {...props}
  />
))
ToastAction.displayName = ToastPrimitives.Action.displayName

const ToastClose = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Close>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Close>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Close
    ref={ref}
    className={cn(
      // Pigeon keeps the dismiss visible at 55% rather than hiding it until
      // hover: a toast you cannot see how to close is a toast you wait out.
      "absolute right-[9px] top-[9px] rounded-[4px] px-1 py-0.5 text-subtext0 opacity-55 transition-opacity hover:bg-[color-mix(in_srgb,currentColor_12%,transparent)] hover:opacity-100 focus:opacity-100 focus:outline-none focus:shadow-focus",
      className
    )}
    toast-close=""
    {...props}
  >
    <X className="h-3.5 w-3.5" />
  </ToastPrimitives.Close>
))
ToastClose.displayName = ToastPrimitives.Close.displayName

const ToastTitle = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Title>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Title>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Title
    ref={ref}
    className={cn(
      // 13.5px / 650 — pigeon's `h5`.
      "text-[13.5px] font-semibold text-foreground group-[.destructive]:text-destructive",
      className
    )}
    {...props}
  />
))
ToastTitle.displayName = ToastPrimitives.Title.displayName

const ToastDescription = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Description>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Description>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Description
    ref={ref}
    className={cn("text-[12.5px] leading-[1.45] text-subtext0", className)}
    {...props}
  />
))
ToastDescription.displayName = ToastPrimitives.Description.displayName

type ToastProps = React.ComponentPropsWithoutRef<typeof Toast>

type ToastActionElement = React.ReactElement<typeof ToastAction>

export {
  type ToastProps,
  type ToastActionElement,
  ToastProvider,
  ToastViewport,
  Toast,
  ToastTitle,
  ToastDescription,
  ToastClose,
  ToastAction,
}
