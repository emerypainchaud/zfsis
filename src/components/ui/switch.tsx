import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Pigeon's `Switch.svelte`, ported.
 *
 * A switch, not a toggle BUTTON. The distinction matters because the two read
 * differently: a button that says "Enabled" is asking you to guess whether the
 * word is the current state or the thing that will happen when you press it. A
 * switch has no such ambiguity - the knob's position IS the state, and it never
 * has to be read.
 *
 * `@radix-ui/react-switch` is deliberately NOT a dependency: the whole control
 * is a `<button role="switch">`, which the platform already makes keyboard
 * operable (Space AND Enter fire `click` on a button, so there is no key
 * handler here to get wrong) and already makes inert when `disabled`.
 *
 * Geometry is pigeon's verbatim - 38x22 track, 16px knob inset 3px, translating
 * by exactly its own width. The knob is DARKER than the track it sits on (crust
 * on surface2, base on primary), which is what keeps it legible on both the off
 * and the on state without a border.
 */
export interface SwitchProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    "onChange" | "type" | "role" | "aria-checked" | "value"
  > {
  checked: boolean
  /** Fired with the state the switch is moving TO, so callers never invert. */
  onCheckedChange?: (checked: boolean) => void
  /**
   * Inline text after the track. A `<label for>` cannot name a `<button>` (a
   * button is not a labelable element), so anything passed here is rendered as
   * a span this component points `aria-labelledby` at. When the label lives
   * elsewhere - a settings row's label column, say - pass `aria-labelledby`
   * with that element's id instead.
   */
  children?: React.ReactNode
}

const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  (
    {
      checked,
      onCheckedChange,
      disabled = false,
      className,
      children,
      onClick,
      "aria-labelledby": ariaLabelledBy,
      ...props
    },
    ref
  ) => {
    const inlineLabelId = React.useId()

    // Both, when both exist: an external label column names the setting and the
    // inline text says what the current position MEANS.
    const labelledBy =
      [ariaLabelledBy, children ? inlineLabelId : null].filter(Boolean).join(" ") || undefined

    return (
      // The wrapper, not the button, carries the disabled dimming, so the inline
      // label fades with the control it belongs to rather than staying bright
      // above a greyed-out track.
      <span
        className={cn(
          "inline-flex items-center gap-sp-3",
          disabled && "cursor-not-allowed opacity-[0.55]"
        )}
      >
        <button
          ref={ref}
          type="button"
          role="switch"
          aria-checked={checked}
          aria-labelledby={labelledBy}
          disabled={disabled}
          onClick={(event) => {
            onClick?.(event)
            // A caller that calls preventDefault gets to veto the flip, which is
            // the only way to express "ask first" without owning the state.
            if (!event.defaultPrevented) onCheckedChange?.(!checked)
          }}
          className={cn(
            "relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-pill border border-transparent transition-colors duration-token focus-token disabled:pointer-events-none",
            checked ? "bg-primary" : "bg-surface2",
            className
          )}
          {...props}
        >
          <span
            className={cn(
              // The one shadow in the system that is not decorative: it is what
              // separates the knob from a track of nearly the same value.
              "pointer-events-none absolute left-[3px] h-4 w-4 rounded-pill shadow-[0_1px_2px_rgba(0,0,0,0.4)] transition-transform duration-token",
              checked ? "translate-x-4 bg-base" : "translate-x-0 bg-crust"
            )}
          />
        </button>
        {children && (
          <span id={inlineLabelId} className="text-fs-sm text-subtext0">
            {children}
          </span>
        )}
      </span>
    )
  }
)
Switch.displayName = "Switch"

export { Switch }
