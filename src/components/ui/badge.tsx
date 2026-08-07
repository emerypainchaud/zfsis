import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  // Pigeon's `Badge.svelte` geometry: 2px/8px padding, a 6px radius (NOT a
  // pill - the pill is `.chip`, which is a different idiom), 0.7rem uppercase
  // at weight 600 with 0.04em tracking. Metrics inside are tabular.
  "inline-flex items-center rounded-sm border border-transparent px-sp-2 py-0.5 text-[0.7rem] font-semibold uppercase tracking-[0.04em] tabular-nums whitespace-nowrap transition-colors duration-token focus:outline-none focus:shadow-focus",
  {
    variants: {
      variant: {
        // `.default` in pigeon is a NEUTRAL badge (surface1 + subtext), not a
        // filled accent: a badge reports, it does not ask to be clicked.
        default: "bg-surface1 text-subtext0",
        secondary: "bg-surface0 text-subtext0",
        destructive: "tint-destructive",
        outline: "border-surface1 text-subtext0",
        // `.active` — the accent badge, tinted rather than filled.
        active: "tint-primary",
        // Tinted variants: a 15% wash of the hue with the hue as the text
        // colour, the same recipe as the `.tint-*` classes. Quieter than the
        // solid variants, which is what a *state* badge wants - it is reporting,
        // not asking to be clicked.
        success: "tint-success",
        warning: "tint-warning",
        info: "tint-info",
        muted: "tint-neutral",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

export { Badge, badgeVariants }
