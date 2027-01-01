import * as React from "react";
import { createPressArming } from "./press-arming.ts";

/**
 * The key/click handlers of a button whose press commits something (the money path): a key already down when its dialog
 * opened (a held Enter or Space on the menu item or the bar button) cannot press it. Spread `props(onPress)` on the button.
 * The logic is `createPressArming` (pure, tested); this only keeps one per mounted button.
 */
export function usePressArming() {
  const arming = React.useRef<ReturnType<typeof createPressArming> | null>(null);
  arming.current ??= createPressArming();
  const a = arming.current;
  return (onPress: () => void) => ({
    onKeyDown: (e: React.KeyboardEvent) => a.keydown(e.repeat),
    onKeyUp: () => a.keyup(),
    onClick: (e: React.MouseEvent) => {
      if (a.click(e.detail > 0)) onPress();
    },
  });
}
