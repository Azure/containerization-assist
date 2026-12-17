"""Opt-in paired AKS evaluation. See README.md for permissions and evidence."""

import argparse
import copy
import json
import re
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path


def run(*argv, data=None, timeout=90):
    return subprocess.run(argv, input=json.dumps(data) if data else None, text=True,
                          capture_output=True, timeout=timeout, check=False)


def output(result):
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or f"command exited {result.returncode}")
    return result.stdout.strip()


def probe(rg, cluster, namespace, sku, expected, config, evidence):
    target = ['-g', rg, '-n', cluster]
    facts = json.loads(output(run('az', 'aks', 'show', *target, '-o', 'json')))
    evidence['cluster'] = {key: facts.get(key) for key in (
        'id', 'sku', 'provisioningState', 'kubernetesVersion', 'currentKubernetesVersion',
        'oidcIssuerProfile', 'securityProfile', 'nodeProvisioningProfile', 'bootstrapProfile')}
    if facts['sku']['name'] != sku or facts['provisioningState'] != 'Succeeded':
        raise ValueError(f'expected Succeeded cluster with sku.name={sku}')
    target += ['--subscription', facts['id'].split('/')[2]]
    profiles = json.loads(output(run('az', 'aks', 'safeguards', 'list', *target, '-o', 'json')))
    evidence['safeguards'] = profiles
    if not isinstance(profiles, list) or len(profiles) > 1:
        raise ValueError('unexpected safeguards list')
    effective = 'off'
    if profiles:
        policy = profiles[0]['properties']
        if policy['provisioningState'] != 'Succeeded':
            raise ValueError('safeguards are not ready')
        excluded = (policy.get('excludedNamespaces') or []) + (policy.get('systemExcludedNamespaces') or [])
        effective = 'excluded' if namespace in excluded else policy['level'].lower()
    evidence['effectiveSafeguards'] = effective
    if expected != effective:
        raise ValueError(f'expected {expected} namespace safeguards, observed {effective}')
    output(run('az', 'aks', 'get-credentials', *target, '--file', str(config), '--format', 'exec'))
    if facts.get('aadProfile'):
        output(run('kubelogin', 'convert-kubeconfig', '--kubeconfig', str(config), '-l', 'azurecli'))

    def kubectl(*args, **kwargs):
        return run('kubectl', '--kubeconfig', str(config), '-n', namespace, *args, **kwargs)

    ns = json.loads(output(kubectl('get', 'namespace', namespace, '-o', 'json')))
    evidence['namespaceLabels'] = ns['metadata'].get('labels', {})
    return kubectl


def pod(name, image, claim, service_account=None):
    probe_spec = {'httpGet': {'path': '/', 'port': 8080}}
    labels = {'app': name}
    spec = {
        'automountServiceAccountToken': False,
        'securityContext': {'runAsNonRoot': True, 'runAsUser': 10001, 'fsGroup': 10001,
                            'seccompProfile': {'type': 'RuntimeDefault'}},
        'containers': [{
            'name': 'web', 'image': image,
            'command': ['python', '-m', 'http.server', '8080', '--directory', '/data'],
            'readinessProbe': probe_spec, 'livenessProbe': probe_spec,
            'securityContext': {'allowPrivilegeEscalation': False, 'readOnlyRootFilesystem': True,
                                'capabilities': {'drop': ['ALL']}},
            'resources': {'requests': {'cpu': '100m', 'memory': '128Mi'},
                          'limits': {'cpu': '200m', 'memory': '256Mi'}},
            'volumeMounts': [{'name': 'data', 'mountPath': '/data'}],
        }],
        'volumes': [{'name': 'data', 'persistentVolumeClaim': {'claimName': claim}}],
    }
    if service_account:
        labels['azure.workload.identity/use'] = 'true'
        spec['serviceAccountName'] = service_account
    return {'apiVersion': 'v1', 'kind': 'Pod', 'metadata': {'name': name, 'labels': labels}, 'spec': spec}


# Match the documented AKS Deployment Safeguards rejection reasons. Quoted
# image names, Pod Security versions and warnings are not rejection reasons.
NEGATIVES = {
    'latest': r'Please specify an explicit, versioned image tag\b',
    'no-probes': r'Container \S+ in your Pod \S+ has no <?(?:readiness|liveness)Probe>?\. Required probes:',
}


