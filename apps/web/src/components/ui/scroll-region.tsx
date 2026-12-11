import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Horizontally scrolling container for wide tables (WCAG 2.1.1 / axe
 * `scrollable-region-focusable`): keyboard users can focus it and scroll with the arrow
 * keys, and it is announced as a named region. `relative` keeps absolutely positioned
 * descendants (e.g. `sr-only` captions) clipped inside it (SHELL-MOBILE-OVERFLOW-001).
 */
export function ScrollRegion({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      // Focus indication: the global :focus-visible treatment (globals.css).
      className={cn("relative overflow-x-auto", className)}
    >
      {children}
    </div>
  );
}
