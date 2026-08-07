import * as React from "react"

import { cn } from "@/lib/utils"

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        // `.input` is pigeon's global text-field class (index.css). The
        // element wears it directly rather than having its rules retyped as
        // utilities, so a `<Input />` and a hand-rolled `<input class="input">`
        // cannot drift apart - which was the whole point of the class existing.
        className={cn(
          "input flex h-9 py-0 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
