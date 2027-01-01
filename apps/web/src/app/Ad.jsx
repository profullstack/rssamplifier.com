'use client';

import { useEffect, useRef } from 'react';

import { adFree } from '../lib/adGate.js';
import { AD_SLOT } from '../lib/ads.js';

/**
 * One fixed-format ad position, for everybody but a paying account.
 *
 * Rendered without its slot id, which makes ad.js's own DOMContentLoaded pass
 * skip it. The id is attached here once the reader is known to be a visitor or
 * a free account (lib/adGate.js), and the scan that follows fills it, exactly
 * once, since fill() latches on data-cp-filled. Same approach as <AdBanner>.
 *
 * No label here on purpose: ad.js prepends its own "Advertisement" caption to
 * every banner, and the text link ships with a "Sponsored" mark inside the
 * frame. Adding one would disclose the same unit twice.
 *
 * @param {{ format: string, inFeed?: boolean, className?: string }} props
 */
export default function Ad({ format, inFeed = false, className = '' }) {
  const ref = useRef(null);

  useEffect(() => {
    let timer;
    let gone = false;
    adFree().then((free) => {
      const el = ref.current;
      if (free || gone || !el) return;
      el.dataset.slot = AD_SLOT;
      // ad.js loads afterInteractive, so it may not be here yet. Bounded: an ad
      // blocker may keep it from ever arriving.
      let tries = 0;
      const scan = () => {
        if (window.crawlproofAds) window.crawlproofAds.scan();
        else if ((tries += 1) <= 20) timer = setTimeout(scan, 150);
      };
      scan();
    });
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, []);

  return (
    <div
      ref={ref}
      data-cp-ad=""
      data-format={format}
      className={`ad ad-${format}${inFeed ? ' ad-infeed' : ''}${className ? ` ${className}` : ''}`}
    />
  );
}
