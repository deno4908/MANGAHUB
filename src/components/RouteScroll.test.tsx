import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RouteScroll from './RouteScroll';

let showCards: () => void;
let cardY = 1800;
let height = 5000;
function Catalog() {
  const [ready, setReady] = useState(false);
  showCards = () => setReady(true);
  return <div data-browse-scroll data-browse-ready={ready}>
    {ready && <Link to="/manga/truyenqq/test-123">Selected QQ</Link>}
    <Link to="/manga?source=truyenqq&page=6">Page six</Link>
  </div>;
}
function Navigation() {
  const navigate = useNavigate();
  return <><button onClick={() => navigate(-1)}>Back</button>
    <Link to="/chapter/test">Read chapter</Link><Link to="/manga?source=truyenqq&page=5">New catalog visit</Link></>;
}
beforeEach(() => {
  vi.useFakeTimers();
  cardY = 1800; height = 5000;
  Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
  Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => height });
  vi.spyOn(window, 'scrollTo').mockImplementation((options: any) => {
    window.scrollY = Math.min(Math.max(0, height - window.innerHeight), options.top || 0);
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return { top: cardY - window.scrollY, height: 300, bottom: cardY - window.scrollY + 300 } as DOMRect;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
function show() {
  render(<MemoryRouter initialEntries={[{ pathname: '/manga', search: '?source=truyenqq&page=5', key: Math.random().toString() }]}>
    <RouteScroll /><Navigation /><Routes>
      <Route path="/manga" element={<Catalog />} />
      <Route path="/manga/:source/:id" element={<p>Details</p>} />
      <Route path="/chapter/:id" element={<p>Reader</p>} />
    </Routes>
  </MemoryRouter>);
}
async function frame() { await act(async () => { await vi.advanceTimersByTimeAsync(35); }); }
function scroll(y: number) { window.scrollY = y; fireEvent.scroll(window); }
function openQQ() {
  act(() => showCards());
  scroll(1500); // The selected card is 300px below the viewport top.
  fireEvent.click(screen.getByRole('link', { name: 'Selected QQ' }));
}

it('restores the clicked QQ card after reading and Back, waiting for delayed/batched catalog layout', async () => {
  history.scrollRestoration = 'auto';
  show(); openQQ();
  expect(history.scrollRestoration).toBe('manual');
  fireEvent.click(screen.getByRole('link', { name: 'Read chapter' }));
  scroll(9000);
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  height = 800;
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  vi.mocked(window.scrollTo).mockClear();
  await frame();
  expect(window.scrollTo).not.toHaveBeenCalled(); // Skeleton cannot restore an old reader offset.
  height = 6000; cardY = 2100; // A metadata/layout change moved this card 300px.
  act(() => showCards());
  await frame();
  expect(window.scrollY).toBe(1800);
  expect(screen.getByRole('link', { name: 'Selected QQ' }).getBoundingClientRect().top).toBe(300);
  cleanup();
  expect(history.scrollRestoration).toBe('auto');
});

it('keeps catalog pages separate, starts new pages at the top and does not reuse a POP position on a new visit', async () => {
  show(); act(() => showCards()); scroll(1200);
  fireEvent.click(screen.getByRole('link', { name: 'Page six' }));
  expect(window.scrollY).toBe(0);
  scroll(2300);
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  await frame();
  expect(window.scrollY).toBe(1200);
  fireEvent.click(screen.getByRole('link', { name: 'New catalog visit' }));
  expect(window.scrollY).toBe(0);
});

it('cancels a pending restore when the user scrolls and never moves the reader after leaving the catalog', async () => {
  show(); openQQ();
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  fireEvent.wheel(window);
  scroll(400); act(() => showCards());
  await frame();
  expect(window.scrollY).toBe(400);
  fireEvent.click(screen.getByRole('link', { name: 'Read chapter' }));
  scroll(7500);
  await act(async () => { await vi.advanceTimersByTimeAsync(16000); });
  expect(window.scrollY).toBe(7500);
});

it('falls back to the original offset if refreshed data replaces the clicked legacy QQ link', async () => {
  show(); openQQ();
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  act(() => showCards());
  screen.getByRole('link', { name: 'Selected QQ' }).setAttribute('href', '/manga/truyenqq/new-canonical-123');
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  expect(window.scrollY).toBe(1500);
});
