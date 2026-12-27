import { describe, expect, it } from "vitest";
import {
  createSession,
  estimateMaxComparisons,
  SorterSession,
} from "./index.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffled<T>(values: readonly T[], seed: number): T[] {
  const copy = values.slice();
  const rng = makeRng(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function sortWithGroundTruth(
  session: SorterSession,
  groundTruth: readonly string[],
): number {
  const rankMap = new Map(groundTruth.map((id, idx) => [id, idx]));
  let count = 0;
  while (true) {
    const pair = session.nextPair();
    if (!pair) break;
    const rankA = rankMap.get(pair.a)!;
    const rankB = rankMap.get(pair.b)!;
    session.recordComparison(pair.a, pair.b, rankA < rankB ? "a" : "b");
    count++;
  }
  return count;
}

describe("estimateMaxComparisons", () => {
  it("matches exact binary insertion worst-case counts", () => {
    expect(estimateMaxComparisons(-5)).toBe(0);
    expect(estimateMaxComparisons(0)).toBe(0);
    expect(estimateMaxComparisons(1)).toBe(0);
    expect(estimateMaxComparisons(2)).toBe(1);
    expect(estimateMaxComparisons(3)).toBe(3);
    expect(estimateMaxComparisons(30)).toBe(119);
    expect(estimateMaxComparisons(50)).toBe(237);
    expect(estimateMaxComparisons(100)).toBe(573);
  });
});

describe("sorting correctness", () => {
  it.each([0, 1, 2, 10, 30, 50])(
    "sorts %i items accurately within estimated comparison bound",
    (size) => {
      const groundTruth = Array.from({ length: size }, (_, i) => `item-${i}`);
      const input = shuffled(groundTruth, size * 17 + 3);
      const session = createSession({ items: input });

      const comparisons = sortWithGroundTruth(session, groundTruth);
      const progress = session.getProgress();

      expect(progress.isComplete).toBe(true);
      expect(progress.placed).toBe(size);
      expect(progress.total).toBe(size);
      expect(progress.comparisons).toBe(comparisons);
      expect(progress.estimatedTotal).toBe(estimateMaxComparisons(size));
      expect(progress.estimatedRemaining).toBe(0);
      expect(comparisons).toBeLessThanOrEqual(estimateMaxComparisons(size));

      expect(session.getPlacedItems()).toEqual(groundTruth);
      expect(session.getUnplacedItems()).toEqual([]);
      expect(session.getRanking()).toEqual(
        groundTruth.map((id, i) => ({ id, rank: i + 1, placed: true })),
      );
      expect(session.getConflicts()).toEqual([]);
      expect(session.nextPair()).toBeNull();
    },
  );

  it("deduplicates items and applies initialOrder priority", () => {
    const session = createSession({
      items: ["d", "a", "b", "c", "a", "d"],
      initialOrder: ["missing", "c", "c", "a"],
    });
    expect(session.getActiveItems()).toEqual(["c", "a", "d", "b"]);
  });

  it("sorts top 10 prioritized items within ~25 comparisons", () => {
    const top10 = Array.from({ length: 10 }, (_, i) => `top-${i}`);
    const rest = Array.from({ length: 40 }, (_, i) => `rest-${i}`);
    const groundTruth = [...top10, ...rest];
    const items = shuffled(groundTruth, 42);
    const session = createSession({
      items,
      initialOrder: shuffled(top10, 99),
    });

    const rankMap = new Map(groundTruth.map((id, idx) => [id, idx]));
    while (session.getPlacedItems().length < 10) {
      const pair = session.nextPair()!;
      const outcome = rankMap.get(pair.a)! < rankMap.get(pair.b)! ? "a" : "b";
      session.recordComparison(pair.a, pair.b, outcome);
    }

    expect(session.getProgress().comparisons).toBeLessThanOrEqual(25);
    expect(session.getPlacedItems()).toEqual(top10);
  });

  it("accepts either orientation of the current pair and rejects invalid pairs", () => {
    const session = createSession({ items: ["a", "b", "c"] });
    const pair = session.nextPair()!;
    // Pass reversed orientation
    session.recordComparison(pair.b, pair.a, "a");
    const placedAfterFirst = session.getPlacedItems();
    expect(placedAfterFirst).toEqual([pair.b, pair.a]);

    expect(() => session.recordComparison("a", "a", "a")).toThrow();
    expect(() => session.recordComparison("a", "unknown", "a")).toThrow();
  });

  it("tracks progress remaining accurately during sorting", () => {
    const session = createSession({ items: ["a", "b", "c", "d", "e"] });
    let prevRemaining = session.getProgress().estimatedRemaining;
    expect(prevRemaining).toBe(estimateMaxComparisons(5));

    while (true) {
      const pair = session.nextPair();
      if (!pair) break;
      session.recordComparison(pair.a, pair.b, "a");
      const progress = session.getProgress();
      expect(progress.estimatedRemaining).toBeLessThanOrEqual(prevRemaining);
      prevRemaining = progress.estimatedRemaining;
    }
    expect(prevRemaining).toBe(0);
  });
});

describe("ties and skips", () => {
  it("breaks ties and skips deterministically using priority order", () => {
    const items = ["p0", "p1", "p2", "p3", "p4"];
    const tieSession = createSession({ items });
    while (true) {
      const pair = tieSession.nextPair();
      if (!pair) break;
      tieSession.recordComparison(pair.a, pair.b, "tie");
    }
    expect(tieSession.getPlacedItems()).toEqual(items);
    expect(tieSession.getConflicts()).toEqual([]);

    const skipSession = createSession({ items });
    while (true) {
      const pair = skipSession.nextPair();
      if (!pair) break;
      skipSession.recordComparison(pair.a, pair.b, "skip");
    }
    expect(skipSession.getPlacedItems()).toEqual(items);
    expect(skipSession.getConflicts()).toEqual([]);
  });
});

describe("undo", () => {
  it("undoes comparisons, skips, excludes, and includes to exact prior state", () => {
    const session = createSession({ items: ["a", "b", "c", "d"] });
    expect(session.canUndo()).toBe(false);
    expect(session.undo()).toBe(false);

    const states: Array<{
      pair: ReturnType<SorterSession["nextPair"]>;
      ranking: ReturnType<SorterSession["getRanking"]>;
      excluded: string[];
      progress: ReturnType<SorterSession["getProgress"]>;
    }> = [];

    const capture = () => ({
      pair: session.nextPair(),
      ranking: session.getRanking(),
      excluded: session.getExcludedItems(),
      progress: session.getProgress(),
    });

    // Step 1: comparison
    states.push(capture());
    const p1 = session.nextPair()!;
    session.recordComparison(p1.a, p1.b, "a");

    // Step 2: skip
    states.push(capture());
    const p2 = session.nextPair()!;
    session.recordComparison(p2.a, p2.b, "skip");

    // Step 3: exclude placed item
    states.push(capture());
    session.excludeItem("a");

    // Step 4: include item back
    states.push(capture());
    session.includeItem("a");

    expect(session.canUndo()).toBe(true);

    for (let i = states.length - 1; i >= 0; i--) {
      expect(session.undo()).toBe(true);
      expect(capture()).toEqual(states[i]);
    }

    expect(session.canUndo()).toBe(false);
    expect(session.undo()).toBe(false);
  });
});

describe("excludeItem, includeItem, and addItems", () => {
  it("excludes placed, current, and unplaced items cleanly", () => {
    const session = createSession({ items: ["a", "b", "c", "d", "e"] });
    // Compare b vs a -> put a before b
    const p1 = session.nextPair()!;
    session.recordComparison(p1.a, p1.b, p1.a === "a" ? "a" : "b");
    expect(session.getPlacedItems()).toEqual(["a", "b"]);

    // Currently comparing c (unplaced index 2)
    expect(session.nextPair()).not.toBeNull();
    // Exclude unplaced item "e"
    session.excludeItem("e");
    expect(session.getExcludedItems()).toEqual(["e"]);
    expect(session.getActiveItems()).toEqual(["a", "b", "c", "d"]);

    // Exclude current item "c"
    session.excludeItem("c");
    expect(session.getExcludedItems()).toEqual(["c", "e"]);
    expect(session.getUnplacedItems()).toEqual(["d"]);

    // Exclude placed item "a"
    session.excludeItem("a");
    expect(session.getPlacedItems()).toEqual(["b"]);
    expect(session.getActiveItems()).toEqual(["b", "d"]);

    // Finish sorting remaining items
    sortWithGroundTruth(session, ["d", "b"]);
    expect(session.getProgress().isComplete).toBe(true);
    expect(session.getPlacedItems()).toEqual(["d", "b"]);

    // Re-include "c" and place it between d and b
    session.includeItem("c");
    expect(session.getExcludedItems()).toEqual(["a", "e"]);
    expect(session.getProgress().isComplete).toBe(false);
    sortWithGroundTruth(session, ["d", "c", "b"]);
    expect(session.getPlacedItems()).toEqual(["d", "c", "b"]);
  });

  it("handles excluding all placed items while sorting", () => {
    const session = createSession({ items: ["a", "b", "c"] });
    session.excludeItem("a");
    // "b" should auto-place, "c" should become currentItem
    expect(session.getPlacedItems()).toEqual(["b"]);
    const pair = session.nextPair();
    expect(pair).not.toBeNull();
    expect([pair!.a, pair!.b].sort()).toEqual(["b", "c"]);
  });

  it("adds new items and re-includes excluded items mid-sort and post-sort", () => {
    const session = createSession({ items: ["a", "b"] });
    session.excludeItem("b");
    expect(session.getProgress().isComplete).toBe(true);

    // Re-include "b" and add "c", plus duplicate and existing active "a"
    const countMid = session.addItems(["b", "c", "c", "a", "d"]);
    expect(countMid).toBe(3); // b re-included, c and d added
    expect(session.getActiveItems()).toEqual(["a", "b", "c", "d"]);
    expect(session.getExcludedItems()).toEqual([]);

    sortWithGroundTruth(session, ["d", "c", "b", "a"]);
    expect(session.getProgress().isComplete).toBe(true);
    expect(session.getPlacedItems()).toEqual(["d", "c", "b", "a"]);

    // Post-sort addItems
    const countPost = session.addItems(["e", "a"]);
    expect(countPost).toBe(1);
    expect(session.getProgress().isComplete).toBe(false);
    sortWithGroundTruth(session, ["d", "c", "e", "b", "a"]);
    expect(session.getPlacedItems()).toEqual(["d", "c", "e", "b", "a"]);
  });
});

describe("conflict detection", () => {
  it("records contradictions without blocking sorting", () => {
    const session = createSession({ items: ["a", "b", "c"] });
    // Compare b vs a: say b wins (b -> a)
    const p1 = session.nextPair()!;
    session.recordComparison(p1.a, p1.b, p1.a === "b" ? "a" : "b");
    expect(session.getPlacedItems()).toEqual(["b", "a"]);

    // Sort c so c > b > a
    while (true) {
      const pair = session.nextPair();
      if (!pair) break;
      session.recordComparison(pair.a, pair.b, pair.a === "c" ? "a" : "b");
    }
    expect(session.getPlacedItems()).toEqual(["c", "b", "a"]);

    // Exclude and re-include a so it is compared against b again
    session.excludeItem("a");
    session.includeItem("a");

    // First comparison is against b (mid = 1 of [c, b]). Now contradict b -> a by saying a beats b!
    const conflictPair = session.nextPair()!;
    expect([conflictPair.a, conflictPair.b].sort()).toEqual(["a", "b"]);
    const outcome = conflictPair.a === "a" ? "a" : "b";
    session.recordComparison(conflictPair.a, conflictPair.b, outcome);

    const conflicts = session.getConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({
      a: conflictPair.a,
      b: conflictPair.b,
      outcome,
      comparisonIndex: 3,
    });

    // Sorting continues without blocking
    const next = session.nextPair();
    expect(next).not.toBeNull();
    session.recordComparison(next!.a, next!.b, next!.a === "c" ? "a" : "b");
    expect(session.getProgress().isComplete).toBe(true);
    expect(session.getPlacedItems()).toEqual(["c", "a", "b"]);
  });

  it("detects transitive cycle conflicts", () => {
    const session = createSession({ items: ["a", "b", "c"] });
    // a beats b (a -> b)
    const p1 = session.nextPair()!;
    session.recordComparison(p1.a, p1.b, p1.a === "a" ? "a" : "b");
    // b beats c (b -> c). Placed becomes [a, b, c]
    const p2 = session.nextPair()!;
    session.recordComparison(p2.a, p2.b, p2.a === "b" ? "a" : "b");
    expect(session.getPlacedItems()).toEqual(["a", "b", "c"]);

    // Exclude b (graph still has transitive path a -> b -> c), then re-insert c against a
    session.excludeItem("b");
    session.excludeItem("c");
    session.includeItem("c");

    const p3 = session.nextPair()!; // c vs a (no direct edge between a and c)
    expect([p3.a, p3.b].sort()).toEqual(["a", "c"]);
    const outcome = p3.a === "c" ? "a" : "b";
    session.recordComparison(p3.a, p3.b, outcome);

    expect(session.getConflicts()).toEqual([
      {
        a: p3.a,
        b: p3.b,
        outcome,
        comparisonIndex: 2,
      },
    ]);
    expect(session.getProgress().isComplete).toBe(true);
    expect(session.getPlacedItems()).toEqual(["c", "a"]);
  });
});

describe("serialization", () => {
  it("round-trips mid-sort and post-sort snapshots identically", () => {
    const groundTruth = Array.from({ length: 20 }, (_, i) => `p-${i}`);
    const session = createSession({ items: shuffled(groundTruth, 7) });

    // Advance partway, with an exclude included
    const rankMap = new Map(groundTruth.map((id, idx) => [id, idx]));
    for (let i = 0; i < 15; i++) {
      const pair = session.nextPair()!;
      session.recordComparison(
        pair.a,
        pair.b,
        rankMap.get(pair.a)! < rankMap.get(pair.b)! ? "a" : "b",
      );
    }
    session.excludeItem("p-19");

    const midSnapshot = JSON.parse(JSON.stringify(session.serialize()));
    const restoredMid = SorterSession.deserialize(midSnapshot);
    expect(restoredMid.nextPair()).toEqual(session.nextPair());
    expect(restoredMid.getRanking()).toEqual(session.getRanking());
    expect(restoredMid.getExcludedItems()).toEqual(["p-19"]);
    expect(restoredMid.getProgress()).toEqual(session.getProgress());

    // Complete both sessions identically
    sortWithGroundTruth(session, groundTruth);
    sortWithGroundTruth(restoredMid, groundTruth);
    expect(restoredMid.getPlacedItems()).toEqual(session.getPlacedItems());

    const postSnapshot = JSON.parse(JSON.stringify(session.serialize()));
    const restoredPost = SorterSession.deserialize(postSnapshot);
    expect(restoredPost.getProgress().isComplete).toBe(true);
    expect(restoredPost.getRanking()).toEqual(session.getRanking());
    expect(restoredPost.getExcludedItems()).toEqual(["p-19"]);
    expect(restoredPost.canUndo()).toBe(true);
    expect(restoredPost.undo()).toBe(true);
    expect(restoredPost.getProgress().isComplete).toBe(false);
  });

  it("rejects unsupported snapshot versions", () => {
    expect(() =>
      SorterSession.deserialize({ v: 2, items: [], ex: [], log: [] } as never),
    ).toThrow(/version/i);
  });

  it("serializes 250 fully sorted items well under 45 KB", () => {
    const groundTruth = Array.from({ length: 250 }, (_, i) => `item-${i}`);
    const session = createSession({ items: shuffled(groundTruth, 12345) });

    const comparisons = sortWithGroundTruth(session, groundTruth);
    expect(session.getProgress().isComplete).toBe(true);
    expect(session.getPlacedItems()).toEqual(groundTruth);
    expect(comparisons).toBeLessThanOrEqual(estimateMaxComparisons(250));

    const json = JSON.stringify(session.serialize());
    const byteLength = Buffer.byteLength(json, "utf8");
    expect(byteLength).toBeLessThan(45_000);
  });
});
