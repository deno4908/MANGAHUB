"""Keep short catalog/cache reads independent of slow background operations."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from functools import partial

_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="catalog-read")


async def run_catalog_io(function, *args, **kwargs):
    context = copy_context()
    return await asyncio.get_running_loop().run_in_executor(
        _executor, partial(context.run, function, *args, **kwargs)
    )
