"""Real TLS/HTTP2 streams keep origin auth, CORS and write semantics.

Disposable loopback Nginx/backend, self-signed test CA, no production data or
Cloudflare calls. Older Nginx can still run the separate HTTP/1.1 fixtures.
"""
import importlib.util
import json
import re
import shutil
import socket
import ssl
import subprocess
import unittest

import test_nginx_api_auth as fixture


def supports_http2_fixture():
    if not shutil.which('nginx') or not all(
        importlib.util.find_spec(name) for name in ('h2', 'cryptography')
    ):
        return False
    version = subprocess.run(['nginx', '-V'], capture_output=True, text=True)
    output = version.stdout + version.stderr
    match = re.search(r'nginx/(\d+)\.(\d+)\.(\d+)', output)
    return bool(match and tuple(map(int, match.groups())) >= (1, 25, 1)
                and '--with-http_v2_module' in output)


@unittest.skipUnless(supports_http2_fixture(), 'Nginx >=1.25.1, h2 and cryptography required')
class HTTP2OriginTests(fixture.PublicAPIOriginTests):
    tls_fixture = True

    def test_simultaneous_streams_keep_independent_auth_and_do_not_replay_writes(self):
        from h2.config import H2Configuration
        from h2.connection import H2Connection
        from h2.events import DataReceived, RemoteSettingsChanged, ResponseReceived, StreamEnded
        from h2.settings import SettingCodes

        context = ssl.create_default_context(cafile=str(self.certificate))
        context.set_alpn_protocols(['h2'])
        before = len(self.calls)
        # Same image URL, different access: shared transport must not share
        # authorization or cache one reader's successful reply for the other.
        requests = [
            ('GET', '/api/images/img?url=fixture', True, None, 200),
            ('GET', '/api/images/img?url=fixture', False, None, 403),
            ('POST', '/auth/refresh', True, b'refresh-exactly-once', 200),
            ('OPTIONS', '/api/images/img?url=fixture', False, None, 204),
            ('GET', '/internal/origin-status', True, None, 404),
        ]
        statuses, bodies, headers, complete = {}, {}, {}, set()
        advertised_limit = None
        with socket.create_connection(('127.0.0.1', self.port), timeout=5) as raw:
            with context.wrap_socket(raw, server_hostname='localhost') as tls:
                self.assertEqual(tls.selected_alpn_protocol(), 'h2')
                connection = H2Connection(config=H2Configuration(client_side=True, header_encoding='utf-8'))
                connection.initiate_connection()
                for index, (method, path, authorized, body, _) in enumerate(requests):
                    stream = index * 2 + 1
                    fields = [(':method', method), (':scheme', 'https'),
                        (':authority', 'api.mangahub.art'), (':path', path),
                        ('origin', 'https://standby.mangahub.art'),
                        ('x-mangahub-csrf', 'fixture')]
                    if authorized:
                        fields.append(('authorization', 'Bearer fixture'))
                    if body is not None:
                        fields.append(('content-length', str(len(body))))
                    connection.send_headers(stream, fields, end_stream=body is None)
                    if body is not None:
                        connection.send_data(stream, body, end_stream=True)
                    bodies[stream] = bytearray()
                tls.sendall(connection.data_to_send())
                while len(complete) < len(requests):
                    incoming = tls.recv(65536)
                    self.assertTrue(incoming, 'HTTP/2 closed before all streams completed')
                    for event in connection.receive_data(incoming):
                        if isinstance(event, RemoteSettingsChanged):
                            setting = event.changed_settings.get(SettingCodes.MAX_CONCURRENT_STREAMS)
                            if setting:
                                advertised_limit = setting.new_value
                        elif isinstance(event, ResponseReceived):
                            headers[event.stream_id] = dict(event.headers)
                            statuses[event.stream_id] = int(headers[event.stream_id][':status'])
                        elif isinstance(event, DataReceived):
                            bodies[event.stream_id].extend(event.data)
                            connection.acknowledge_received_data(event.flow_controlled_length, event.stream_id)
                        elif isinstance(event, StreamEnded):
                            complete.add(event.stream_id)
                    pending = connection.data_to_send()
                    if pending:
                        tls.sendall(pending)
        self.assertEqual(advertised_limit, 64)
        for index, (_, _, _, _, expected) in enumerate(requests):
            stream = index * 2 + 1
            self.assertEqual(statuses[stream], expected)
            self.assertIn('no-store', headers[stream]['cache-control'])
        self.assertEqual(len(self.calls), before + 4)
        posts = [row for row in self.calls[before:] if row['method'] == 'POST']
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]['body'], 'refresh-exactly-once')
        self.assertEqual(json.loads(bodies[1])['origin'], 'https://mangahub.art')
        self.assertEqual(headers[1]['access-control-allow-origin'], 'https://standby.mangahub.art')
        self.assertEqual(headers[3]['access-control-allow-origin'], 'https://standby.mangahub.art')


if __name__ == '__main__':
    unittest.main()
