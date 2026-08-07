/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        // Semantic status hues (see the --success/--warning/--info tokens in
        // index.css). These exist so components stop hard-coding palette
        // classes like `bg-emerald-500`, which no theme can retune.
        success: {
          DEFAULT: "hsl(var(--success))",
          foreground: "hsl(var(--success-foreground))",
        },
        warning: {
          DEFAULT: "hsl(var(--warning))",
          foreground: "hsl(var(--warning-foreground))",
        },
        info: {
          DEFAULT: "hsl(var(--info))",
          foreground: "hsl(var(--info-foreground))",
        },
        // ------------------------------------------------------------------
        // The three surface planes (pigeon's crust / mantle / base). Depth in
        // this UI comes from these, not from shadows: chrome sits on `crust`,
        // panels on `mantle`, and the content plane itself is `base` - the
        // LIGHTEST of the three, so content reads as floating on a chassis.
        // ------------------------------------------------------------------
        crust: "hsl(var(--crust))",
        mantle: "hsl(var(--mantle))",
        base: "hsl(var(--base))",
        // Alias kept because half the shell already says `bg-chassis`.
        chassis: "hsl(var(--chassis))",
        // The control ladder: fill / resting border / hover border.
        surface0: "hsl(var(--surface0))",
        surface1: "hsl(var(--surface1))",
        surface2: "hsl(var(--surface2))",
        // The text ladder, between `foreground` and `muted-foreground`.
        subtext0: "hsl(var(--subtext0))",
        subtext1: "hsl(var(--subtext1))",
        overlay0: "hsl(var(--overlay0))",
        overlay1: "hsl(var(--overlay1))",
        // ZFS status colors
        zfs: {
          online: "hsl(142, 76%, 36%)",
          degraded: "hsl(45, 93%, 47%)",
          faulted: "hsl(0, 84%, 60%)",
          offline: "hsl(0, 0%, 45%)",
        },
      },
      // Radii come from the token layer rather than from `--radius` arithmetic,
      // so the scale is readable and tunable in one place. `lg` is unchanged at
      // 12px; `md`/`sm` tighten by 2px each, which is the density pass.
      borderRadius: {
        lg: "var(--radius-lg)",
        md: "var(--radius-md)",
        sm: "var(--radius-sm)",
        pill: "var(--radius-pill)",
      },
      // The --sp-* scale as named utilities (p-sp-2, gap-sp-3, ...), alongside
      // Tailwind's numeric scale rather than replacing it.
      spacing: {
        "sp-1": "var(--sp-1)",
        "sp-2": "var(--sp-2)",
        "sp-3": "var(--sp-3)",
        "sp-4": "var(--sp-4)",
        "sp-5": "var(--sp-5)",
        header: "var(--app-header-h)",
        "traffic-lights": "var(--traffic-lights-w)",
      },
      fontSize: {
        "fs-xs": "var(--fs-xs)",
        "fs-sm": "var(--fs-sm)",
        "fs-base": "var(--fs-base)",
        "fs-md": "var(--fs-md)",
      },
      transitionDuration: {
        token: "var(--dur)",
      },
      boxShadow: {
        focus: "var(--focus-ring)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        // Pigeon's motion curves. The @keyframes themselves live in index.css
        // (they are also used by hand-written CSS there), so these entries only
        // bind a name to a duration/easing.
        "toast-in": "toast-in 0.5s cubic-bezier(0.2,1.1,0.3,1) both",
        "toast-breathe": "toast-breathe 3.2s 1s ease-in-out infinite",
        "strip-drop": "strip-drop 0.4s cubic-bezier(0.2,0.9,0.25,1.1) both",
        "drawer-slide": "drawer-slide 0.22s cubic-bezier(0.2,0.7,0.3,1)",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
}
