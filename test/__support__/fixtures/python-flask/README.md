# Functional Flask fixture

This is a runnable Python 3.11+ application used for repository analysis and
containerization workflows. It is not an intentionally vulnerable scanner fixture.
Keep its Flask/Werkzeug/Gunicorn pins compatible and validate the application when
changing them. Intentionally vulnerable .NET samples live in separate fixture directories.

```sh
python3 -m venv /tmp/flask-fixture-venv
/tmp/flask-fixture-venv/bin/pip install -r requirements.txt
/tmp/flask-fixture-venv/bin/python -m unittest -v test_app.py
```

The tests cover Flask's test client, health and user endpoints, CORS/error handling,
and a real HTTP request to Gunicorn on POSIX. The main test workflow runs these on
Linux in an isolated virtual environment.
