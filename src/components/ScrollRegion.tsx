import React from 'react';

export interface ScrollRegionProps {
  /** Opis zawartości przewijalnego obszaru po polsku (aria-label). */
  label: string;
  /** Klasy Tailwind stylowania kontenera (w tym klasy overflow-*). */
  className?: string;
  /** Zawartość obszaru przewijanego. */
  children: React.ReactNode;
  /** Opcjonalny styl inline (np. wyliczone maxHeight / minWidth). */
  style?: React.CSSProperties;
  /** Opcjonalny identyfikator testowy (data-testid). */
  'data-testid'?: string;
  /** Opcjonalna obsługa klawiatury na kontenerze przewijania. */
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
}

const FOCUS_RING_CLASSES =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-600 dark:focus-visible:ring-sky-400';

/**
 * Dostępny z klawiatury przewijalny kontener zgodny z regułą WCAG / axe `scrollable-region-focusable`.
 */
export const ScrollRegion = React.forwardRef<HTMLDivElement, ScrollRegionProps>(
  ({ label, className = '', children, style, 'data-testid': testId, onKeyDown }, ref) => {
    const mergedClassName = className
      ? `${className} ${FOCUS_RING_CLASSES}`
      : FOCUS_RING_CLASSES;

    return (
      <div
        ref={ref}
        tabIndex={0}
        role="region"
        aria-label={label}
        className={mergedClassName}
        style={style}
        data-testid={testId}
        onKeyDown={onKeyDown}
      >
        {children}
      </div>
    );
  }
);

ScrollRegion.displayName = 'ScrollRegion';

export default ScrollRegion;
