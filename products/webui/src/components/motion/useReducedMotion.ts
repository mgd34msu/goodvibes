import { useEffect, useState } from 'react';
import {
  REDUCED_MOTION_QUERY,
  reduceMotionFor,
  systemPrefersReducedMotion,
  useWebUiPreferences,
} from '../../lib/ui-preferences';

/**
 * True when motion should be held still: follows the operating system's
 * `prefers-reduced-motion: reduce` preference until the person explicitly
 * toggles "Reduce motion" in Settings > General (this browser).
 */
export function useReducedMotion(): boolean {
  const [preferences] = useWebUiPreferences();
  const [systemReduced, setSystemReduced] = useState<boolean>(() => systemPrefersReducedMotion());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setSystemReduced(media.matches);
    update();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', update);
      return () => media.removeEventListener('change', update);
    }
    return undefined;
  }, []);

  return reduceMotionFor(preferences, systemReduced);
}
