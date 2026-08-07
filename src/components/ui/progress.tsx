import * as React from "react"
import * as ProgressPrimitive from "@radix-ui/react-progress"

import { cn } from "@/lib/utils"

const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>
>(({ className, value, ...props }, ref) => (
  <ProgressPrimitive.Root
    ref={ref}
    className={cn(
      "relative h-1.5 w-full overflow-hidden rounded-pill bg-surface0",
      className
    )}
    {...props}
  >
    <ProgressPrimitive.Indicator
      // Pigeon's `.progress-bar.transfer`: a blue-to-accent gradient, not a
      // flat fill. Two hues across the bar means the leading edge is always
      // the brightest part of it, which is what reads as motion.
      className="h-full w-full flex-1 bg-gradient-to-r from-info to-primary transition-all"
      style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
    />
  </ProgressPrimitive.Root>
))
Progress.displayName = ProgressPrimitive.Root.displayName

export { Progress }
