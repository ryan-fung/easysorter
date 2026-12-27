export type ComparisonOutcome = "a" | "b" | "tie" | "skip";

export interface Pair {
  a: string;
  b: string;
}

export interface RankedItem {
  id: string;
  rank: number; // 1-indexed
  placed: boolean;
}

export interface Progress {
  placed: number;
  total: number;
  comparisons: number;
  estimatedTotal: number;
  estimatedRemaining: number;
  isComplete: boolean;
}

export interface ConflictRecord {
  a: string;
  b: string;
  outcome: "a" | "b";
  comparisonIndex: number;
}

export interface CreateSessionOptions {
  items: readonly string[];
  initialOrder?: readonly string[];
}

type SnapshotLogEntry =
  | [0, number, number, 0 | 1 | 2 | 3]
  | [1, number]
  | [2, number];

export interface SorterSnapshot {
  v: 1;
  items: string[];
  ex: number[];
  log: Array<[0, number, number, 0 | 1 | 2 | 3] | [1, number] | [2, number]>;
}

const OUTCOME_TO_CODE: Record<ComparisonOutcome, 0 | 1 | 2 | 3> = {
  a: 0,
  b: 1,
  tie: 2,
  skip: 3,
};

function buildCanonicalItems(
  items: readonly string[],
  initialOrder?: readonly string[],
): string[] {
  const itemSet = new Set<string>();
  const dedupedItems: string[] = [];
  for (const id of items) {
    if (!itemSet.has(id)) {
      itemSet.add(id);
      dedupedItems.push(id);
    }
  }

  if (!initialOrder || initialOrder.length === 0) {
    return dedupedItems;
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of initialOrder) {
    if (itemSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of dedupedItems) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

function isValidIndex(value: unknown, length: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < length
  );
}

function cloneLogEntry(entry: SnapshotLogEntry): SnapshotLogEntry {
  if (entry[0] === 0) {
    return [0, entry[1], entry[2], entry[3]];
  }
  return [entry[0], entry[1]];
}

export function estimateMaxComparisons(itemCount: number): number {
  const n = Math.floor(itemCount);
  if (n <= 1) return 0;
  let total = 0;
  for (let k = 1; k < n; k++) {
    total += Math.ceil(Math.log2(k + 1));
  }
  return total;
}

export class SorterSession {
  private items: string[];
  private itemIndex: Map<string, number>;
  private log: SnapshotLogEntry[];

  private excluded: Set<number> = new Set();
  private placed: number[] = [];
  private placedSet: Set<number> = new Set();
  private currentItem: number | null = null;
  private low = 0;
  private high = 0;
  private comparisonCount = 0;
  private conflicts: ConflictRecord[] = [];
  private graph: Map<number, Set<number>> = new Map();

  constructor(options: CreateSessionOptions) {
    this.items = buildCanonicalItems(options.items, options.initialOrder);
    this.itemIndex = new Map();
    for (let i = 0; i < this.items.length; i++) {
      this.itemIndex.set(this.items[i]!, i);
    }
    this.log = [];
    this.rebuild();
  }

  static deserialize(snapshot: SorterSnapshot): SorterSession {
    if (!snapshot || typeof snapshot !== "object") {
      throw new Error("Invalid snapshot: expected an object");
    }
    if (snapshot.v !== 1) {
      throw new Error(`Unsupported snapshot version: ${String(snapshot.v)}`);
    }
    if (!Array.isArray(snapshot.items)) {
      throw new Error("Invalid snapshot: items must be an array");
    }
    const seen = new Set<string>();
    for (const id of snapshot.items) {
      if (typeof id !== "string") {
        throw new Error("Invalid snapshot: all items must be strings");
      }
      if (seen.has(id)) {
        throw new Error(`Invalid snapshot: duplicate item "${id}"`);
      }
      seen.add(id);
    }
    const length = snapshot.items.length;
    if (!Array.isArray(snapshot.ex)) {
      throw new Error("Invalid snapshot: ex must be an array");
    }
    for (const idx of snapshot.ex) {
      if (!isValidIndex(idx, length)) {
        throw new Error(`Invalid snapshot: invalid excluded index ${String(idx)}`);
      }
    }
    if (!Array.isArray(snapshot.log)) {
      throw new Error("Invalid snapshot: log must be an array");
    }

    const clonedLog: SnapshotLogEntry[] = [];
    for (const entry of snapshot.log) {
      if (!Array.isArray(entry)) {
        throw new Error("Invalid snapshot: log entry must be an array");
      }
      const tag = entry[0];
      if (tag === 0) {
        if (
          entry.length !== 4 ||
          !isValidIndex(entry[1], length) ||
          !isValidIndex(entry[2], length) ||
          entry[1] === entry[2] ||
          (entry[3] !== 0 && entry[3] !== 1 && entry[3] !== 2 && entry[3] !== 3)
        ) {
          throw new Error("Invalid snapshot: malformed comparison log entry");
        }
        clonedLog.push([0, entry[1], entry[2], entry[3]]);
      } else if (tag === 1 || tag === 2) {
        if (entry.length !== 2 || !isValidIndex(entry[1], length)) {
          throw new Error("Invalid snapshot: malformed exclude/include log entry");
        }
        clonedLog.push([tag, entry[1]]);
      } else {
        throw new Error(`Invalid snapshot: unknown log entry tag ${String(tag)}`);
      }
    }

    const session = new SorterSession({ items: snapshot.items });
    session.log = clonedLog;
    session.rebuild();
    return session;
  }

  nextPair(): Pair | null {
    if (this.currentItem === null) return null;
    const mid = Math.floor((this.low + this.high) / 2);
    const pivot = this.placed[mid];
    if (pivot === undefined) return null;

    const currentId = this.items[this.currentItem]!;
    const pivotId = this.items[pivot]!;
    return (this.placed.length + mid) % 2 === 0
      ? { a: currentId, b: pivotId }
      : { a: pivotId, b: currentId };
  }

  recordComparison(a: string, b: string, result: ComparisonOutcome): void {
    if (result !== "a" && result !== "b" && result !== "tie" && result !== "skip") {
      throw new Error(`Invalid comparison outcome: "${String(result)}"`);
    }
    if (a === b) {
      throw new Error(`Cannot compare item "${a}" with itself`);
    }
    const idxA = this.itemIndex.get(a);
    const idxB = this.itemIndex.get(b);
    if (idxA === undefined) {
      throw new Error(`Unknown item: "${a}"`);
    }
    if (idxB === undefined) {
      throw new Error(`Unknown item: "${b}"`);
    }
    if (this.excluded.has(idxA)) {
      throw new Error(`Item "${a}" is excluded`);
    }
    if (this.excluded.has(idxB)) {
      throw new Error(`Item "${b}" is excluded`);
    }
    if (this.currentItem === null) {
      throw new Error("Sorting is already complete");
    }

    const mid = Math.floor((this.low + this.high) / 2);
    const pivot = this.placed[mid];
    if (
      pivot === undefined ||
      !(
        (idxA === this.currentItem && idxB === pivot) ||
        (idxA === pivot && idxB === this.currentItem)
      )
    ) {
      const currentId = this.items[this.currentItem]!;
      const pivotId = pivot !== undefined ? this.items[pivot]! : "unknown";
      throw new Error(
        `Pair ("${a}", "${b}") does not match the current comparison ("${currentId}", "${pivotId}")`,
      );
    }

    const code = OUTCOME_TO_CODE[result];
    this.log.push([0, idxA, idxB, code]);
    this.applyComparison(idxA, idxB, code);
  }

  undo(): boolean {
    if (this.log.length === 0) return false;
    this.log.pop();
    this.rebuild();
    return true;
  }

  canUndo(): boolean {
    return this.log.length > 0;
  }

  excludeItem(id: string): void {
    const idx = this.itemIndex.get(id);
    if (idx === undefined || this.excluded.has(idx)) return;
    this.log.push([1, idx]);
    this.applyExclude(idx);
  }

  includeItem(id: string): void {
    const idx = this.itemIndex.get(id);
    if (idx === undefined || !this.excluded.has(idx)) return;
    this.log.push([2, idx]);
    this.applyInclude(idx);
  }

  addItems(ids: readonly string[]): number {
    const seen = new Set<string>();
    let added = 0;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);

      const existingIdx = this.itemIndex.get(id);
      if (existingIdx !== undefined) {
        if (this.excluded.has(existingIdx)) {
          this.log.push([2, existingIdx]);
          this.applyInclude(existingIdx);
          added++;
        }
      } else {
        const newIdx = this.items.length;
        this.items.push(id);
        this.itemIndex.set(id, newIdx);
        if (this.currentItem === null) {
          this.advance();
        }
        added++;
      }
    }
    return added;
  }

  getActiveItems(): string[] {
    const result: string[] = [];
    for (let i = 0; i < this.items.length; i++) {
      if (!this.excluded.has(i)) {
        result.push(this.items[i]!);
      }
    }
    return result;
  }

  getExcludedItems(): string[] {
    const result: string[] = [];
    for (let i = 0; i < this.items.length; i++) {
      if (this.excluded.has(i)) {
        result.push(this.items[i]!);
      }
    }
    return result;
  }

  getPlacedItems(): string[] {
    return this.placed.map((idx) => this.items[idx]!);
  }

  getUnplacedItems(): string[] {
    const result: string[] = [];
    for (let i = 0; i < this.items.length; i++) {
      if (!this.excluded.has(i) && !this.placedSet.has(i)) {
        result.push(this.items[i]!);
      }
    }
    return result;
  }

  getRanking(): RankedItem[] {
    const ranking: RankedItem[] = [];
    for (let i = 0; i < this.placed.length; i++) {
      ranking.push({
        id: this.items[this.placed[i]!]!,
        rank: i + 1,
        placed: true,
      });
    }
    let nextRank = this.placed.length + 1;
    for (let i = 0; i < this.items.length; i++) {
      if (!this.excluded.has(i) && !this.placedSet.has(i)) {
        ranking.push({
          id: this.items[i]!,
          rank: nextRank++,
          placed: false,
        });
      }
    }
    return ranking;
  }

  getProgress(): Progress {
    const total = this.items.length - this.excluded.size;
    const placed = this.placed.length;
    const isComplete = total <= 1 || placed >= total;
    let estimatedRemaining = 0;
    if (!isComplete) {
      const currentRemaining =
        this.currentItem === null
          ? 0
          : Math.ceil(Math.log2(Math.max(1, this.high - this.low + 1)));
      let futureRemaining = 0;
      for (let k = placed + 1; k < total; k++) {
        futureRemaining += Math.ceil(Math.log2(k + 1));
      }
      estimatedRemaining = currentRemaining + futureRemaining;
    }

    return {
      placed,
      total,
      comparisons: this.comparisonCount,
      estimatedTotal: estimateMaxComparisons(total),
      estimatedRemaining,
      isComplete,
    };
  }

  getConflicts(): ConflictRecord[] {
    return this.conflicts.map((conflict) => ({ ...conflict }));
  }

  serialize(): SorterSnapshot {
    return {
      v: 1,
      items: this.items.slice(),
      ex: [...this.excluded].sort((a, b) => a - b),
      log: this.log.map(cloneLogEntry),
    };
  }

  private rebuild(): void {
    this.excluded = new Set();
    this.placed = [];
    this.placedSet = new Set();
    this.currentItem = null;
    this.low = 0;
    this.high = 0;
    this.comparisonCount = 0;
    this.conflicts = [];
    this.graph = new Map();

    this.advance();

    for (const entry of this.log) {
      if (entry[0] === 0) {
        this.applyComparison(entry[1], entry[2], entry[3]);
      } else if (entry[0] === 1) {
        this.applyExclude(entry[1]);
      } else {
        this.applyInclude(entry[1]);
      }
    }
  }

  private nextUnplacedActive(): number | null {
    for (let i = 0; i < this.items.length; i++) {
      if (!this.excluded.has(i) && !this.placedSet.has(i)) {
        return i;
      }
    }
    return null;
  }

  private advance(): void {
    while (true) {
      if (this.placed.length === 0) {
        const first = this.nextUnplacedActive();
        if (first === null) {
          this.currentItem = null;
          this.low = 0;
          this.high = 0;
          return;
        }
        this.placed.push(first);
        this.placedSet.add(first);
        continue;
      }

      this.currentItem = this.nextUnplacedActive();
      this.low = 0;
      this.high = this.placed.length;
      return;
    }
  }

  private applyComparison(
    idxA: number,
    idxB: number,
    code: 0 | 1 | 2 | 3,
  ): void {
    if (this.currentItem === null) {
      throw new Error("Cannot apply comparison when sorting is complete");
    }
    if (idxA === idxB || this.excluded.has(idxA) || this.excluded.has(idxB)) {
      throw new Error("Invalid comparison indices");
    }

    const mid = Math.floor((this.low + this.high) / 2);
    const pivot = this.placed[mid];
    if (
      pivot === undefined ||
      !(
        (idxA === this.currentItem && idxB === pivot) ||
        (idxA === pivot && idxB === this.currentItem)
      )
    ) {
      throw new Error("Comparison log entry does not match current pair");
    }

    const comparisonIndex = this.comparisonCount;
    this.comparisonCount++;

    let winnerIdx: number;
    let loserIdx: number;
    if (code === 0) {
      winnerIdx = idxA;
      loserIdx = idxB;
    } else if (code === 1) {
      winnerIdx = idxB;
      loserIdx = idxA;
    } else {
      // tie or skip: higher priority (lower index in canonical items) wins
      winnerIdx = idxA < idxB ? idxA : idxB;
      loserIdx = idxA < idxB ? idxB : idxA;
    }

    if (code === 0 || code === 1) {
      if (this.isReachable(loserIdx, winnerIdx)) {
        this.conflicts.push({
          a: this.items[idxA]!,
          b: this.items[idxB]!,
          outcome: code === 0 ? "a" : "b",
          comparisonIndex,
        });
        this.graph.get(loserIdx)?.delete(winnerIdx);
      }
      let defeated = this.graph.get(winnerIdx);
      if (!defeated) {
        defeated = new Set();
        this.graph.set(winnerIdx, defeated);
      }
      defeated.add(loserIdx);
    }

    if (winnerIdx === this.currentItem) {
      this.high = mid;
    } else {
      this.low = mid + 1;
    }

    if (this.low === this.high) {
      this.placed.splice(this.low, 0, this.currentItem);
      this.placedSet.add(this.currentItem);
      this.currentItem = null;
      this.advance();
    }
  }

  private applyExclude(idx: number): void {
    if (this.excluded.has(idx)) return;
    this.excluded.add(idx);

    if (this.currentItem === idx) {
      this.currentItem = null;
      this.advance();
      return;
    }

    const pos = this.placed.indexOf(idx);
    if (pos !== -1) {
      this.placed.splice(pos, 1);
      this.placedSet.delete(idx);

      if (pos < this.low) {
        this.low--;
        this.high--;
      } else if (pos < this.high) {
        this.high--;
      }

      if (this.currentItem !== null && this.low >= this.high) {
        this.placed.splice(this.low, 0, this.currentItem);
        this.placedSet.add(this.currentItem);
        this.currentItem = null;
        this.advance();
      } else if (this.currentItem === null && this.placed.length === 0) {
        this.advance();
      }
    }
  }

  private applyInclude(idx: number): void {
    if (!this.excluded.has(idx)) return;
    this.excluded.delete(idx);
    if (this.currentItem === null) {
      this.advance();
    }
  }

  private isReachable(start: number, target: number): boolean {
    if (start === target) return true;
    const visited = new Set<number>([start]);
    const stack: number[] = [start];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const neighbors = this.graph.get(node);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  }
}

export function createSession(options: CreateSessionOptions): SorterSession {
  return new SorterSession(options);
}
