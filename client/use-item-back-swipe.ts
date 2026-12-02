import { useCallback, type RefCallback } from "react";

const edgeWidth = 40;
const intentDistance = 10;
const commitDistance = 80;
const maxVerticalTravel = 40;
const horizontalRatio = 1.5;
const controls = "button:not(.gallery-cover), a, input, select, textarea, label, [contenteditable], [role='button'], .photo-thumbs, [role='dialog']";

/** Deliberate left-edge back from an item, without taking ordinary photo swipes. */
export function useItemBackSwipe(enabled: boolean, onBack: () => void): RefCallback<HTMLElement> {
  return useCallback((element: HTMLElement | null) => {
    if (!enabled || !element) return;
    let start: { id: number; x: number; y: number; claimed: boolean } | null = null;
    let leaving = false;
    const available = () => !leaving && !window.__veshiCloseSheet &&
      !document.body.classList.contains("keyboard-open") &&
      (window.visualViewport?.scale ?? 1) <= 1;

    const begin = (event: TouchEvent) => {
      start = null;
      if (!available() || event.touches.length !== 1 ||
        !(event.target instanceof Element) || event.target.closest(controls)) return;
      const point = event.touches[0];
      const edge = window.visualViewport?.offsetLeft ?? 0;
      if (point.clientX < edge || point.clientX > edge + edgeWidth) return;
      start = { id: point.identifier, x: point.clientX, y: point.clientY, claimed: false };
    };

    const move = (event: TouchEvent) => {
      if (!start) return;
      const point = event.touches[0];
      if (!available() || event.touches.length !== 1 || point.identifier !== start.id || event.defaultPrevented) {
        start = null;
        return;
      }
      const dx = point.clientX - start.x;
      const dy = Math.abs(point.clientY - start.y);
      if (!start.claimed) {
        if (Math.max(Math.abs(dx), dy) < intentDistance) return;
        if (dx <= dy * horizontalRatio) {
          start = null;
          return;
        }
        // Chromium can deliver the start of a new swipe as non-cancelable while
        // the previous scroll is still coasting. Wait until it hands control back.
        if (!event.cancelable) return;
        start.claimed = true;
      } else if (!event.cancelable) {
        // If the browser takes over an already claimed gesture, don't navigate.
        start = null;
        return;
      }
      // Once claimed, the cover must not interpret this same gesture as a photo swipe.
      event.preventDefault();
      if (dy > maxVerticalTravel || dx < 0) start = null;
    };

    const end = (event: TouchEvent) => {
      const gesture = start;
      start = null;
      if (!gesture?.claimed || event.touches.length || !available()) return;
      const point = Array.from(event.changedTouches).find((touch) => touch.identifier === gesture.id);
      if (!point) return;
      const dx = point.clientX - gesture.x;
      const dy = Math.abs(point.clientY - gesture.y);
      if (dx < commitDistance || dy > maxVerticalTravel || dx <= dy * horizontalRatio) return;
      leaving = true;
      onBack();
    };
    const cancel = () => { start = null; };

    element.addEventListener("touchstart", begin, { capture: true, passive: true });
    element.addEventListener("touchmove", move, { capture: true, passive: false });
    element.addEventListener("touchend", end, { capture: true, passive: true });
    element.addEventListener("touchcancel", cancel, { capture: true, passive: true });
    return () => {
      element.removeEventListener("touchstart", begin, true);
      element.removeEventListener("touchmove", move, true);
      element.removeEventListener("touchend", end, true);
      element.removeEventListener("touchcancel", cancel, true);
    };
  }, [enabled, onBack]);
}
