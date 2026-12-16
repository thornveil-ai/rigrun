import * as React from 'react';
import { cn } from '@/lib/cn';

/**
 * SC-7 Classification Banner — Fixed-position, non-dismissible
 * classification marking strip. Displayed at top and/or bottom of viewport.
 */
export type ClassificationLevel = 'UNCLASSIFIED' | 'CUI' | 'CLASSIFIED';

export interface ClassificationBannerProps {
  /** Classification level determines color and label */
  level: ClassificationLevel;
  /** Position: top, bottom, or both */
  position?: 'top' | 'bottom' | 'both';
  /** Additional text after the classification label */
  caveat?: string;
  className?: string;
}

const LEVEL_CONFIG: Record<
  ClassificationLevel,
  { label: string; cssVar: string; textColor: string }
> = {
  UNCLASSIFIED: {
    label: 'UNCLASSIFIED',
    cssVar: '--banner-unclassified',
    textColor: 'white',
  },
  CUI: {
    label: 'CUI',
    cssVar: '--banner-cui',
    textColor: 'black',
  },
  CLASSIFIED: {
    label: 'CLASSIFIED',
    cssVar: '--banner-classified',
    textColor: 'white',
  },
};

function BannerStrip({
  level,
  caveat,
  position,
  className,
}: {
  level: ClassificationLevel;
  caveat?: string;
  position: 'top' | 'bottom';
  className?: string;
}) {
  const config = LEVEL_CONFIG[level];
  const displayText = caveat ? `${config.label} // ${caveat}` : config.label;

  return (
    <div
      role="banner"
      aria-label={`Classification: ${displayText}`}
      className={cn(
        'fixed left-0 right-0 z-[9998] flex h-8 items-center justify-center font-mono text-xs font-bold uppercase tracking-widest select-none',
        position === 'top' ? 'top-0' : 'bottom-0',
        className,
      )}
      style={{
        backgroundColor: `hsl(var(${config.cssVar}))`,
        color: config.textColor,
      }}
    >
      {displayText}
    </div>
  );
}

export function ClassificationBanner({
  level,
  position = 'both',
  caveat,
  className,
}: ClassificationBannerProps) {
  if (position === 'both') {
    return (
      <>
        <BannerStrip level={level} caveat={caveat} position="top" className={className} />
        <BannerStrip level={level} caveat={caveat} position="bottom" className={className} />
      </>
    );
  }

  return (
    <BannerStrip level={level} caveat={caveat} position={position} className={className} />
  );
}