def decision(case, response):
    if not response.returncode:
        return 'admitted'
    if case not in NEGATIVES:
        return 'error'
    denial = re.search(r'admission webhook "validation\.gatekeeper\.sh" denied the request:\s*'
                       r'(?:\[[^\]\n]+\][ \t]+)?' + NEGATIVES[case], response.stderr, re.I)
    return 'denied' if denial else 'error'


def admission(k, base, effective, results):
    for case in ('control', *NEGATIVES):
        request = copy.deepcopy(base)
        request['spec']['schedulingGates'] = [{'name': 'eval.azure.com/admission-only'}]
        container = request['spec']['containers'][0]
        if case == 'latest':
            image = container['image'].split('@')[0]
            container['image'] = re.sub(r':[^/:]+$', '', image) + ':latest'
        if case == 'no-probes':
            del container['readinessProbe'], container['livenessProbe']
        expected = 'denied' if case in NEGATIVES and effective == 'enforce' else 'admitted'
        record = results[case] = {'request': request, 'expected': expected, 'passed': True}
        for stage, flags in [('dryRun', ['--dry-run=server']), ('create', [])]:
            response = k('create', *flags, '-f', '-', '-o', 'json', data=request)
            observed = decision(case, response)
            record[stage] = {'observed': observed, 'stderr': response.stderr}
            record['passed'] &= observed == expected
            if observed == 'admitted':
                try:
                    record[stage]['returned'] = json.loads(response.stdout)
                finally:
                    if stage == 'create':
                        output(k('delete', 'pod/' + request['metadata']['name'], '--timeout=3m', timeout=200))


# Executed inside the opt-in workload. Never print the assertion or the access token.
IDENTITY = """
import json, os, urllib.request, urllib.parse
from pathlib import Path
env = os.environ
body = urllib.parse.urlencode({
    'client_id': env['AZURE_CLIENT_ID'], 'grant_type': 'client_credentials',
    'client_assertion_type': 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    'client_assertion': Path(env['AZURE_FEDERATED_TOKEN_FILE']).read_text(),
    'scope': 'https://management.azure.com/.default',
}).encode()
url = 'https://login.microsoftonline.com/' + env['AZURE_TENANT_ID'] + '/oauth2/v2.0/token'
with urllib.request.urlopen(url, data=body, timeout=20) as response:
    if not json.load(response).get('access_token'):
        raise ValueError('exchange returned no token')
"""


