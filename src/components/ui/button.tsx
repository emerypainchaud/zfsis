import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * Pigeon's `Button.svelte`, ported onto the shadcn variant surface.
 *
 * The geometry is theirs verbatim: 8px radius, a 1px border that every variant
 * carries (transparent when unused, so a ghost and a filled button are the same
 * height), `--fs-sm` at weight 600, and `--focus-ring` rather than an offset
 * ring. The filled variants brighten on hover instead of fading, which is what
 * keeps a pastel accent from going muddy when you press it.
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-sp-2 whitespace-nowrap rounded-md border border-transparent text-fs-sm font-semibold transition-all duration-token focus-visible:outline-none focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // `.primary` — a filled accent taking dark ink, brightening on hover.
        default: "bg-primary text-primary-foreground hover:brightness-110",
        // `.btn-confirm` from ConfirmModal: the irreversible action.
        destructive: "bg-destructive text-destructive-foreground hover:brightness-110",
        // `.danger` — the tinted destructive, for a button that sits inside a
        // toolbar rather than at the end of a confirmation.
        danger:
          "tint-destructive hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_25%,transparent)]",
        // The quiet accent action - pigeon's rail treatment. A tinted wash with
        // accent ink and an accent hairline, NOT a solid pill: a create button
        // that lives permanently in the chrome should read as seasoning, and a
        // filled accent block in a sidebar is paint.
        accent:
          "border-[color:color-mix(in_srgb,hsl(var(--primary))_34%,transparent)] bg-[color-mix(in_srgb,hsl(var(--primary))_12%,transparent)] text-primary hover:border-[color:color-mix(in_srgb,hsl(var(--primary))_55%,transparent)] hover:bg-[color-mix(in_srgb,hsl(var(--primary))_20%,transparent)]",
        // `.ghost` — the house secondary action: no fill, a control border.
        outline:
          "border-[color:var(--ctl-border)] bg-transparent text-subtext0 hover:border-[color:var(--ctl-border-hover)] hover:bg-surface0 hover:text-foreground",
        // `.secondary` — a filled neutral, one rung up the control ladder.
        secondary: "bg-surface1 text-foreground hover:bg-surface2",
        // `.icon-btn` / `.nav-btn` — chromeless until hovered.
        ghost: "text-subtext0 hover:bg-surface0 hover:text-foreground",
        link: "text-info underline-offset-4 hover:underline",
      },
      // Pigeon's two sizes, converted from its padding to explicit heights so
      // a button lines up with an input beside it: `.btn` computes to ~37px
      // and `.btn.sm` to ~29px.
      size: {
        default: "h-9 px-[0.9rem] py-2",
        sm: "h-7 px-sp-2 text-fs-xs",
        lg: "h-10 px-sp-5",
        // 28px square — the command-bar `.icon-btn`/`.nav-btn` footprint.
        icon: "h-7 w-7 rounded-[7px] px-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
