import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { clampMenuPosition, ensureFocusable } from '@/lib/pigeon/context-menu';

/**
 * A right-click menu positioned at the cursor.
 *
 * Radix's DropdownMenu is anchored to a trigger element, which a row-level
 * context menu is not - so this one is a portal placed at the click point and
 * clamped by the ported `clampMenuPosition` (flip first, pin to the edge only if
 * flipping still overflows). Keeping the placement in the pure module is what
 * makes the four corner cases testable at all.
 */
export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ElementType;
  disabled?: boolean;
  /** Tooltip explaining why, shown on a disabled row. */
  disabledWhy?: string;
  danger?: boolean;
  /** Draw a divider above this item. */
  separator?: boolean;
  onSelect?: () => void;
}

export interface ContextMenuAnchor {
  x: number;
  y: number;
  /** Focus returns here when the menu closes (a11y). */
  returnFocusTo?: HTMLElement | null;
}

interface ContextMenuProps {
  anchor: ContextMenuAnchor;
  items: ContextMenuItem[];
  onClose: () => void;
}

const MENU_WIDTH = 220;

export function ContextMenu({ anchor, items, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Rendered off-view for one frame so the real height can be measured; a guessed
  // height would clamp against the wrong rect near the bottom of the window.
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const selectable = items.filter((item) => !item.disabled);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setPos(
      clampMenuPosition({
        x: anchor.x,
        y: anchor.y,
        width: el.offsetWidth || MENU_WIDTH,
        height: el.offsetHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      })
    );
  }, [anchor.x, anchor.y, items.length]);

  const close = useCallback(() => {
    const target = ensureFocusable(anchor.returnFocusTo);
    onClose();
    target?.focus();
  }, [anchor.returnFocusTo, onClose]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((current) => {
          if (selectable.length === 0) return -1;
          const step = event.key === 'ArrowDown' ? 1 : -1;
          return (current + step + selectable.length) % selectable.length;
        });
      }
      if (event.key === 'Enter' && activeIndex >= 0) {
        event.preventDefault();
        const item = selectable[activeIndex];
        close();
        item?.onSelect?.();
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [close, activeIndex, selectable]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      className={cn(
        // Pigeon's `.ctx-menu`: mantle plane, surface1 hairline, 9px radius,
        // 5px of padding so the items float rather than butt the edge.
        'fixed z-[91] min-w-[172px] rounded-[9px] border border-surface1 bg-mantle p-[5px] text-popover-foreground shadow-[0_12px_38px_rgba(0,0,0,0.44)]',
        pos ? '' : 'invisible'
      )}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, maxWidth: 320 }}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const index = selectable.indexOf(item);
        return (
          <div key={item.id}>
            {item.separator && <div className="mx-1.5 my-1 h-px bg-surface1" />}
            <button
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.disabled ? item.disabledWhy : undefined}
              onClick={() => {
                close();
                item.onSelect?.();
              }}
              onMouseEnter={() => setActiveIndex(index)}
              className={cn(
                // `.ctx-item`: 6px/10px, 6px radius, subtext ink that lifts to
                // the full text colour on hover. A danger item keeps its hue
                // and gets a tinted fill instead of the neutral one.
                'w-full flex items-center gap-sp-2 rounded-sm px-[10px] py-1.5 text-left text-fs-sm transition-colors duration-token',
                item.disabled && 'pointer-events-none text-overlay0 opacity-60',
                item.danger ? 'text-destructive' : 'text-subtext0',
                !item.disabled &&
                  (item.danger
                    ? 'hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_16%,transparent)]'
                    : 'hover:bg-surface0 hover:text-foreground'),
                !item.disabled &&
                  index === activeIndex &&
                  (item.danger
                    ? 'bg-[color-mix(in_srgb,hsl(var(--destructive))_16%,transparent)]'
                    : 'bg-surface0 text-foreground')
              )}
            >
              {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />}
              <span className="truncate">{item.label}</span>
            </button>
          </div>
        );
      })}
    </div>,
    document.body
  );
}

/** Open/close state for one context menu, plus the handler a row wires up. */
export function useContextMenu<T>() {
  const [state, setState] = useState<{ anchor: ContextMenuAnchor; target: T } | null>(null);

  const open = useCallback((event: React.MouseEvent | React.KeyboardEvent, target: T) => {
    event.preventDefault();
    event.stopPropagation();

    const element = event.currentTarget as HTMLElement;
    // A keyboard-opened menu has no cursor position, so it hangs off the row.
    const rect = element.getBoundingClientRect();
    const mouse = event as React.MouseEvent;
    const x = typeof mouse.clientX === 'number' && mouse.clientX > 0 ? mouse.clientX : rect.left;
    const y = typeof mouse.clientY === 'number' && mouse.clientY > 0 ? mouse.clientY : rect.bottom;

    setState({ anchor: { x, y, returnFocusTo: element }, target });
  }, []);

  const close = useCallback(() => setState(null), []);

  return { menu: state, open, close };
}
