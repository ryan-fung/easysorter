# easysorter

Priority-ordered binary insertion sort for interactive pairwise ranking.

- Zero runtime dependencies
- Works in Node (>= 22) and browsers (ESM, strict TypeScript)
- Event-sourced state with full undo
- Compact JSON snapshots (`v: 1`)
- Exclude / re-include / incrementally add items mid-sort or post-sort
- Contradiction / cycle tracking without blocking sorting

## Install

```bash
npm install easysorter
```

## Usage

```ts
import { createSession, estimateMaxComparisons, SorterSession } from "easysorter";

const session = createSession({
  items: ["item-a", "item-b", "item-c", "item-d"],
  initialOrder: ["item-c", "item-a"], // optional priority ordering
});

console.log(estimateMaxComparisons(30)); // 119

while (true) {
  const pair = session.nextPair();
  if (!pair) break;

  // Record "a", "b", "tie", or "skip"
  session.recordComparison(pair.a, pair.b, "a");
}

console.log(session.getRanking());
console.log(session.getProgress());
console.log(session.getConflicts());

// Compact JSON persistence
const snapshot = session.serialize();
const restored = SorterSession.deserialize(snapshot);
```

## API

- `createSession(options)` / `new SorterSession(options)`
- `SorterSession.deserialize(snapshot)`
- `nextPair(): Pair | null`
- `recordComparison(a, b, result)` — `result`: `"a" | "b" | "tie" | "skip"`
- `undo(): boolean` / `canUndo(): boolean`
- `excludeItem(id)` / `includeItem(id)` / `addItems(ids): number`
- `getActiveItems()` / `getExcludedItems()` / `getPlacedItems()` / `getUnplacedItems()`
- `getRanking(): RankedItem[]`
- `getProgress(): Progress`
- `getConflicts(): ConflictRecord[]`
- `serialize(): SorterSnapshot`
- `estimateMaxComparisons(itemCount): number`

## License

Apache-2.0
