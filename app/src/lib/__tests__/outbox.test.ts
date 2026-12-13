import { deriveState } from '../connectivity';
import { MAX_ATTEMPTS, Outbox, memoryStore } from '../outbox';

describe('Outbox', () => {
  it('queues per session in order and persists', () => {
    const store = memoryStore();
    const ob = new Outbox(store);
    ob.enqueue('a', 'first', 'l1', 1);
    ob.enqueue('b', 'other', 'l2', 2);
    ob.enqueue('a', 'second', 'l3', 3);
    expect(ob.forSession('a').map((e) => e.text)).toEqual(['first', 'second']);
    expect(new Outbox(store).size).toBe(3); // reload from store
  });

  it('next() skips entries that exhausted retries; remove() drops one', () => {
    const ob = new Outbox(memoryStore());
    ob.enqueue('a', 'x', 'l1', 1);
    ob.enqueue('a', 'y', 'l2', 2);
    for (let i = 0; i < MAX_ATTEMPTS; i++) ob.markAttempt('l1');
    expect(ob.next('a')?.localId).toBe('l2');
    ob.remove('l2');
    expect(ob.next('a')).toBeNull();
    ob.dropSession('a');
    expect(ob.size).toBe(0);
  });
});

describe('Outbox.clear', () => {
  it('drops every queued entry and persists the empty list', () => {
    const store = memoryStore();
    const ob = new Outbox(store);
    ob.enqueue('s1', 'a', 'l1');
    ob.enqueue('s2', 'b', 'l2');
    ob.clear();
    expect(ob.size).toBe(0);
    expect(store.load()).toEqual([]);
    expect(new Outbox(store).size).toBe(0);
  });
});

describe('deriveState', () => {
  it('distinguishes offline, unreachable, degraded and ok', () => {
    expect(deriveState(false, { bridge: true, upstream: true, apiVersion: 1 })).toBe('offline');
    expect(deriveState(true, null)).toBe('checking');
    expect(deriveState(true, 'error')).toBe('unreachable');
    expect(deriveState(true, { bridge: true, upstream: false, apiVersion: 1 })).toBe('degraded');
    expect(deriveState(true, { bridge: true, upstream: null, apiVersion: null })).toBe('ok');
    expect(deriveState(null, { bridge: true, upstream: true, apiVersion: 1 })).toBe('ok');
  });

  it('flags a bridge with a newer major API as outdated', () => {
    expect(deriveState(true, { bridge: true, upstream: true, apiVersion: 2 })).toBe('outdated');
    expect(deriveState(true, { bridge: true, upstream: false, apiVersion: 2 })).toBe('outdated');
  });
});

describe('Outbox.exhausted', () => {
  it('reports exhaustion only after MAX_ATTEMPTS', () => {
    const ob = new Outbox(memoryStore());
    ob.enqueue('a', 'x', 'l1', 1);
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) ob.markAttempt('l1');
    expect(ob.exhausted('l1')).toBe(false);
    ob.markAttempt('l1');
    expect(ob.exhausted('l1')).toBe(true);
    expect(ob.exhausted('missing')).toBe(false);
  });
});
