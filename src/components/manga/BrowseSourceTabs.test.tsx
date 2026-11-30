import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import BrowseSourceTabs from './BrowseSourceTabs';

afterEach(cleanup);

it('adds a distinct all-sources tab while retaining both existing sources', () => {
  const changed = vi.fn();
  render(<BrowseSourceTabs active="truyenqq" onChange={changed} />);
  expect(screen.getByRole('button', { name: 'TruyenQQ' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Tất cả truyện' }));
  expect(changed).toHaveBeenLastCalledWith('all');
  fireEvent.click(screen.getByRole('button', { name: 'MangaDex' }));
  expect(changed).toHaveBeenLastCalledWith('mangadex');
  fireEvent.click(screen.getByRole('button', { name: 'TruyenQQ' }));
  expect(changed).toHaveBeenCalledTimes(2);
});
