import { afterEach, expect, it, vi } from 'vitest';
import { imageLookahead, observeReaderPage, observeReaderRecovery } from './readerViewport';
import { clearImageTiming, recordImageDownload } from './imageTiming';

afterEach(() => { clearImageTiming();vi.unstubAllGlobals(); });

it('extends only pages not yet queued when real image delivery is slow, and retains data saver', () => {
  const observers: any[] = [];
  vi.stubGlobal('innerWidth',390);vi.stubGlobal('innerHeight',844);
  vi.stubGlobal('navigator',{hardwareConcurrency:8,connection:{effectiveType:'4g'}});
  vi.stubGlobal('IntersectionObserver', class {
    observe=vi.fn();unobserve=vi.fn();disconnect=vi.fn();
    constructor(public callback: IntersectionObserverCallback, public options: IntersectionObserverInit) { observers.push(this); }
  });
  const first=document.createElement('div'), next=document.createElement('div');
  const ready=vi.fn(), upcoming=vi.fn();
  const stopFirst=observeReaderPage(first,{near:ready,visible:vi.fn()});
  const stopNext=observeReaderPage(next,{near:upcoming,visible:vi.fn()});
  try {
    observers[0].callback([{target:first,isIntersecting:true}]);
    recordImageDownload('slow-image',0,4000);
    expect(observers).toHaveLength(3);
    expect(observers[2].options.rootMargin).toBe('1000px 0px 6752px 0px');
    expect(observers[2].observe.mock.calls).toEqual([[next]]);
    observers[2].callback([{target:next,isIntersecting:true}]);
    expect(ready).toHaveBeenCalledTimes(1);expect(upcoming).toHaveBeenCalledTimes(1);
    vi.stubGlobal('navigator',{hardwareConcurrency:8,connection:{effectiveType:'4g',saveData:true}});
    expect(imageLookahead(1000,true)).toBe('1000px 0px');
  } finally { stopFirst();stopNext(); }
  recordImageDownload('slower-image',0,10000);
  expect(observers).toHaveLength(3);
});

it('starts loading ahead of the scroll on mobile and desktop without extending the area behind', () => {
  vi.stubGlobal('navigator', { hardwareConcurrency: 6, connection: { effectiveType: '4g' } });
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  expect(imageLookahead(320)).toBe('320px 320px 1266px 320px');
  expect(imageLookahead(1000, true)).toBe('1000px 0px 3376px 0px');
  vi.stubGlobal('innerWidth', 1280);
  expect(imageLookahead(320)).toBe('320px 320px 844px 320px');
  expect(imageLookahead(1000, true)).toBe('1000px 0px 2532px 0px');
  vi.stubGlobal('innerHeight', 1800);
  expect(imageLookahead(1000, true)).toBe('1000px 0px 3200px 0px');
  expect(imageLookahead(400)).toBe('400px 400px 1200px 400px');
});

it('works without network information on Safari and honors data saver and 2G', () => {
  vi.stubGlobal('innerHeight', 667);
  vi.stubGlobal('navigator', {});
  expect(imageLookahead(1000, true)).toBe('1000px 0px 2001px 0px');
  for (const connection of [{ saveData: true }, { effectiveType: '2g' }]) {
    vi.stubGlobal('navigator', { connection });
    expect(imageLookahead(1000, true)).toBe('1000px 0px');
    expect(imageLookahead(320)).toBe('320px');
  }
});

it('prepares pages before fast mobile scrolling on high-latency Wi-Fi and modest phones',()=>{
  vi.stubGlobal('innerWidth',390);
  vi.stubGlobal('innerHeight',844);
  vi.stubGlobal('navigator',{hardwareConcurrency:8,connection:{effectiveType:'3g',downlink:5}});
  expect(imageLookahead(1000,true)).toBe('1000px 0px 3376px 0px');
  vi.stubGlobal('navigator',{hardwareConcurrency:8,connection:{effectiveType:'3g',downlink:1}});
  expect(imageLookahead(1000,true)).toBe('1000px 0px 2110px 0px');
  vi.stubGlobal('navigator',{hardwareConcurrency:2,connection:{effectiveType:'4g'}});
  expect(imageLookahead(1000,true)).toBe('1000px 0px 2110px 0px');
  expect(imageLookahead(320)).toBe('320px');
});

it('shares two observers for a long mobile chapter and handles every entry in a batch', () => {
  const observers: Array<{ callback: IntersectionObserverCallback; observe: ReturnType<typeof vi.fn>;
    unobserve: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('IntersectionObserver', class {
    observe = vi.fn();unobserve = vi.fn();disconnect = vi.fn();
    constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  });
  const elements = Array.from({ length: 200 }, () => document.createElement('div'));
  const callbacks = elements.map(() => ({ near: vi.fn(), visible: vi.fn() }));
  const stop = elements.map((element, index) => observeReaderPage(element, callbacks[index]));
  try {
    expect(observers).toHaveLength(2);
    expect(observers[0].observe).toHaveBeenCalledTimes(200);
    const entries = [0, 1, 2].map(index => ({ target: elements[index], isIntersecting: index < 2 })) as unknown as IntersectionObserverEntry[];
    observers[0].callback(entries, observers[0] as unknown as IntersectionObserver);
    expect(callbacks.map(row => row.near.mock.calls.length).slice(0, 4)).toEqual([1, 1, 0, 0]);
    expect(observers[0].unobserve).toHaveBeenCalledTimes(2);
    observers[1].callback(entries, observers[1] as unknown as IntersectionObserver);
    expect(callbacks[0].visible).toHaveBeenCalledWith(true);
    expect(callbacks[1].visible).toHaveBeenCalledWith(true);
    expect(callbacks[2].visible).toHaveBeenCalledWith(false);
    stop[0]();
    observers[1].callback([entries[0]], observers[1] as unknown as IntersectionObserver);
    expect(callbacks[0].visible).toHaveBeenCalledTimes(1);
    for (const release of stop.slice(1)) release();
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(observers[1].disconnect).toHaveBeenCalledTimes(1);
    const next = observeReaderPage(document.createElement('div'), { near: vi.fn(), visible: vi.fn() });
    expect(observers).toHaveLength(4);
    next();
  } finally { for (const release of stop) release(); }
});

it('keeps reading usable on browsers without IntersectionObserver', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const callbacks = { near: vi.fn(), visible: vi.fn() };
  observeReaderPage(document.createElement('div'), callbacks)();
  expect(callbacks.near).toHaveBeenCalledOnce();
  expect(callbacks.visible).toHaveBeenCalledWith(true);
});

it('shares one repeat near-view observer only among failed pages and releases it when recovery ends', () => {
  const observers: any[] = [];
  vi.stubGlobal('IntersectionObserver', class {
    observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn();
    constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  });
  const first = document.createElement('div'), second = document.createElement('div');
  const changed = vi.fn();
  const stopFirst = observeReaderRecovery(first, changed);
  const stopSecond = observeReaderRecovery(second, changed);
  try {
    expect(observers).toHaveLength(1);
    expect(observers[0].observe).toHaveBeenCalledTimes(2);
    for (const isIntersecting of [false, true, false, true]) observers[0].callback([{ target: first, isIntersecting }], observers[0]);
    expect(changed.mock.calls.map(call => call[0])).toEqual([false,true,false,true]);
    expect(observers[0].unobserve).not.toHaveBeenCalled();
    stopFirst(); expect(observers[0].disconnect).not.toHaveBeenCalled();
    stopSecond(); expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
  } finally { stopFirst(); stopSecond(); }
});
