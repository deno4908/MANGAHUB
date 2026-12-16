"""Reuse Supabase database connections without the unstable HTTP/2 route.

Keep each client's credentials, TLS verification, schema and timeouts intact.
Only PostgREST's HTTP transport changes; Auth, Storage and Realtime are intact.
"""
import httpx
from postgrest import SyncPostgrestClient
from supabase._sync.client import SyncClient
from supabase.lib.client_options import SyncClientOptions


class _DatabaseClient(SyncPostgrestClient):
    def create_session(self, base_url, headers, timeout, verify=True, proxy=None):
        return httpx.Client(base_url=base_url, headers=headers, timeout=timeout,
                            limits=httpx.Limits(max_connections=100, max_keepalive_connections=20,
                                                keepalive_expiry=30),
                            verify=verify, proxy=proxy, follow_redirects=True, http2=False)


class _SupabaseClient(SyncClient):
    @staticmethod
    def _init_postgrest_client(rest_url, headers, schema, timeout=120, verify=True, proxy=None):
        return _DatabaseClient(rest_url, headers=headers, schema=schema, timeout=timeout,
                               verify=verify, proxy=proxy)


def create_client(url, key, *, database_timeout=None):
    options = None if database_timeout is None else SyncClientOptions(postgrest_client_timeout=database_timeout)
    return _SupabaseClient.create(url, key, options=options)
