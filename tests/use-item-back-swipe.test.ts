import assert from "node:assert/strict";
import test from "node:test";
import { getBackSwipeDirection, shouldCompleteBackSwipe } from "../client/use-item-back-swipe.js";

test("locks only rightward or downward intent", () => {
  assert.equal(getBackSwipeDirection(5, 3), null);
  assert.equal(getBackSwipeDirection(12, 3), "right");
  assert.equal(getBackSwipeDirection(3, 12), "down");
  assert.equal(getBackSwipeDirection(-12, 1), "reject");
  assert.equal(getBackSwipeDirection(1, -12), "reject");
  assert.equal(getBackSwipeDirection(12, 12), "reject");
});

test("accepts short fast flicks and longer slow pulls in the locked direction", () => {
  assert.equal(shouldCompleteBackSwipe("right", 36, 5, 60), true);
  assert.equal(shouldCompleteBackSwipe("down", 4, 36, 60), true);
  assert.equal(shouldCompleteBackSwipe("right", 36, 5, 300), false);
  assert.equal(shouldCompleteBackSwipe("down", 5, 75, 900), true);
  assert.equal(shouldCompleteBackSwipe("right", 75, 5, 900), true);
  assert.equal(shouldCompleteBackSwipe("down", 65, 75, 100), false);
  assert.equal(shouldCompleteBackSwipe("right", -80, 0, 80), false);
  assert.equal(shouldCompleteBackSwipe("down", 0, 20, 10), false);
});
