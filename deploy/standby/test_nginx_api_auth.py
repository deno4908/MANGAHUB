"""Test public byte/API ingress with disposable loopback Nginx and backend."""
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest


@unittest.skipUnless(shutil.which('nginx'), 'Nginx is required')
class PublicAPIOriginTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='mh-api-origin-test-')
        cls.addClassCleanup(cls.tmp.cleanup)
        root = Path(cls.tmp.name)
        root.chmod(0o755)
        cls.calls = []
        class Backend(BaseHTTPRequestHandler):
            def dispatch(self):
                body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
                row = {'method': self.command, 'path': self.path, 'body': body.decode(),
                       'host': self.headers.get('Host'), 'client': self.headers.get('X-Real-IP'),
                       'origin_secret': self.headers.get('X-MangaHub-Origin-Secret'),
                       'public_host': self.headers.get('X-MangaHub-Public-Host'),
                       'client_hint': self.headers.get('X-MangaHub-Client-IP'),
                       'csrf': self.headers.get('X-MangaHub-CSRF'),
                       'origin': self.headers.get('Origin')}
                cls.calls.append(row)
                trusted = self.headers.get('Origin') == 'https://mangahub.art'
                status = (204 if trusted else 400) if self.command == 'OPTIONS' else 403 if not trusted or not self.headers.get('Authorization') else 503 if self.path == '/api/unavailable' else 200
                if self.path in ['/auth/google', '/auth/discord', '/api/saved-url']:
                    row['url'] = 'https://auth.example/auth/v1/authorize?provider=google&redirect_to=https%3A%2F%2Fmangahub.art%2Fauth%2Fcallback'
                data = b'' if status == 204 else json.dumps(row).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                if trusted:
                    self.send_header('Access-Control-Allow-Origin', 'https://mangahub.art')
                    self.send_header('Access-Control-Allow-Credentials', 'true')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = do_OPTIONS = dispatch
            def log_message(self, *args):
                pass
        cls.backend = ThreadingHTTPServer(('127.0.0.1', 0), Backend)
        cls.addClassCleanup(cls.backend.server_close)
        threading.Thread(target=cls.backend.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.backend.shutdown)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            cls.port = sock.getsockname()[1]
        template = Path(__file__).with_name('nginx-api-auth.conf.template').read_text()
        maps = template.split('\nserver {', 1)[0]
        server = 'server {' + template.rsplit('\nserver {', 1)[1]
        server = server.replace('listen 443 ssl;', f'listen 127.0.0.1:{cls.port};')
        server = re.sub(r'^\s*ssl_\w+ [^;]+;\s*$', '', server, flags=re.M)
        if getattr(cls, 'tls_fixture', False):
            from datetime import datetime, timedelta, timezone
            from cryptography import x509
            from cryptography.hazmat.primitives import hashes, serialization
            from cryptography.hazmat.primitives.asymmetric import rsa
            from cryptography.x509.oid import NameOID
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'localhost')])
            now = datetime.now(timezone.utc)
            certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
                .public_key(key.public_key()).serial_number(x509.random_serial_number())
                .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
                .add_extension(x509.SubjectAlternativeName([x509.DNSName('localhost')]), critical=False)
                .sign(key, hashes.SHA256()))
            cls.certificate = root / 'localhost.crt'
            cls.certificate.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
            private_key = root / 'localhost.key'
            private_key.write_bytes(key.private_bytes(serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            private_key.chmod(0o600)
            server = server.replace(f'listen 127.0.0.1:{cls.port};',
                f'listen 127.0.0.1:{cls.port} ssl;')
            server = server.replace('server {', 'server {\n'
                f'ssl_certificate {cls.certificate};\nssl_certificate_key {private_key};', 1)
            cls.tls_context = ssl.create_default_context(cafile=str(cls.certificate))
            cls.tls_context.set_alpn_protocols(['http/1.1'])
        else:
            # TLS/ALPN is exercised by the HTTP/2 subclass on supported Nginx.
            server = re.sub(r'^\s*http2 on;\s*$', '', server, flags=re.M)
        server = server.replace('include /etc/nginx/mangahub-origin-rules/*.conf;', 'allow 127.0.0.1; deny all;')
        server = server.replace('127.0.0.1:8000', f'127.0.0.1:{cls.backend.server_port}')
        cls.timing = root / 'api-timing.log'
        server = server.replace('/var/log/nginx/mangahub-api-timing.log', str(cls.timing))
        config = root / 'nginx.conf'
        config.write_text(f'daemon off; master_process off; pid {root}/nginx.pid; error_log {root}/error.log;\n'
            'events { worker_connections 64; }\nhttp { access_log off;\n'
            + ''.join(f'{kind}_temp_path {root}/{kind};\n' for kind in ['client_body','proxy','fastcgi','uwsgi','scgi'])
            + maps + '\n' + server + '\n}\n')
        cls.nginx = subprocess.Popen(['nginx', '-p', str(root), '-c', str(config)],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        cls.addClassCleanup(cls.stop_nginx)
        for _ in range(100):
            if cls.nginx.poll() is not None:
                raise RuntimeError(cls.nginx.stderr.read().decode())
            try:
                with socket.create_connection(('127.0.0.1', cls.port), timeout=.1):
                    break
            except OSError:
                time.sleep(.02)
        else:
            raise RuntimeError('Isolated Nginx did not start')

    @classmethod
    def stop_nginx(cls):
        cls.nginx.terminate()
        cls.nginx.wait(timeout=5)
        cls.nginx.stderr.close()

    def call(self, path, *, method='GET', host='api.mangahub.art', authorized=True, body=None,
             origin='https://standby.mangahub.art', extra=None, source=None):
        headers = {'Host': host, 'CF-Connecting-IP': '203.0.113.25',
                   'X-MangaHub-Client-IP': '198.51.100.7', 'X-MangaHub-Public-Host': 'untrusted.example',
                   'X-MangaHub-Origin-Secret': 'untrusted-secret', 'X-MangaHub-CSRF': 'fixture', 'Origin': origin}
        if authorized:
            headers['Authorization'] = 'Bearer fixture'
        headers.update(extra or {})
        connection = (http.client.HTTPSConnection('localhost', self.port, timeout=3, context=self.tls_context, source_address=source)
            if getattr(self, 'tls_fixture', False) else
            http.client.HTTPConnection('127.0.0.1', self.port, timeout=3, source_address=source))
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_preflights_skip_the_busy_backend_but_actual_requests_still_require_auth(self):
        for host, path, method in [('api', '/api/manga/truyenqq/image/book/1/2', 'GET'),
                                   ('auth', '/auth/refresh', 'POST')]:
            before = len(self.calls)
            extra = {'Access-Control-Request-Method': method,
                     'Access-Control-Request-Headers': 'authorization, content-type, x-mangahub-csrf'}
            status, headers, body = self.call(path, method='OPTIONS', authorized=False,
                                             host=host+'.mangahub.art', extra=extra)
            self.assertEqual((status, body, len(self.calls)), (204, b'', before))
            self.assertEqual(headers['Access-Control-Allow-Origin'], 'https://standby.mangahub.art')
            self.assertEqual(headers['Access-Control-Allow-Headers'], extra['Access-Control-Request-Headers'])
            self.assertEqual(headers['Access-Control-Max-Age'], '600')
            # Only 127.0.0.1 is allowed in the disposable ingress fixture.
            self.assertEqual(self.call(path, method='OPTIONS', extra=extra, source=('127.0.0.2', 0))[0], 403)
            self.assertEqual(self.call(path, method=method, authorized=False, extra=extra)[0], 403)
            self.assertEqual(self.call(path, method='OPTIONS', origin='https://mangahub.art.invalid',
                                       extra=extra)[0], 400)
            self.assertEqual(len(self.calls), before + 2)
        self.assertEqual(self.call('/__mh_preflight')[0], 404)

    def test_passive_timings_do_not_record_user_urls_or_credentials(self):
        before = len(self.timing.read_text().splitlines()) if self.timing.exists() else 0
        self.call('/api/manga/truyenqq-filtered?page=445&private=fixture-query')
        for _ in range(50):
            lines = self.timing.read_text().splitlines()
            if len(lines) > before:
                break
            time.sleep(.01)
        row = json.loads(lines[-1])
        self.assertEqual(row['kind'], 'qq-browse')
        self.assertEqual(row['status'], 200)
        self.assertGreaterEqual(row['total_s'], 0)
        self.assertGreaterEqual(float(row['upstream_headers_s']), 0)
        for private in ['fixture-query', 'fixture-reader', '203.0.113.25', 'untrusted-secret', 'Bearer']:
            self.assertNotIn(private, lines[-1])

    def test_images_preflight_and_api_reads_reach_the_backend_without_worker_headers(self):
        for path in ['/api/images/img?url=fixture', '/api/manga/truyenqq/cover/book-1', '/api/manga/mangadex/browse?page=1']:
            with self.subTest(path=path):
                self.assertEqual(self.call(path, method='OPTIONS', authorized=False)[0], 204)
                status, headers, body = self.call(path)
                self.assertEqual(status, 200)
                data = json.loads(body)
                self.assertEqual(data['host'], 'api.mangahub.art')
                self.assertEqual(data['client'], '203.0.113.25')
                self.assertEqual(data['origin'], 'https://mangahub.art')
                self.assertEqual(headers['Access-Control-Allow-Origin'], 'https://standby.mangahub.art')
                for key in ['origin_secret','public_host','client_hint']:
                    self.assertIsNone(data[key])
                self.assertIn('no-store', headers['Cache-Control'])

    def test_app_authorization_and_failed_writes_keep_their_status_and_run_once(self):
        self.assertEqual(self.call('/api/manga/categories', authorized=False)[0], 403)
        before = len(self.calls)
        self.assertEqual(self.call('/api/unavailable', method='POST', body='save-once')[0], 503)
        self.assertEqual(len(self.calls), before + 1)
        self.assertEqual(self.calls[-1]['body'], 'save-once')
        status, _, body = self.call('/auth/refresh', method='POST', host='auth.mangahub.art', body='refresh-once')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['host'], 'auth.mangahub.art')
        self.assertEqual(json.loads(body)['csrf'], 'fixture')

    def test_only_fixed_oauth_responses_adopt_the_owned_standby_callback(self):
        for path in ['/auth/google', '/auth/discord']:
            for origin in ['https://standby.mangahub.art', 'https://mangahub.art']:
                status, headers, body = self.call(path, method='POST', host='auth.mangahub.art', origin=origin)
                self.assertEqual(status, 200)
                self.assertEqual(headers['Access-Control-Allow-Origin'], origin)
                callback = origin.replace(':', '%3A').replace('/', '%2F') + '%2Fauth%2Fcallback'
                self.assertIn('redirect_to=' + callback, json.loads(body)['url'])
        self.assertIn('redirect_to=https%3A%2F%2Fmangahub.art%2Fauth%2Fcallback',
                      json.loads(self.call('/api/saved-url')[2])['url'])

    def test_other_origins_are_not_authorized_or_given_credentialed_cors(self):
        status, headers, _ = self.call('/api/manga/categories', method='OPTIONS', origin='https://untrusted.example')
        self.assertEqual(status, 400)
        self.assertNotIn('Access-Control-Allow-Origin', headers)
        status, headers, _ = self.call('/auth/google', method='POST', host='auth.mangahub.art', origin='https://untrusted.example')
        self.assertEqual(status, 403)
        self.assertNotIn('Access-Control-Allow-Origin', headers)

    def test_private_and_frontend_paths_are_not_exposed(self):
        before = len(self.calls)
        for path in ['/internal/origin-status', '/internal/router-health', '/internal/source-access', '/']:
            self.assertEqual(self.call(path)[0], 404)
        self.assertEqual(len(self.calls), before)


if __name__ == '__main__':
    unittest.main()
