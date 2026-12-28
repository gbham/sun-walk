/**
 * Lightweight binary min-heap storing items and numeric priorities in parallel
 * arrays to avoid wrapper allocations during city-scale graph search.
 */
export class MinHeap<T> {
  private readonly items: T[] = [];
  private readonly priorities: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: T, priority: number): void {
    const items = this.items;
    const priorities = this.priorities;
    let idx = items.length;
    items.push(item);
    priorities.push(priority);

    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (priorities[parent] <= priority) break;
      items[idx] = items[parent];
      priorities[idx] = priorities[parent];
      idx = parent;
    }

    items[idx] = item;
    priorities[idx] = priority;
  }

  pop(): T | undefined {
    const items = this.items;
    const priorities = this.priorities;
    const len = items.length;
    if (len === 0) return undefined;

    const top = items[0];
    const lastItem = items.pop()!;
    const lastPriority = priorities.pop()!;
    const nextLen = len - 1;

    if (nextLen > 0) {
      let idx = 0;
      const half = nextLen >> 1;
      while (idx < half) {
        let child = (idx << 1) + 1;
        const right = child + 1;
        if (right < nextLen && priorities[right] < priorities[child]) {
          child = right;
        }
        if (lastPriority <= priorities[child]) break;
        items[idx] = items[child];
        priorities[idx] = priorities[child];
        idx = child;
      }
      items[idx] = lastItem;
      priorities[idx] = lastPriority;
    }

    return top;
  }
}
