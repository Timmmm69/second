import { useCallback, type RefCallback } from "react";

const intentDistance = 7;
const directionRatio = 1.25;
const edgeWidth = 40;
const controls = "button:not(.gallery-cover,.cover-open), a, input, select, textarea, label, [contenteditable], [role='button'], .photo-thumbs, [role='dialog']";

export type BackSwipeDirection = "right" | "down";

/** Lock only clear directional intent. Ambiguous movement belongs to scrolling. */
export function getBackSwipeDirection(dx: number, dy: number): BackSwipeDirection | "reject" | null {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < intentDistance) return null;
  if (dx > Math.abs(dy) * directionRatio) return "right";
  if (dy > Math.abs(dx) * directionRatio) return "down";
  return "reject";
}

export function shouldCompleteBackSwipe(direction: BackSwipeDirection, dx: number, dy: number, elapsed: number): boolean {
  const distance = direction === "right" ? dx : dy;
  const cross = direction === "right" ? Math.abs(dy) : Math.abs(dx);
  if (distance <= cross * directionRatio) return false;
  // A short flick can finish early; a slower drag needs more distance.
  return distance >= 72 || (distance >= 32 && elapsed >= 12 && distance / elapsed >= 0.45);
}

function isAtScrollTop(target: Element): boolean {
  if (window.scrollY > 1 || (document.scrollingElement?.scrollTop ?? 0) > 1) return false;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollTop > 1) return false;
  }
  return true;
}

/** Back from an item by swiping right or pulling down from the top. */
export function useItemBackSwipe(enabled: boolean, onBack: () => void): RefCallback<HTMLElement> {
  return useCallback((element: HTMLElement | null) => {
    if (!enabled || !element) return;
    let start: { id: number; x: number; y: number; time: number; atTop: boolean; cover: boolean; atEdge: boolean; direction: BackSwipeDirection | null } | null = null;
    let leaving = false;
    let suppressClickUntil = 0;
    const available = () => !leaving && !document.querySelector(".sheet-backdrop") &&
      !document.body.classList.contains("keyboard-open") &&
      (window.visualViewport?.scale ?? 1) <= 1;

    const begin = (event: TouchEvent) => {
      start = null;
      if (event.touches.length !== 1) {
        suppressClickUntil = Date.now() + 800;
        return;
      }
      suppressClickUntil = 0;
      if (!available() || !(event.target instanceof Element) || event.target.closest(controls) ||
        element.querySelector('[aria-expanded="true"][aria-haspopup="listbox"], .photo-upload-progress')) return;
      const point = event.touches[0];
      const edge = window.visualViewport?.offsetLeft ?? 0;
      start = {
        id: point.identifier, x: point.clientX, y: point.clientY, time: event.timeStamp,
        atTop: isAtScrollTop(event.target), cover: !!event.target.closest(".gallery-cover[data-has-previous]"),
        atEdge: point.clientX >= edge && point.clientX <= edge + edgeWidth, direction: null,
      };
    };

    const move = (event: TouchEvent) => {
      if (!start) return;
      const point = event.touches[0];
      if (!available() || event.touches.length !== 1 || point.identifier !== start.id || event.defaultPrevented) {
        if (start.direction) suppressClickUntil = Date.now() + 800;
        start = null;
        return;
      }
      const dx = point.clientX - start.x;
      const dy = point.clientY - start.y;
      if (!start.direction) {
        const direction = getBackSwipeDirection(dx, dy);
        if (!direction) return;
        // Away from the edge, leave a previous photo reachable when one exists.
        if (direction === "reject" || (direction === "down" && !start.atTop) ||
          (direction === "right" && start.cover && !start.atEdge)) {
          start = null;
          return;
        }
        if (!event.cancelable) return;
        start.direction = direction;
      } else if (!event.cancelable) {
        suppressClickUntil = Date.now() + 800;
        start = null;
        return;
      }
      event.preventDefault();
      suppressClickUntil = Date.now() + 800;
    };

    const end = (event: TouchEvent) => {
      const gesture = start;
      start = null;
      if (!gesture?.direction || event.touches.length || !available()) return;
      const point = Array.from(event.changedTouches).find((touch) => touch.identifier === gesture.id);
      if (!point) return;
      suppressClickUntil = Date.now() + 800;
      if (!shouldCompleteBackSwipe(gesture.direction, point.clientX - gesture.x, point.clientY - gesture.y,
        event.timeStamp - gesture.time)) return;
      leaving = true;
      onBack();
    };

    const cancel = () => {
      if (start?.direction) suppressClickUntil = Date.now() + 800;
      start = null;
    };
    const click = (event: MouseEvent) => {
      if (event.detail === 0 || Date.now() >= suppressClickUntil) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClickUntil = 0;
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") suppressClickUntil = 0;
    };

    element.addEventListener("touchstart", begin, { capture: true, passive: true });
    element.addEventListener("touchmove", move, { capture: true, passive: false });
    element.addEventListener("touchend", end, { capture: true, passive: true });
    element.addEventListener("touchcancel", cancel, { capture: true, passive: true });
    element.addEventListener("click", click, true);
    element.addEventListener("pointerdown", pointerDown, { passive: true });
    return () => {
      element.removeEventListener("touchstart", begin, true);
      element.removeEventListener("touchmove", move, true);
      element.removeEventListener("touchend", end, true);
      element.removeEventListener("touchcancel", cancel, true);
      element.removeEventListener("click", click, true);
      element.removeEventListener("pointerdown", pointerDown);
    };
  }, [enabled, onBack]);
}
