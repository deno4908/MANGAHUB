"""Expired public source data must not pin memory through a long reader visit."""
import gc
from types import SimpleNamespace
import weakref
from unittest.mock import Mock

import pytest
from truyenapi.truyenapi import cache as source_cache


class Payload:
    def __init__(self, size):
        self.bytes = b'x' * size


@pytest.mark.parametrize('operation', ['peek', 'get', 'put'])
def test_unrelated_expired_payloads_are_released_without_reloading_fresh_values(monkeypatch, operation):
    clock = [0.0]
    monkeypatch.setattr(source_cache, 'time', SimpleNamespace(monotonic=lambda: clock[0]))
    cache = source_cache.MemoryCache(max_entries=128, max_bytes=1024 * 1024,
                                     sizeof=lambda value: len(value.bytes))
    expired = Payload(256 * 1024)
    reference = weakref.ref(expired)
    cache.put('old-comic-chapter-list', 1, expired)
    fresh = Payload(100)
    cache.put('current-cover', 120, fresh)
    del expired
    clock[0] = 2
    loader = Mock(side_effect=AssertionError('A fresh source value was fetched again'))
    if operation == 'put':
        cache.put('another-card', 30, Payload(100))
    elif operation == 'peek':
        assert cache.peek('current-cover') is fresh
    else:
        assert cache.get('current-cover', 120, loader) is fresh
    gc.collect()
    assert reference() is None, 'An unrelated expired QQ payload still pins memory'
    assert cache.peek('current-cover') is fresh
    assert cache.total_bytes == (200 if operation == 'put' else 100)
    loader.assert_not_called()


def test_many_distinct_expired_comics_do_not_accumulate_until_the_entry_limit(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(source_cache, 'time', SimpleNamespace(monotonic=lambda: clock[0]))
    cache = source_cache.MemoryCache(max_entries=128)
    for chapter in range(100):
        cache.put(f'comic-{chapter}', 1, {'pages': ['public-page'] * 100})
        clock[0] += 2
    assert len(cache.values) <= 1, 'Moving between comics retained every expired chapter payload'


def test_expiry_does_not_extend_a_fresh_value_or_change_its_refresh_boundary(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(source_cache, 'time', SimpleNamespace(monotonic=lambda: clock[0]))
    cache = source_cache.MemoryCache()
    cache.put('fresh-cover', 10, b'original-bytes')
    cache.put('short-lived-list', 1, b'catalog')
    loader = Mock(return_value=b'refreshed-bytes')
    clock[0] = 5
    assert cache.get('fresh-cover', 10, loader) == b'original-bytes'
    assert cache.remaining('fresh-cover') == 5
    loader.assert_not_called()
    clock[0] = 10
    assert cache.get('fresh-cover', 10, loader) == b'refreshed-bytes'
    loader.assert_called_once()
