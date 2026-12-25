type LockableOrientation = {lock?: (orientation: 'landscape') => Promise<void>; unlock?: () => void};

export function createAnimeLandscapeLock() {
  let fullscreen = false;
  let revision = 0;
  let held: LockableOrientation | undefined;
  const unlock = (orientation?: LockableOrientation) => {
    try { orientation?.unlock?.(); } catch { /* The document may already be hidden. */ }
  };
  return {
    enter() {
      fullscreen = true;
      const touch = navigator.maxTouchPoints > 0 || window.matchMedia?.('(pointer: coarse)').matches;
      const orientation = window.screen?.orientation as LockableOrientation | undefined;
      if (!touch || held || typeof orientation?.lock !== 'function') return;
      held = orientation;
      const request = ++revision;
      try {
        void Promise.resolve(orientation.lock('landscape')).then(() => {
          // Leaving the player while the browser is still processing lock()
          // must not leave the rest of the site locked in landscape.
          if (!fullscreen && revision !== request) unlock(orientation);
        }).catch(() => {
          if (revision === request) held = undefined;
        });
      } catch {
        if (revision === request) held = undefined;
      }
    },
    exit() {
      fullscreen = false;
      revision++;
      const orientation = held;
      held = undefined;
      unlock(orientation);
    },
  };
}