def runtime(k, base, storage, identity, report):
    name = base['metadata']['name']
    marker = uuid.uuid4().hex
    report.update(http='not-tested', persistence='not-tested', identityExchange='not-tested')
    created = []

    def create(obj):
        response = output(k('create', '-f', '-', '-o', 'json', data=obj))
        created.append(obj['kind'].lower() + '/' + obj['metadata']['name'])
        return json.loads(response)

    def ready(workload):
        obj = create(workload)
        resource = 'pod/' + obj['metadata']['name']

        def capture_status():
            live = json.loads(output(k('get', resource, '-o', 'json')))
            report.setdefault('pods', []).append(live)

        try:
            output(k('wait', '--for=condition=Ready', resource, '--timeout=10m', timeout=630))
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            try:
                capture_status()
            except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as exc:
                report.setdefault('podStatusErrors', {})[resource] = str(exc)
            raise
        capture_status()
        return obj['metadata']['uid']

    try:
        sc = json.loads(output(k('get', 'storageclass', storage, '-o', 'json')))
        report['storage'] = {key: sc.get(key) for key in ('provisioner', 'reclaimPolicy')}
        if sc.get('reclaimPolicy') != 'Delete' or sc.get('provisioner') != 'disk.csi.azure.com':
            raise ValueError('runtime requires an Azure Disk CSI class with Delete reclaim policy')
        create({'apiVersion': 'v1', 'kind': 'PersistentVolumeClaim', 'metadata': {'name': name},
                'spec': {'accessModes': ['ReadWriteOnce'], 'storageClassName': storage,
                         'resources': {'requests': {'storage': '1Gi'}}}})
        report['firstPodUid'] = ready(base)
        report['http'] = 'failed'
        output(k('exec', name, '-c', 'web', '--', 'python', '-c',
                 f"from pathlib import Path; Path('/data/marker').write_text('{marker}')"))

        def verify_http(pod_name):
            namespace = base['metadata']['namespace']
            path = f'/api/v1/namespaces/{namespace}/pods/{pod_name}:8080/proxy/marker'
            if output(k('get', '--raw', path)) != marker:
                raise ValueError('HTTP response did not contain the run-specific marker')

        verify_http(name)
        report['http'] = 'passed'
        report['persistence'] = 'failed'
        output(k('delete', 'pod/' + name, '--timeout=3m', timeout=200))
        created.remove('pod/' + name)
        replacement = copy.deepcopy(base)
        replacement['metadata']['name'] += '-next'
        report['replacementPodUid'] = ready(replacement)
        if report['firstPodUid'] == report['replacementPodUid']:
            raise ValueError('replacement pod has the original UID')
        verify_http(replacement['metadata']['name'])
        report['persistence'] = 'passed'
        if identity:
            report['identityExchange'] = 'failed'
            output(k('exec', replacement['metadata']['name'], '-c', 'web', '--', 'python', '-c', IDENTITY))
            report['identityExchange'] = 'passed'
    finally:
        report['events'] = {}
        report['cleanupErrors'] = {}
        for resource in reversed(created):
            try:
                events = k('get', 'events', '--field-selector', 'involvedObject.name=' + resource.split('/')[1], '-o', 'wide')
                report['events'][resource] = events.stdout or events.stderr
            except (OSError, subprocess.TimeoutExpired) as exc:
                report['events'][resource] = str(exc)
            try:
                output(k('delete', resource, '--ignore-not-found', '--timeout=3m', timeout=200))
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                report['cleanupErrors'][resource] = str(exc)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', required=True, action='store_true')
    for mode in ('automatic', 'standard'):
        parser.add_argument('--' + mode, nargs=3, required=True, metavar=('GROUP', 'CLUSTER', 'NAMESPACE'))
    parser.add_argument('--standard-profile', choices=['off', 'enforce', 'warn'], required=True)
    parser.add_argument('--excluded-namespace', help='also run in this already excluded Automatic namespace')
    parser.add_argument('--storage-class', default='managed-csi')
    parser.add_argument('--service-account', help='existing federated SA of the same name on every target')
    parser.add_argument('--image', default='python:3.13-alpine', help='versioned Python 3 Linux image; use a digest for repeatability')
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()
    if not re.search(r'(@sha256:[0-9a-f]{64}|:(?!latest$)[\w.-]+)$', args.image):
        parser.error('expected an image digest or explicit non-latest tag')
    targets = [('automatic', args.automatic, 'Automatic', 'enforce'),
               ('standard', args.standard, 'Base', args.standard_profile)]
    if args.excluded_namespace:
        targets.append(('excluded', [*args.automatic[:2], args.excluded_namespace], 'Automatic', 'excluded'))
    evidence = {'started': datetime.now(timezone.utc).isoformat(), 'targets': {}}
    name = 'ca-eval-' + uuid.uuid4().hex[:16]
    failures = (ValueError, KeyError, TypeError, RuntimeError, OSError, subprocess.TimeoutExpired)
    with args.out.open('x') as out, tempfile.TemporaryDirectory() as tmp:
        print(f'Run resources: pod/{name}, pod/{name}-next, pvc/{name}', flush=True)
        clients = {}
        for label, (rg, cluster, namespace), sku, expected in targets:
            record = {'namespace': namespace, 'runName': name, 'admission': {}, 'runtime': {}}
            evidence['targets'][label] = record
            try:
                clients[label] = probe(rg, cluster, namespace, sku, expected, Path(tmp) / label, record)
            except failures as exc:
                record['error'] = str(exc)
        ok = len(clients) == len(targets)
        if ok:
            for label, k in clients.items():
                record = evidence['targets'][label]
                base = pod(name, args.image, name, args.service_account)
                base['metadata']['namespace'] = record['namespace']
                try:
                    cases = record['admission']
                    admission(k, base, record['effectiveSafeguards'], cases)
                    if cases['control']['passed']:
                        runtime(k, base, args.storage_class, args.service_account, record['runtime'])
                    ok &= all(case['passed'] for case in cases.values()) and not record['runtime'].get('cleanupErrors')
                except failures as exc:
                    record['error'] = str(exc)
                    ok = False
        evidence['passed'] = ok
        json.dump(evidence, out, indent=2)
        out.write('\n')
    return 0 if ok else 1


if __name__ == '__main__':
    raise SystemExit(main())
