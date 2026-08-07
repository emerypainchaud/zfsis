import * as React from "react"

import { cn } from "@/lib/utils"

const Card = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    // Pigeon's `Card.svelte`: the mantle plane, a surface0 hairline, 10px
    // radius, clipped. No shadow - depth here comes from the plane it sits on
    // (`base`) being LIGHTER than the card, not from a drop shadow.
    className={cn(
      "flex flex-col overflow-hidden rounded-[10px] border border-surface0 bg-mantle text-card-foreground transition-colors duration-token",
      className
    )}
    {...props}
  />
))
Card.displayName = "Card"

const CardHeader = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    // Pigeon's `.card-header`: 12px top / 16px sides / 0 bottom - the body
    // owns the gap below it. A column, because shadcn's header carries the
    // description as well as the title; a caller wanting the title-and-actions
    // row pigeon draws puts `flex-row justify-between` on it.
    className={cn("flex shrink-0 flex-col gap-sp-1 px-sp-4 pt-sp-3", className)}
    {...props}
  />
))
CardHeader.displayName = "CardHeader"

const CardTitle = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      // Pigeon's `.card-title`: a structural micro-label, not a headline.
      "text-[0.75rem] font-bold uppercase leading-none tracking-[0.06em] text-overlay0",
      className
    )}
    {...props}
  />
))
CardTitle.displayName = "CardTitle"

const CardDescription = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("text-fs-xs normal-case tracking-normal text-overlay0", className)}
    {...props}
  />
))
CardDescription.displayName = "CardDescription"

const CardContent = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    // 12px top / 16px sides / 16px bottom, and the flexible member of the card.
    className={cn("min-h-0 flex-1 px-sp-4 pb-sp-4 pt-sp-3", className)}
    {...props}
  />
))
CardContent.displayName = "CardContent"

const CardFooter = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "flex shrink-0 items-center gap-sp-2 border-t border-surface0 px-sp-4 py-sp-3",
      className
    )}
    {...props}
  />
))
CardFooter.displayName = "CardFooter"

export { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent }
