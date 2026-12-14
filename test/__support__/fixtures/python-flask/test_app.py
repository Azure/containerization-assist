"""Executable contract for the functional Flask fixture (not a vulnerable sample)."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

from app import app


class FlaskFixtureTest(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_root_and_health(self):
        root = self.client.get('/')
        self.assertEqual(root.status_code, 200)
        self.assertEqual(root.json['message'], 'Flask Test Application')
        health = self.client.get('/health')
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json['status'], 'healthy')

    def test_user_api_preserves_behavior(self):
        users = self.client.get('/api/users')
        self.assertEqual(users.status_code, 200)
        self.assertEqual(len(users.json), 2)
        self.assertEqual(self.client.post('/api/users', json={'name': 'Alice'}).status_code, 400)
        created = self.client.post('/api/users', json={'name': 'Carol', 'email': 'carol@example.com'})
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.json['name'], 'Carol')

    def test_cors_and_not_found(self):
        response = self.client.get('/health', headers={'Origin': 'https://example.com'})
        self.assertEqual(response.headers['Access-Control-Allow-Origin'], 'https://example.com')
        response = self.client.get('/missing')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json, {'error': 'Not found'})

    @unittest.skipIf(os.name == 'nt', 'Gunicorn is a POSIX WSGI server')
    def test_gunicorn_serves_real_http(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        with tempfile.TemporaryFile() as logs:
            process = subprocess.Popen(
                [sys.executable, '-m', 'gunicorn', '--bind', f'127.0.0.1:{port}',
                 '--workers', '1', 'app:app'],
                cwd=Path(__file__).parent, stdout=logs, stderr=logs,
            )
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline and process.poll() is None:
                    try:
                        with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=1) as response:
                            self.assertEqual(response.status, 200)
                            self.assertIn(b'healthy', response.read())
                            return
                    except (OSError, TimeoutError):
                        time.sleep(0.1)
                logs.seek(0)
                self.fail('Gunicorn did not serve health: ' + logs.read().decode())
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == '__main__':
    unittest.main()
