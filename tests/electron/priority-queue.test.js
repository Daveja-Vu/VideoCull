import { describe, it, expect } from 'vitest';

const processor = require('../../electron/processor');
const { createPriorityQueue } = processor.__test;

describe('processor/createPriorityQueue', () => {
  it('pulls prioritized viewport items first, then resumes background order without duplicates', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `v${i}` }));
    const pq = createPriorityQueue(items, ['v7', 'v8']);

    const order = [];
    // First two calls return initial viewport priority items
    order.push(pq.takeNext()?.id);
    order.push(pq.takeNext()?.id);
    expect(order).toEqual(['v7', 'v8']);

    // Next call falls back to background order (v0)
    order.push(pq.takeNext()?.id);
    expect(order).toEqual(['v7', 'v8', 'v0']);

    // User scrolls to v4, v5 (plus already-claimed v7 and unknown v999)
    pq.setPriority(['v7', 'v4', 'v999', 'v5']);
    while (true) {
      const next = pq.takeNext();
      if (!next) break;
      order.push(next.id);
    }

    expect(order).toEqual(['v7', 'v8', 'v0', 'v4', 'v5', 'v1', 'v2', 'v3', 'v6', 'v9']);
    expect(pq.remaining).toBe(0);
  });

  it('handles empty inputs and repeated setPriority calls safely', () => {
    const pq = createPriorityQueue([]);
    pq.setPriority(['a', 'b']);
    expect(pq.takeNext()).toBeNull();
    expect(pq.remaining).toBe(0);
  });
});
